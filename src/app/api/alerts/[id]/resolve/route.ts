import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticate } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { placeLabel, recordChange } from "@/lib/audit";

const schema = z.object({
  resolution: z.enum(["acknowledged", "ignored", "manual-reverted"]),
  note: z.string().optional(),
});

export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  const actor = await authenticate(req);
  if (actor instanceof NextResponse) return actor;

  let body: z.infer<typeof schema>;
  try {
    body = schema.parse(await req.json());
  } catch {
    return NextResponse.json({ error: "Invalid payload" }, { status: 400 });
  }

  const { id } = await ctx.params;
  const alert = await prisma.alert.findUnique({
    where: { id },
    include: {
      account: { select: { id: true, businessName: true } },
      zone: { select: { id: true, name: true } },
    },
  });
  if (!alert) return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (alert.resolvedAt) {
    return NextResponse.json(
      { error: "Alert already resolved" },
      { status: 409 }
    );
  }

  const updated = await prisma.alert.update({
    where: { id },
    data: {
      resolution: body.resolution,
      resolutionNote: body.note ?? null,
      resolvedAt: new Date(),
      resolvedBy: actor.email,
    },
  });

  await recordChange(actor, {
    action: "alert.resolve",
    accountId: alert.accountId,
    zoneId: alert.zoneId,
    summary:
      `marked ${alert.action} alert on ${placeLabel(alert.account, alert.zone)} as ${body.resolution}` +
      (body.note ? ` ("${body.note.slice(0, 120)}")` : ""),
    details: { alertId: id, resolution: body.resolution, note: body.note ?? null },
  });

  return NextResponse.json(updated);
}
