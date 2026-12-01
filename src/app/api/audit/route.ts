/**
 * GET /api/audit[?account=<id>&actor=<label>&limit=<n>] — the change record:
 * who changed what, newest first (default 50, max 500). `actor` matches the
 * stored label exactly, e.g. "nina (agent)" or a user email. Session or agent token.
 */

import { NextRequest, NextResponse } from "next/server";
import { authenticate } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

export async function GET(req: NextRequest) {
  const auth = await authenticate(req);
  if (auth instanceof NextResponse) return auth;

  const sp = req.nextUrl.searchParams;
  const accountId = sp.get("account") || undefined;
  const actor = sp.get("actor") || undefined;
  const limit = Math.min(Math.max(parseInt(sp.get("limit") ?? "50", 10) || 50, 1), 500);

  const events = await prisma.auditEvent.findMany({
    where: {
      ...(accountId ? { accountId } : {}),
      ...(actor ? { actor } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: limit,
  });
  return NextResponse.json({ events });
}
