/**
 * GET /api/syb/accounts[?q=<text>] — every SYB account the operator token can
 * see (not just the monitored ones), A→Z. `q` filters by business name or ID,
 * case- and accent-insensitive. Session or agent token. Read-only.
 */

import { NextRequest, NextResponse } from "next/server";
import { authenticate } from "@/lib/auth";
import { listAccounts } from "@/lib/syb-queries";

function fold(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

export async function GET(req: NextRequest) {
  const auth = await authenticate(req);
  if (auth instanceof NextResponse) return auth;

  const q = req.nextUrl.searchParams.get("q")?.trim() ?? "";
  try {
    let accounts = await listAccounts();
    if (q) {
      const needle = fold(q);
      accounts = accounts.filter(
        (a) => fold(a.businessName).includes(needle) || a.id === q
      );
    }
    return NextResponse.json({ accounts });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
}
