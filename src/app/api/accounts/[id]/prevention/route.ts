/**
 * POST /api/accounts/:id/prevention — apply the lockdown settings in SYB
 * (enableActivityLog + restrictEditMusic/DiscoverMusic/BlockTracks/
 * UnpairingFromPairedDevices). Account must be monitored. Session or agent token.
 */

import { NextRequest, NextResponse } from "next/server";
import { authenticate } from "@/lib/auth";
import { applyPrevention } from "@/lib/prevention";
import { prisma } from "@/lib/prisma";
import { recordChange } from "@/lib/audit";

export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  const actor = await authenticate(req);
  if (actor instanceof NextResponse) return actor;

  const { id } = await ctx.params;
  const account = await prisma.account.findUnique({ where: { id } });
  if (!account) return NextResponse.json({ error: "Not found" }, { status: 404 });

  try {
    const result = await applyPrevention(id, { appliedBy: actor.email });
    if (result.errors.length > 0) {
      await recordChange(actor, {
        action: "prevention.apply",
        accountId: id,
        summary: `tried to apply lockdown (prevention) on ${account.businessName}`,
        ok: false,
        details: { errors: result.errors },
      });
      return NextResponse.json(
        {
          error: `Partial failure — ${result.errors.length} of the SYB mutations failed. First: ${result.errors[0].scope} — ${result.errors[0].message}`,
          partial: result,
        },
        { status: 502 }
      );
    }
    await recordChange(actor, {
      action: "prevention.apply",
      accountId: id,
      summary: `applied lockdown (prevention) on ${account.businessName}`,
      details: { settings: result.accountSettingsApplied as Record<string, boolean> },
    });
    return NextResponse.json(result);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }
}
