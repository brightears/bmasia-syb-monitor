/**
 * PATCH /api/accounts/:id/zones/:zid
 *   { monitored?: boolean,
 *     captureBaseline?: boolean,
 *     overrideBaseline?: { playFromId, playFromName?, playFromType? } }
 *
 * - monitored: tick/untick the zone for monitoring.
 * - captureBaseline alone: the zone's CURRENT source becomes the baseline. The
 *   live source is re-read from SYB first; if that read fails we fall back to the
 *   last-synced source and say so in `warning`.
 * - captureBaseline + overrideBaseline: that playlist/schedule becomes the
 *   baseline. A missing name/type is looked up in SYB, and an ID SYB doesn't
 *   know is rejected. This only stores the baseline; the zone switches when the
 *   poller's state check runs (auto-revert on) or on a revert call.
 *
 * Session or agent token.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticate } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { captureBaseline } from "@/lib/baseline";
import { getSoundZonePlayFrom, resolveSource } from "@/lib/syb-queries";
import { placeLabel, recordChange } from "@/lib/audit";

const schema = z.object({
  monitored: z.boolean().optional(),
  captureBaseline: z.boolean().optional(),
  overrideBaseline: z
    .object({
      playFromId: z.string().min(1),
      playFromName: z.string().optional(),
      playFromType: z.string().optional(),
    })
    .optional(),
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
  let warning: string | null = null;

  // Resolve the baseline source BEFORE writing anything, so a bad source ID
  // doesn't leave a half-applied request (zone ticked, baseline unchanged).
  let override: { id: string; name: string | null; type: string | null } | null = null;
  if (body.captureBaseline) {
    if (body.overrideBaseline) {
      const o = body.overrideBaseline;
      if (o.playFromName && o.playFromType) {
        override = { id: o.playFromId, name: o.playFromName, type: o.playFromType };
      } else {
        let src;
        try {
          src = await resolveSource(o.playFromId);
        } catch (e) {
          return NextResponse.json({ error: (e as Error).message }, { status: 502 });
        }
        if (!src) {
          return NextResponse.json(
            {
              error: `SYB knows no playlist or schedule with ID ${o.playFromId}. Baseline not changed.`,
            },
            { status: 400 }
          );
        }
        override = { id: src.id, name: o.playFromName ?? src.name, type: o.playFromType ?? src.type };
      }
    } else {
      try {
        const live = await getSoundZonePlayFrom(zid);
        if (live) {
          override = { id: live.id, name: live.name, type: live.typeName };
          await prisma.zone.update({
            where: { id: zid },
            data: { lastSeenPlayFromId: live.id, lastSeenPlayFromName: live.name ?? undefined },
          });
        } else {
          return NextResponse.json(
            { error: "The zone has no source playing in SYB right now — assign one first or pass a source ID." },
            { status: 400 }
          );
        }
      } catch (e) {
        warning =
          `Couldn't re-read the zone's live source from SYB (${(e as Error).message}); ` +
          `used the last-synced source "${zone.lastSeenPlayFromName ?? zone.lastSeenPlayFromId ?? "none"}".`;
      }
    }
  }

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
