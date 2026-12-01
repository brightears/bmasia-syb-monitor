/**
 * POST /api/accounts/:id/sync — refresh the zone inventory from SYB and, when
 * the account is monitored, run one poll (which may auto-revert drift if
 * auto-revert is on). Session or agent token. Audited; no agent notice, since a
 * sync changes no settings (any revert it makes raises the usual alert).
 */

import { NextRequest, NextResponse } from "next/server";
import { authenticate } from "@/lib/auth";
import { syncZoneInventory } from "@/lib/baseline";
import { pollOneAccount } from "@/lib/poll-core";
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
    const inventory = await syncZoneInventory(id);
    let poll = null;
    if (account.monitored) {
      poll = await pollOneAccount(id);
    }
    await recordChange(actor, {
      action: "account.sync",
      accountId: id,
      summary: `synced ${account.businessName}`,
      notify: false,
      details: {
        added: inventory.added.length,
        removed: inventory.removed.length,
        polled: !!poll,
        autoReverted: poll?.autoReverted ?? 0,
      },
    });
    return NextResponse.json({ inventory, poll });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
