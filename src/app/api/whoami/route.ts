/** GET /api/whoami — which identity the caller's session or bearer token resolves to. */

import { NextRequest, NextResponse } from "next/server";
import { actorDisplayName, authenticate } from "@/lib/auth";

export async function GET(req: NextRequest) {
  const actor = await authenticate(req);
  if (actor instanceof NextResponse) return actor;
  return NextResponse.json({
    kind: actor.kind,
    actor: actor.email,
    agentName: actor.agentName,
    displayName: actorDisplayName(actor),
  });
}
