/**
 * Session + bearer-token guards.
 *
 * Pattern matches /home/bmasia/bmasia-audio-sharing/src/lib/auth.ts —
 * iron-session for UI users, bearer tokens for agent calls: named tokens in
 * AGENT_TOKENS (e.g. Nina, attributed as "nina (agent)") plus the older shared
 * AGENT_API_TOKEN (attributed as agent@bmasiamusic.com).
 *
 * Email allowlist via ALLOWED_EMAILS env var is layered on top so that even
 * with a valid password, only BMAsia team emails can sign in.
 */

import { getIronSession } from "iron-session";
import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "crypto";

export interface SessionData {
  userId: number;
  email: string;
  role: string;
  isLoggedIn: boolean;
}

const sessionOptions = {
  password:
    process.env.SESSION_SECRET ||
    "dev_only_session_secret_32_characters_min_change_me_please",
  cookieName: "bmasia-syb-monitor-session",
  cookieOptions: {
    secure: process.env.NODE_ENV === "production",
    httpOnly: true,
    sameSite: "lax" as const,
    maxAge: 60 * 60 * 24 * 7, // 1 week
  },
};

export async function getSession() {
  const cookieStore = await cookies();
  return getIronSession<SessionData>(cookieStore, sessionOptions);
}

export class UnauthorizedError extends Error {
  constructor(msg = "Unauthorized") {
    super(msg);
    this.name = "UnauthorizedError";
  }
}

export async function requireSession(): Promise<SessionData> {
  const session = await getSession();
  if (!session.isLoggedIn) {
    throw new UnauthorizedError();
  }
  return session;
}

