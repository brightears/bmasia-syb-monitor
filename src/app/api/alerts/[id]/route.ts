/** GET /api/alerts/:id — one alert with its full actor payload. Session or agent token. */

import { NextRequest, NextResponse } from "next/server";
import { authenticate } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  const auth = await authenticate(req);
  if (auth instanceof NextResponse) return auth;
  const { id } = await ctx.params;
  const alert = await prisma.alert.findUnique({
    where: { id },
    include: {
      account: { select: { businessName: true, autoRevertEnabled: true } },
      zone: { select: { name: true, approvedPlayFromId: true, approvedPlayFromName: true } },
    },
  });
  if (!alert) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json(alert);
}
