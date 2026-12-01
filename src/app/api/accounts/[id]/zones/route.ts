/**
 * GET   /api/accounts/:id/zones — the account's zones (local DB).
 * PATCH /api/accounts/:id/zones { zoneIds: string[] | "all", monitored: boolean }
 *       Tick/untick several zones in one request (e.g. pause monitoring for a
 *       campaign). One audit row and one notice for the whole batch.
 *
 * Session or agent token.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticate } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { recordChange } from "@/lib/audit";

const schema = z.object({
  zoneIds: z.union([z.array(z.string().min(1)).min(1), z.literal("all")]),
  monitored: z.boolean(),
});

export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  const auth = await authenticate(req);
  if (auth instanceof NextResponse) return auth;
  const { id } = await ctx.params;
  const account = await prisma.account.findUnique({ where: { id }, select: { id: true } });
  if (!account) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const zones = await prisma.zone.findMany({ where: { accountId: id }, orderBy: { name: "asc" } });
  return NextResponse.json({ zones });
}

export async function PATCH(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  const actor = await authenticate(req);
  if (actor instanceof NextResponse) return actor;

  let body: z.infer<typeof schema>;
  try {
    body = schema.parse(await req.json());
  } catch {
    return NextResponse.json(
      { error: 'Invalid payload — expected { zoneIds: [..] | "all", monitored: boolean }' },
      { status: 400 }
    );
  }

  const { id } = await ctx.params;
  const account = await prisma.account.findUnique({
    where: { id },
    include: { zones: { orderBy: { name: "asc" } } },
  });
  if (!account) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const targets =
    body.zoneIds === "all"
      ? account.zones
      : account.zones.filter((z) => (body.zoneIds as string[]).includes(z.id));
  if (body.zoneIds !== "all") {
    const known = new Set(account.zones.map((z) => z.id));
    const unknown = body.zoneIds.filter((zid) => !known.has(zid));
    if (unknown.length > 0) {
      return NextResponse.json(
        { error: `Zone(s) not on this account: ${unknown.join(", ")}. Nothing changed.` },
        { status: 404 }
      );
    }
  }

  const toChange = targets.filter((z) => z.monitored !== body.monitored);
  if (toChange.length > 0) {
    await prisma.zone.updateMany({
      where: { id: { in: toChange.map((z) => z.id) } },
      data: { monitored: body.monitored },
    });
    const names = toChange.map((z) => z.name);
    const shown = names.length > 8 ? `${names.slice(0, 8).join(", ")} +${names.length - 8} more` : names.join(", ");
    await recordChange(actor, {
      action: "zones.bulk_update",
      accountId: id,
      summary:
        `${body.monitored ? "ticked" : "unticked"} ${toChange.length} zone${toChange.length === 1 ? "" : "s"} ` +
        `on ${account.businessName}${body.monitored ? "" : " (no longer monitored)"}: ${shown}`,
      details: { monitored: body.monitored, zoneIds: toChange.map((z) => z.id) },
    });
  }

  const zones = await prisma.zone.findMany({ where: { accountId: id }, orderBy: { name: "asc" } });
  return NextResponse.json({
    changed: toChange.map((z) => z.id),
    unchanged: targets.filter((z) => z.monitored === body.monitored).map((z) => z.id),
    zones,
  });
}