function extractBearer(req: NextRequest): string | null {
  const header =
    req.headers.get("authorization") || req.headers.get("Authorization");
  if (!header) return null;
  const m = header.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

/**
 * Who is making a request. `email` is the string stored in existing
 * "who did it" columns (Alert.resolvedBy, AppliedSetting.appliedBy) and in
 * AuditEvent.actor, so it is also the label people see.
 */
export interface Actor {
  kind: "session" | "agent";
  /** Session: the user's email. Named agent: "<name> (agent)". Shared token: agent@bmasiamusic.com. */
  email: string;
  role: string;
  /** Named agent tokens only (e.g. "nina"); null for sessions and the shared AGENT_API_TOKEN. */
  agentName: string | null;
}

/**
 * Named agent tokens from AGENT_TOKENS: `name:token` pairs separated by commas
 * or newlines, e.g.
 *   AGENT_TOKENS="nina:<64 hex chars>"
 * Names are lower-case [a-z0-9_-]. Tokens shorter than 32 characters are ignored
 * (with a warning) so a typo can't create a guessable credential.
 */
let parsedCache: { raw: string; tokens: Array<{ name: string; token: string }> } | null = null;

export function parseAgentTokens(raw: string | undefined): Array<{ name: string; token: string }> {
  // Parse (and warn) once per distinct value, not on every request.
  if (parsedCache && parsedCache.raw === (raw ?? "")) return parsedCache.tokens;
  const out: Array<{ name: string; token: string }> = [];
  for (const part of (raw ?? "").split(/[,\n\r]/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf(":");
    if (idx <= 0) {
      console.warn("[auth] AGENT_TOKENS entry without name:token — ignored");
      continue;
    }
    const name = trimmed.slice(0, idx).trim().toLowerCase();
    const token = trimmed.slice(idx + 1).trim();
    if (!/^[a-z0-9_-]{1,32}$/.test(name)) {
      console.warn(`[auth] AGENT_TOKENS name "${name}" is not [a-z0-9_-] — ignored`);
      continue;
    }
    if (token.length < 32) {
      console.warn(`[auth] AGENT_TOKENS token for "${name}" is shorter than 32 chars — ignored`);
      continue;
    }
    if (out.some((t) => t.token === token)) {
      console.warn(`[auth] AGENT_TOKENS token for "${name}" duplicates an earlier entry's token — ignored`);
      continue;
    }
    if (out.some((t) => t.name === name)) {
      console.warn(`[auth] AGENT_TOKENS has more than one token for "${name}" — all are accepted`);
    }
    out.push({ name, token });
  }
  parsedCache = { raw: raw ?? "", tokens: out };
  return out;
}

/** Resolve a presented bearer token to an agent actor, or null. Constant-time per candidate. */
export function actorForToken(presented: string): Actor | null {
  let match: Actor | null = null;
  // Check every candidate (no early exit) so timing doesn't reveal which one matched.
  for (const { name, token } of parseAgentTokens(process.env.AGENT_TOKENS)) {
    if (timingSafeEqStr(presented, token) && !match) {
      match = { kind: "agent", email: `${name} (agent)`, role: "agent", agentName: name };
    }
  }
  const shared = process.env.AGENT_API_TOKEN;
  if (shared && timingSafeEqStr(presented, shared) && !match) {
    match = { kind: "agent", email: "agent@bmasiamusic.com", role: "agent", agentName: null };
  }
  return match;
}

/**
 * Allow either a logged-in operator session OR a bearer-token agent call
 * (a named token from AGENT_TOKENS, or the shared AGENT_API_TOKEN).
 *
 * A bearer header that matches no token is rejected outright rather than
 * falling back to the cookie session, so a wrong agent token fails loudly.
 */
export async function requireSessionOrToken(req: NextRequest): Promise<Actor> {
  const presented = extractBearer(req);
  if (presented) {
    const agent = actorForToken(presented);
    if (agent) return agent;
    throw new UnauthorizedError("Invalid bearer token");
  }
  const session = await getSession();
  if (!session.isLoggedIn) {
    throw new UnauthorizedError();
  }
  return { kind: "session", email: session.email, role: session.role, agentName: null };
}

/** Human-readable name for notices: "Nina", "Shared agent token", or the user's email. */
export function actorDisplayName(actor: Actor): string {
  if (actor.kind === "agent") {
    if (actor.agentName) return actor.agentName.charAt(0).toUpperCase() + actor.agentName.slice(1);
    return "Shared agent token";
  }
  return actor.email;
}

/**
 * Route helper: resolve the actor or produce the 401 response.
 *
 *   const auth = await authenticate(req);
 *   if (auth instanceof NextResponse) return auth;
 */
export async function authenticate(req: NextRequest): Promise<Actor | NextResponse> {
  try {
    return await requireSessionOrToken(req);
  } catch (e) {
    if (e instanceof UnauthorizedError) {
      return NextResponse.json({ error: e.message }, { status: 401 });
    }
    throw e;
  }
}

/**
 * Compare via SHA-256 digests: equal-length buffers for timingSafeEqual, and the
 * comparison time doesn't depend on the presented token's length.
 */
function timingSafeEqStr(a: string, b: string): boolean {
  const da = createHash("sha256").update(a, "utf8").digest();
  const db = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(da, db);
}

// ───────────────────────────── Password hashing ─────────────────────────────

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEYLEN = 64;

export function hashPassword(plain: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(plain, salt, KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export function verifyPassword(plain: string, stored: string): boolean {
  try {
    const parts = stored.split("$");
    if (parts.length !== 6 || parts[0] !== "scrypt") return false;
    const N = parseInt(parts[1], 10);
    const r = parseInt(parts[2], 10);
    const p = parseInt(parts[3], 10);
    const salt = Buffer.from(parts[4], "hex");
    const expected = Buffer.from(parts[5], "hex");
    const actual = scryptSync(plain, salt, expected.length, { N, r, p });
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// ───────────────────────────── Email allowlist ─────────────────────────────

export function isEmailAllowed(email: string): boolean {
  const allowed = (process.env.ALLOWED_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.length === 0) return false;
  return allowed.includes(email.toLowerCase());
}

// ───────────────────────────── Debug helpers ─────────────────────────────

export function fingerprint(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 8);
}
