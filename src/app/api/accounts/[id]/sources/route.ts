/**
 * GET /api/accounts/:id/sources[?q=<text>] — playlists and schedules in the
 * account's SYB music library, i.e. the IDs a zone baseline can be set to.
 * `q` filters by name (case-insensitive). Read-only SYB call; works for any
 * SYB account ID the operator token can see, tracked here or not.
 * Session or agent token.
 */

import { NextRequest, NextResponse } from "next/server";
import { authenticate } from "@/lib/auth";
import { listAccountSources } from "@/lib/syb-queries";

export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  const auth = await authenticate(req);
  if (auth instanceof NextResponse) return auth;

  const { id } = await ctx.params;
  const q = req.nextUrl.searchParams.get("q")?.trim().toLowerCase() ?? "";
  try {
    const src = await listAccountSources(id);
    const match = (s: { name: string | null }) => !q || (s.name ?? "").toLowerCase().includes(q);
    return NextResponse.json({
      accountId: id,
      playlists: src.playlists.filter(match),
      schedules: src.schedules.filter(match),
      truncated: src.truncated,
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
}
