/**
 * Agent-facing single-shot poll-all endpoint.
 *
 * Use this if you'd rather have an external scheduler hit a URL than
 * run the Render cron worker. Bearer-token gated.
 *
 *   curl -X POST -H "Authorization: Bearer $AGENT_API_TOKEN" \
 *     $APP/api/poll
 */

import { NextRequest, NextResponse } from "next/server";
import { authenticate } from "@/lib/auth";
import { recordChange } from "@/lib/audit";
import { pollAllMonitoredAccounts } from "@/lib/poll-core";

export async function POST(req: NextRequest) {
  const auth = await authenticate(req);
  if (auth instanceof NextResponse) return auth;
  try {
    const results = await pollAllMonitoredAccounts();
    await recordChange(auth, {
      action: "poll.all",
      summary: `polled all monitored accounts (${results.length})`,
      notify: false,
      details: {
        accounts: results.length,
        autoReverted: results.reduce((n, r) => n + (r.autoReverted ?? 0), 0),
      },
    });
    return NextResponse.json({ results });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
