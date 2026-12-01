/**
 * PATCH /api/accounts/:id/zones/:zid
 *   { monitored?: boolean,
 *     captureBaseline?: boolean,
 *     overrideBaseline?: { playFromId, playFromName?, playFromType? } }
 *
 * - monitored: tick/untick the zone for monitoring.
 * - captureBaseline alone: the zone's CURRENT source becomes the baseline. The
 *   live source is re-read from SYB; if that read fails the request fails (502)
 *   and nothing changes. Dashboard sessions may send allowStale: true to fall
 *   back to the last-synced source instead (reported in `warning`); agent
 *   tokens can't. A live source with no ID (not a playlist/schedule) is refused.
 * - captureBaseline + overrideBaseline: that playlist/schedule becomes the
 *   baseline. The ID is always looked up in SYB and SYB's ID and type are
 *   stored; playFromName is only a display label. Unknown IDs are refused;
 *   rate limits (429) and permission/other SYB failures (502) say which. An ID
 *   outside the account's music library is accepted with a `warning`.
 *   This only stores the baseline; the zone switches when the poller's state
 *   check runs (zone ticked + auto-revert on) or on a revert call.
 *
 * Session or agent token.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticate } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { captureBaseline } from "@/lib/baseline";
import {
  getSoundZonePlayFrom,
  listAccountSources,
  resolveSource,
  SourceLookupError,
} from "@/lib/syb-queries";
import { placeLabel, recordChange } from "@/lib/audit";

const schema = z.object({
  monitored: z.boolean().optional(),
  captureBaseline: z.boolean().optional(),
  overrideBaseline: z
    .object({
      playFromId: z.string().min(1),
      /** Display label only; the ID is always checked in SYB. */
      playFromName: z.string().optional(),
      /** Ignored: the type comes from SYB. Kept so older callers still validate. */
      playFromType: z.string().optional(),
    })
    .optional(),
  /**
   * Current-source capture only: if SYB can't be read, fall back to the
   * last-synced source instead of failing. The dashboard sends this; agents
   * shouldn't, since a stale source would then be enforced as the baseline.
   */
  allowStale: z.boolean().optional(),
});

export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ id: string; zid: string }> }
) {
  const auth = await authenticate(req);
  if (auth instanceof NextResponse) return auth;
  const { id, zid } = await ctx.params;
  const zone = await prisma.zone.findUnique({ where: { id: zid } });
  if (!zone || zone.accountId !== id) {
    return NextResponse.json({ error: "Zone not found" }, { status: 404 });
  }
  return NextResponse.json(zone);
}

