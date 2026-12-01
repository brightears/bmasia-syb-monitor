/**
 * GET  /api/accounts[?monitored=true]  — accounts this monitor tracks, with
 *      their zones (monitored flag + approved baseline + last-seen source) and
 *      open-alert counts. Local DB only, no SYB call.
 * POST /api/accounts { accountId }     — add (or refresh) an SYB account and
 *      sync its zone inventory. Adds nothing to SYB; the account starts
 *      unmonitored with no zones ticked.
 *
 * Session or agent token.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticate } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getAccountWithZones } from "@/lib/syb-queries";
import { syncZoneInventory } from "@/lib/baseline";
import { recordChange } from "@/lib/audit";

const schema = z.object({
  accountId: z.string().min(1),
});

export async function GET(req: NextRequest) {
  const auth = await authenticate(req);
  if (auth instanceof NextResponse) return auth;

  const monitoredOnly = req.nextUrl.searchParams.get("monitored") === "true";
  const accounts = await prisma.account.findMany({
    where: monitoredOnly ? { monitored: true } : {},
    orderBy: [{ monitored: "desc" }, { businessName: "asc" }],
    include: {
      zones: { orderBy: { name: "asc" } },
      _count: { select: { alerts: { where: { resolvedAt: null } } } },
    },
  });

  return NextResponse.json({
    accounts: accounts.map(({ _count, ...a }) => ({ ...a, openAlerts: _count.alerts })),
  });
}

export async function POST(req: NextRequest) {
  const actor = await authenticate(req);
  if (actor instanceof NextResponse) return actor;

  let body: z.infer<typeof schema>;
  try {
    body = schema.parse(await req.json());
  } catch {
    return NextResponse.json({ error: "Invalid payload — expected { accountId }" }, { status: 400 });
  }

  let remote;
  try {
    remote = await getAccountWithZones(body.accountId);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
  if (!remote) {
    return NextResponse.json(
      { error: "SYB returned no account for that ID" },
      { status: 404 }
    );
  }

  const existed = await prisma.account.findUnique({ where: { id: remote.id }, select: { id: true } });

  await prisma.account.upsert({
    where: { id: remote.id },
    create: {
      id: remote.id,
      businessName: remote.businessName,
    },
    update: {
      businessName: remote.businessName,
    },
  });

  let inventory;
  try {
    inventory = await syncZoneInventory(remote.id);
  } catch (e) {
    inventory = { error: (e as Error).message };
  }

  await recordChange(actor, {
    action: "account.add",
    accountId: remote.id,
    summary: existed
      ? `refreshed account ${remote.businessName} (${remote.zones.length} zones)`
      : `added account ${remote.businessName} (${remote.zones.length} zones, none monitored yet)`,
    details: { zones: remote.zones.length, alreadyTracked: !!existed },
  });

  const zones = await prisma.zone.findMany({
    where: { accountId: remote.id },
    orderBy: { name: "asc" },
  });

  if ("error" in inventory) {
    return NextResponse.json(
      {
        error: `Account added, but the zone sync failed: ${inventory.error}. Run a sync to retry.`,
        id: remote.id,
        businessName: remote.businessName,
      },
      { status: 502 }
    );
  }

  return NextResponse.json({
    id: remote.id,
    businessName: remote.businessName,
    alreadyTracked: !!existed,
    inventory,
    zones,
  });
}
