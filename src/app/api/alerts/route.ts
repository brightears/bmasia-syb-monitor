/**
 * GET /api/alerts[?account=<id>&status=open|all&action=<ACTION>&limit=<n>]
 * Newest first. Default: open alerts only, limit 100 (max 500). Same data as the
 * /alerts page. Session or agent token.
 */

import { NextRequest, NextResponse } from "next/server";
import { authenticate } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

export async function GET(req: NextRequest) {
  const auth = await authenticate(req);
  if (auth instanceof NextResponse) return auth;

  const sp = req.nextUrl.searchParams;
  const accountId = sp.get("account") || undefined;
  const action = sp.get("action") || undefined;
  const showAll = sp.get("status") === "all";
  const limit = Math.min(Math.max(parseInt(sp.get("limit") ?? "100", 10) || 100, 1), 500);

  const alerts = await prisma.alert.findMany({
    where: {
      ...(accountId ? { accountId } : {}),
      ...(action ? { action } : {}),
      ...(showAll ? {} : { resolvedAt: null }),
    },
    orderBy: { timestamp: "desc" },
    take: limit,
    select: {
      id: true,
      accountId: true,
      zoneId: true,
      action: true,
      description: true,
      actorType: true,
      actorName: true,
      actorEmail: true,
      diffOld: true,
      diffNew: true,
      timestamp: true,
      severity: true,
      resolvedAt: true,
      resolution: true,
      resolutionNote: true,
      resolvedBy: true,
      account: { select: { businessName: true } },
      zone: { select: { name: true, approvedPlayFromName: true } },
    },
  });

  return NextResponse.json({ alerts });
}