export async function PATCH(
  req: NextRequest,
  ctx: { params: Promise<{ id: string; zid: string }> }
) {
  const actor = await authenticate(req);
  if (actor instanceof NextResponse) return actor;

  let body: z.infer<typeof schema>;
  try {
    body = schema.parse(await req.json());
  } catch {
    return NextResponse.json({ error: "Invalid payload" }, { status: 400 });
  }
  if (body.overrideBaseline && !body.captureBaseline) {
    return NextResponse.json(
      { error: "overrideBaseline needs captureBaseline: true" },
      { status: 400 }
    );
  }

  const { id, zid } = await ctx.params;
  const zone = await prisma.zone.findUnique({
    where: { id: zid },
    include: { account: { select: { id: true, businessName: true } } },
  });
  if (!zone || zone.accountId !== id) {
    return NextResponse.json({ error: "Zone not found" }, { status: 404 });
  }
  const where = placeLabel(zone.account, zone);

  // Resolve the baseline source BEFORE writing anything, so a bad source ID
  // doesn't leave a half-applied request (zone ticked, baseline unchanged).
  let override: { id: string; name: string | null; type: string | null } | null = null;
  const warnings: string[] = [];
  if (body.captureBaseline) {
    if (body.overrideBaseline) {
      const o = body.overrideBaseline;
      let src;
      try {
        src = await resolveSource(o.playFromId);
      } catch (e) {
        const status = e instanceof SourceLookupError && e.kind === "rate_limited" ? 429 : 502;
        return NextResponse.json(
          { error: `${(e as Error).message} Baseline not changed.` },
          { status }
        );
      }
      if (!src) {
        return NextResponse.json(
          {
            error: `SYB knows no playlist or schedule with ID ${o.playFromId}. Baseline not changed.`,
          },
          { status: 400 }
        );
      }
      override = { id: src.id, name: o.playFromName ?? src.name, type: src.type };

      // Not refusing: curated SYB playlists play fine without being in the
      // account's library. Just say so, so the caller can double-check.
      try {
        const lib = await listAccountSources(id);
        const inLib = [...lib.playlists, ...lib.schedules].some((x) => x.id === src.id);
        if (!inLib) {
          warnings.push(
            `${src.type} "${src.name ?? src.id}" is not in ${zone.account.businessName}'s SYB music library` +
              (lib.truncated ? " (library listing was cut short)" : "") +
              ". It was set anyway (curated SYB playlists are valid); check it's the source you meant."
          );
        }
      } catch (e) {
        warnings.push(`Couldn't check the account's music library: ${(e as Error).message}`);
      }
    } else {
      let live: Awaited<ReturnType<typeof getSoundZonePlayFrom>> | undefined;
      try {
        live = await getSoundZonePlayFrom(zid);
      } catch (e) {
        // Stale fallback is a dashboard-only convenience; agents always get the error.
        if (!(body.allowStale && actor.kind === "session")) {
          return NextResponse.json(
            {
              error:
                `Couldn't read the zone's live source from SYB (${(e as Error).message}). ` +
                `Baseline not changed. Retry, or pass a source ID.`,
            },
            { status: 502 }
          );
        }
        warnings.push(
          `Couldn't re-read the zone's live source from SYB (${(e as Error).message}); ` +
            `used the last-synced source "${zone.lastSeenPlayFromName ?? zone.lastSeenPlayFromId ?? "none"}".`
        );
      }
      if (live !== undefined) {
        if (!live || !live.id) {
          return NextResponse.json(
            {
              error: live
                ? `The zone plays a ${live.typeName ?? "source"} the monitor can't use as a baseline (only playlists and schedules). Baseline not changed.`
                : "The zone has no source playing in SYB right now. Assign one first or pass a source ID.",
            },
            { status: 400 }
          );
        }
        override = { id: live.id, name: live.name, type: live.typeName };
        await prisma.zone.update({
          where: { id: zid },
          data: { lastSeenPlayFromId: live.id, lastSeenPlayFromName: live.name ?? undefined },
        });
      }
    }
  }
  const warning = warnings.length > 0 ? warnings.join(" ") : null;

  const changes: string[] = [];

  if (typeof body.monitored === "boolean" && body.monitored !== zone.monitored) {
    await prisma.zone.update({
      where: { id: zid },
      data: { monitored: body.monitored },
    });
    changes.push(body.monitored ? `ticked ${where} for monitoring` : `unticked ${where} (no longer monitored)`);
  }

  if (body.captureBaseline) {
    try {
      await captureBaseline(zid, {
        overridePlayFromId: override?.id,
        overridePlayFromName: override?.name ?? undefined,
        overridePlayFromType: override?.type ?? undefined,
      });
    } catch (e) {
      if (changes.length > 0) {
        await recordChange(actor, { action: "zone.update", accountId: id, zoneId: zid, summary: changes.join("; ") });
      }
      return NextResponse.json({ error: (e as Error).message }, { status: 400 });
    }
    const after = await prisma.zone.findUniqueOrThrow({ where: { id: zid } });
    const prev = zone.approvedPlayFromName ?? zone.approvedPlayFromId;
    changes.push(
      `set baseline of ${where} to ${after.approvedPlayFromName ?? after.approvedPlayFromId}` +
        (after.approvedPlayFromType ? ` (${after.approvedPlayFromType.toLowerCase()})` : "") +
        (prev && prev !== (after.approvedPlayFromName ?? after.approvedPlayFromId) ? `, was ${prev}` : "")
    );
  }

  if (changes.length > 0) {
    await recordChange(actor, {
      action: "zone.update",
      accountId: id,
      zoneId: zid,
      summary: changes.join("; "),
      details: { request: body, warning },
    });
  }

  const fresh = await prisma.zone.findUniqueOrThrow({ where: { id: zid } });
  return NextResponse.json(warning ? { ...fresh, warning } : fresh);
}
