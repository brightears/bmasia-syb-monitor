import { NextRequest, NextResponse } from "next/server";
import { authenticate } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { revertToBaseline } from "@/lib/baseline";
import { placeLabel, recordChange } from "@/lib/audit";

/**
 * POST /api/accounts/:id/zones/:zid/revert — switch the zone to its approved
 * baseline now (SYB setPlayFrom), verify it took, and resolve its open drift
 * alerts. Works whether or not auto-revert is on. Session or agent token.
 */

export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string; zid: string }> }
) {
  const actor = await authenticate(req);
  if (actor instanceof NextResponse) return actor;

  const { id, zid } = await ctx.params;
  const zone = await prisma.zone.findUnique({
    where: { id: zid },
    include: { account: { select: { id: true, businessName: true } } },
  });
  if (!zone || zone.accountId !== id) {
    return NextResponse.json({ error: "Zone not found" }, { status: 404 });
  }

  if (!zone.approvedPlayFromId) {
    return NextResponse.json(
      { error: "No approved baseline captured for this zone." },
      { status: 400 }
    );
  }

  try {
    const result = await revertToBaseline(zid);
    await recordChange(actor, {
      action: "zone.revert",
      accountId: id,
      zoneId: zid,
      ok: result.reverted,
      summary: result.reverted
        ? `switched ${placeLabel(zone.account, zone)} back to its baseline ${result.playFromName ?? zone.approvedPlayFromId}`
        : `tried to switch ${placeLabel(zone.account, zone)} to its baseline ${result.playFromName ?? zone.approvedPlayFromId}; it is still on ${result.observedPlayFromName ?? "another source"}`,
      details: result,
    });

    // Only resolve alerts if the zone actually switched back. If it didn't take
    // (e.g. the source was rejected), say so instead of falsely marking it fixed.
    if (!result.reverted) {
      return NextResponse.json(
        {
          reverted: false,
          error:
            `Revert didn't take — the zone is still on ` +
            `"${result.observedPlayFromName ?? "another source"}" instead of ` +
            `"${result.playFromName ?? "the baseline"}". If this is a SONOS zone, ` +
            `confirm it accepted the change in SYB.`,
        },
        { status: 422 }
      );
    }

    // Mark all open drift alerts on this zone as resolved
    await prisma.alert.updateMany({
      where: {
        zoneId: zid,
        action: { in: ["PLAY_FROM_CHANGED", "PLAY_FROM_DRIFT"] },
        resolvedAt: null,
      },
      data: {
        resolution: "manual-reverted",
        resolvedAt: new Date(),
        resolvedBy: actor.email,
      },
    });

    return NextResponse.json(result);
  } catch (e) {
    await recordChange(actor, {
      action: "zone.revert",
      accountId: id,
      zoneId: zid,
      ok: false,
      summary: `tried to switch ${placeLabel(zone.account, zone)} to its baseline: ${(e as Error).message.slice(0, 200)}`,
    });
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
