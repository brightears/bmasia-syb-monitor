/**
 * Named SYB queries + mutations the monitor uses.
 *
 * Keep this file mutation-aware — every fn here that mutates is exported
 * with a `mutate*` prefix so callers grep-find them and gate properly.
 */

import { graphql, SybError } from "./syb";

// ───────────────────────────── Types ─────────────────────────────

export interface SybAccount {
  id: string;
  businessName: string;
}

export interface SybZone {
  id: string;
  name: string;
  playFrom?: {
    __typename?: string;
    id: string;
    name?: string;
  } | null;
  settings?: {
    staffControl?: boolean | null;
  } | null;
}

export interface SybActivityLogActor {
  __typename: string;
  device?: { id?: string; name?: string; platform?: string; type?: string };
  user?: { id?: string; name?: string; email?: string };
  name?: string; // InternalActor.name (e.g. "public_api")
  raw?: unknown;
}

export interface SybActivityLogEntry {
  id: string;
  timestamp: string;
  action: string;
  description?: string | null;
  actor: SybActivityLogActor | null;
  diff: {
    type?: string;
    old?: unknown;
    new?: unknown;
  } | null;
}

export interface SybActivityLogPage {
  total?: number;
  endCursor?: string | null;
  hasNextPage: boolean;
  entries: SybActivityLogEntry[];
}

// ───────────────────────────── Queries ─────────────────────────────

const ACCOUNTS_PAGE_QUERY = `
  query AccountsPage($first: Int!, $after: String) {
    me {
      ... on PublicAPIClient {
        accounts(first: $first, after: $after) {
          edges {
            cursor
            node { id businessName }
          }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
`;

interface AccountsPageResp {
  me: {
    accounts: {
      edges: { cursor: string; node: SybAccount }[];
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
    };
  } | null;
}

/**
 * Fetch ALL accounts visible to the operator token, walking the cursor to the
 * end of the connection, then return them sorted by name.
 *
 * This used to take a fixed `limit` (default 200; the API route passed 500) and
 * stop once that many rows were collected. BMAsia has more accounts than the
 * cap, so the "Add account" picker silently ended mid-alphabet — anything past
 * the cutoff (e.g. "Park Hyatt Maldives Hadahaa") was never fetched, and the
 * client-side filter couldn't match what was never loaded. We now page to the
 * end.
 *
 * `maxPages` is a hard iteration ceiling so a misbehaving connection (a cursor
 * that advances but yields no new rows, or `hasNextPage` stuck true) can't spin
 * the request loop forever. At pageSize 50, the default covers 10k accounts. If
 * we ever stop while SYB still reports more, we warn so the truncation is
 * greppable in the logs rather than silent.
 */
export async function listAccounts(maxPages = 200): Promise<SybAccount[]> {
  const out: SybAccount[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  let truncated = false;
  const pageSize = 50;

  for (let page = 0; page < maxPages; page++) {
    const data: AccountsPageResp = await graphql<AccountsPageResp>(
      ACCOUNTS_PAGE_QUERY,
      { first: pageSize, after: cursor }
    );
    const conn = data.me?.accounts;
    if (!conn) break;

    let added = 0;
    for (const edge of conn.edges) {
      if (seen.has(edge.node.id)) continue; // defensive de-dup
      seen.add(edge.node.id);
      out.push(edge.node);
      added++;
    }

    if (!conn.pageInfo.hasNextPage) break; // reached the end — the normal exit

    // Non-terminating signatures: no/duplicate cursor, or a page that claims
    // "more" but added nothing new. Bail instead of looping forever.
    const next = conn.pageInfo.endCursor;
    if (!next || next === cursor || added === 0) {
      truncated = true;
      break;
    }
    cursor = next;

    if (page === maxPages - 1) truncated = true; // hit the ceiling with more to go
  }

  if (truncated) {
    console.warn(
      `[listAccounts] returned ${out.length} accounts but SYB still reports more — ` +
        `list may be truncated (cursor stalled or maxPages=${maxPages} hit). Investigate / raise maxPages.`
    );
  }

  // Case-/accent-insensitive so "MELIÁ" sorts with "Melia" and the picker reads
  // as a clean A→Z list instead of SYB's raw ordering.
  return out.sort((a, b) =>
    a.businessName.localeCompare(b.businessName, undefined, {
      sensitivity: "base",
      numeric: true,
    })
  );
}

const ACCOUNT_WITH_ZONES_QUERY = `
  query AccountWithZones($id: ID!) {
    account(id: $id) {
      id
      businessName
      settings {
        enableActivityLog
        restrictEditMusic
        restrictDiscoverMusic
        restrictBlockTracks
        restrictUnpairingFromPairedDevices
      }
      locations(first: 100) {
        edges {
          node {
            id
            name
            soundZones(first: 100) {
              edges {
                node {
                  id
                  name
                  playFrom { __typename ... on Playlist { id name } ... on Schedule { id name } }
                  settings { staffControl }
                }
              }
            }
          }
        }
      }
    }
  }
`;

export interface AccountFullState {
  id: string;
  businessName: string;
  settings: {
    enableActivityLog?: boolean | null;
    restrictEditMusic?: boolean | null;
    restrictDiscoverMusic?: boolean | null;
    restrictBlockTracks?: boolean | null;
    restrictUnpairingFromPairedDevices?: boolean | null;
  };
  zones: Array<
    SybZone & {
      locationId: string;
      locationName: string;
    }
  >;
}

export async function getAccountWithZones(
  accountId: string
): Promise<AccountFullState | null> {
  const data = await graphql<{ account: any }>(ACCOUNT_WITH_ZONES_QUERY, {
    id: accountId,
  });
  const a = data.account;
  if (!a) return null;

  const zones: AccountFullState["zones"] = [];
  for (const locEdge of a.locations?.edges ?? []) {
    const loc = locEdge.node;
    for (const zEdge of loc.soundZones?.edges ?? []) {
      const z = zEdge.node;
      zones.push({
        id: z.id,
        name: z.name,
        playFrom: z.playFrom ?? null,
        settings: z.settings ?? null,
        locationId: loc.id,
        locationName: loc.name,
      });
    }
  }

  return {
    id: a.id,
    businessName: a.businessName,
    settings: a.settings ?? {},
    zones,
  };
}

// Fields selected on every ActivityLogItem (account- and zone-level logs).
//
// The `diffEntity` fragments MUST alias `old` / `new`. ActivityLogJSONDiff.old is
// `JSON!` while ActivityLogReferenceDiff.old is `ActivityLogReference`, and GraphQL's
// "fields in set can merge" rule forbids one response key with two types. SYB began
// enforcing that rule around 2 Nov 2026 and rejected the whole query ("differing
// types 'JSON!' and 'ActivityLogReference' for objectName 'old'"), which left the
// poller reading nothing for two weeks. Keep the aliases.
const ACTIVITY_LOG_REFERENCE_FIELDS = `
  __typename
  ... on PlaylistReference { playlist { id name } }
  ... on ScheduleReference { schedule { id name } }
  ... on DeviceReference { device { id name } }
  ... on TrackReference { track { id name } }
`;

const ACTIVITY_LOG_CONNECTION_FIELDS = `
  total
  edges {
    cursor
    node {
      id
      timestamp
      action
      description
      actor {
        entity {
          __typename
          ... on DeviceActor {
            device { id name type platform osVersion }
          }
          ... on UserActor {
            user { id name email }
          }
          ... on ActivityLogUserActor {
            user { id name email }
          }
          ... on InternalActor {
            name
          }
        }
      }
      diff {
        type
        diffEntity {
          __typename
          ... on ActivityLogJSONDiff { jsonOld: old jsonNew: new }
          ... on ActivityLogReferenceDiff {
            refOld: old { ${ACTIVITY_LOG_REFERENCE_FIELDS} }
            refNew: new { ${ACTIVITY_LOG_REFERENCE_FIELDS} }
          }
        }
      }
    }
  }
  pageInfo { hasNextPage endCursor }
`;

export const ACTIVITY_LOG_QUERY = `
  query AccountActivityLog($id: ID!, $first: Int!, $after: String) {
    account(id: $id) {
      activityLog(first: $first, after: $after) { ${ACTIVITY_LOG_CONNECTION_FIELDS} }
    }
  }
`;

function normalizeActor(rawActor: any): SybActivityLogActor | null {
  if (!rawActor) return null;
  const ent = rawActor.entity ?? rawActor;
  const typeName = ent?.__typename ?? "Unknown";
  const out: SybActivityLogActor = { __typename: typeName, raw: ent };
  if (ent?.device) out.device = ent.device;
  if (ent?.user) out.user = ent.user;
  if (ent?.name) out.name = ent.name;
  return out;
}

function normalizeDiff(rawDiff: any): SybActivityLogEntry["diff"] {
  if (!rawDiff) return null;
  const ent = rawDiff.diffEntity ?? {};
  const kind = ent?.__typename ?? rawDiff.type ?? null;
  if (kind === "ActivityLogJSONDiff") {
    return { type: "json", old: ent.jsonOld ?? null, new: ent.jsonNew ?? null };
  }
  if (kind === "ActivityLogReferenceDiff") {
    return { type: "reference", old: ent.refOld ?? null, new: ent.refNew ?? null };
  }
  return { type: rawDiff.type ?? "unknown", old: null, new: null };
}

function toActivityLogPage(log: any): SybActivityLogPage {
  if (!log) {
    return { total: 0, endCursor: null, hasNextPage: false, entries: [] };
  }
  const entries: SybActivityLogEntry[] = (log.edges ?? []).map((e: any) => ({
    id: e.node.id,
    timestamp: e.node.timestamp,
    action: e.node.action,
    description: e.node.description ?? null,
    actor: normalizeActor(e.node.actor),
    diff: normalizeDiff(e.node.diff),
  }));
  return {
    total: log.total,
    endCursor: log.pageInfo?.endCursor ?? null,
    hasNextPage: !!log.pageInfo?.hasNextPage,
    entries,
  };
}

export async function fetchActivityLogPage(
  accountId: string,
  opts: { first?: number; after?: string | null } = {}
): Promise<SybActivityLogPage> {
  const data = await graphql<{ account: any }>(ACTIVITY_LOG_QUERY, {
    id: accountId,
    first: opts.first ?? 50,
    after: opts.after ?? null,
  });
  return toActivityLogPage(data.account?.activityLog);
}

// PLAY_FROM_CHANGED + most zone-touching events live on SoundZone.activityLog,
// not Account.activityLog. Account.activityLog only surfaces account-scoped
// events (ACCOUNT_SETTING_CHANGED, user-mgmt). For drift detection we poll
// per-monitored-zone.
export const SOUND_ZONE_ACTIVITY_LOG_QUERY = `
  query SoundZoneActivityLog($id: ID!, $first: Int!, $after: String) {
    soundZone(id: $id) {
      activityLog(first: $first, after: $after) { ${ACTIVITY_LOG_CONNECTION_FIELDS} }
    }
  }
`;

export async function fetchSoundZoneActivityLogPage(
  soundZoneId: string,
  opts: { first?: number; after?: string | null } = {}
): Promise<SybActivityLogPage> {
  const data = await graphql<{ soundZone: any }>(SOUND_ZONE_ACTIVITY_LOG_QUERY, {
    id: soundZoneId,
    first: opts.first ?? 50,
    after: opts.after ?? null,
  });
  return toActivityLogPage(data.soundZone?.activityLog);
}

// ───────────────────────────── Mutations (gated by caller) ─────────────────────────────

const ACCOUNT_UPDATE_SETTINGS = `
  mutation AccountUpdate($input: AccountUpdateInput!) {
    accountUpdate(input: $input) {
      account {
        id
        settings {
          enableActivityLog
          restrictEditMusic
          restrictDiscoverMusic
          restrictBlockTracks
          restrictUnpairingFromPairedDevices
        }
      }
    }
  }
`;

export interface PreventionAccountSettings {
  enableActivityLog?: boolean;
  restrictEditMusic?: boolean;
  restrictDiscoverMusic?: boolean;
  restrictBlockTracks?: boolean;
  restrictUnpairingFromPairedDevices?: boolean;
}

export async function mutateAccountSettings(
  accountId: string,
  settings: PreventionAccountSettings
): Promise<void> {
  await graphql(ACCOUNT_UPDATE_SETTINGS, {
    input: { id: accountId, settings },
  });
}

const ZONE_UPDATE_SETTINGS = `
  mutation SoundZoneUpdateSettings($input: SoundZoneUpdateSettingsInput!) {
    soundZoneUpdateSettings(input: $input) {
      soundZones
      settings { staffControl }
    }
  }
`;

export async function mutateZoneSettings(
  zoneIdOrIds: string | string[],
  settings: { staffControl?: boolean }
): Promise<void> {
  const soundZones = Array.isArray(zoneIdOrIds) ? zoneIdOrIds : [zoneIdOrIds];
  await graphql(ZONE_UPDATE_SETTINGS, {
    input: { soundZones, settings },
  });
}

// Change a zone's playback source. We use setPlayFrom, NOT soundZoneAssignSource:
// "assign" only writes the assignment and silently no-ops on SONOS-paired zones,
// whereas setPlayFrom actively changes playback and works across device types
// (confirmed against BMAsia's Riff client + the live SetPlayFromInput schema —
// { soundZone: ID!, source: ID! }). Payload carries no useful fields, so callers
// verify the result by re-reading playFrom (see getSoundZonePlayFrom).
const SET_PLAY_FROM = `
  mutation SetPlayFrom($input: SetPlayFromInput!) {
    setPlayFrom(input: $input) {
      __typename
    }
  }
`;

export async function mutateSetPlayFrom(
  zoneId: string,
  sourceId: string
): Promise<void> {
  await graphql(SET_PLAY_FROM, {
    input: { soundZone: zoneId, source: sourceId },
  });
}

// Read a single zone's current playFrom — used to VERIFY a revert actually took
// (setPlayFrom returns nothing meaningful, and a 200 doesn't prove the zone
// switched, especially on SONOS).
const SOUND_ZONE_PLAY_FROM_QUERY = `
  query SoundZonePlayFrom($id: ID!) {
    soundZone(id: $id) {
      id
      playFrom { __typename ... on Playlist { id name } ... on Schedule { id name } }
    }
  }
`;

export async function getSoundZonePlayFrom(
  zoneId: string
): Promise<{ id: string; name: string | null; typeName: string | null } | null> {
  const data = await graphql<{ soundZone: { playFrom: any } | null }>(
    SOUND_ZONE_PLAY_FROM_QUERY,
    { id: zoneId }
  );
  const pf = data.soundZone?.playFrom;
  if (!pf) return null;
  return {
    id: pf.id,
    name: pf.name ?? null,
    typeName: pf.__typename ?? null,
  };
}

// ───────────────────────────── Source lookups (read-only) ─────────────────────────────

export interface SybSource {
  id: string;
  name: string | null;
  /** "Playlist" | "Schedule" — same as the playFrom __typename. */
  type: "Playlist" | "Schedule";
}

const PLAYLIST_BY_ID_QUERY = `
  query PlaylistById($id: ID!) { playlist(id: $id) { id name } }
`;
const SCHEDULE_BY_ID_QUERY = `
  query ScheduleById($id: ID!) { schedule(id: $id) { id name } }
`;

export type SourceLookupFailure = "rate_limited" | "forbidden" | "error";

/** A source lookup that failed for a reason other than "no such ID". */
export class SourceLookupError extends Error {
  kind: SourceLookupFailure;
  constructor(kind: SourceLookupFailure, message: string) {
    super(message);
    this.name = "SourceLookupError";
    this.kind = kind;
  }
}

type LookupOutcome =
  | { kind: "found"; source: SybSource }
  | { kind: "not_found" }
  | { kind: SourceLookupFailure; message: string };

const NOT_FOUND_RE =
  /not[ _-]?found|no such|does ?n[o']t exist|unknown (id|node)|invalid (id|global id)|could not (find|resolve|decode)|malformed|expected .*(playlist|schedule)|is not a (playlist|schedule)|wrong type/i;
const RATE_LIMIT_RE = /rate.?limit|too many requests|throttl|quota/i;
const FORBIDDEN_RE = /forbidden|unauthori[sz]ed|permission|not allowed|access denied/i;

/** Sort one failed SYB call into not-found / rate-limited / forbidden / other. */
function classifySybFailure(e: unknown): LookupOutcome {
  if (!(e instanceof SybError)) {
    return { kind: "error", message: (e as Error)?.message ?? String(e) };
  }
  const msgs = Array.isArray(e.errors)
    ? (e.errors as Array<{ message?: string; extensions?: { code?: string } }>)
        .map((x) => `${x.message ?? ""} ${x.extensions?.code ?? ""}`)
        .join("; ")
    : "";
  const text = `${e.message} ${msgs}`;
  if (e.status === 429 || RATE_LIMIT_RE.test(text)) return { kind: "rate_limited", message: e.message };
  if (e.status === 401 || e.status === 403 || FORBIDDEN_RE.test(text)) {
    return { kind: "forbidden", message: e.message };
  }
  if (e.status === 404 || (e.status === undefined && e.errors !== undefined && NOT_FOUND_RE.test(text))) {
    return { kind: "not_found" };
  }
  // Other HTTP 4xx whose body says the ID doesn't exist (SYB may answer a bad ID with 400).
  if (e.status !== undefined && e.status >= 400 && e.status < 500 && NOT_FOUND_RE.test(text)) {
    return { kind: "not_found" };
  }
  return { kind: "error", message: e.message };
}

async function lookup(
  query: string,
  field: "playlist" | "schedule",
  type: SybSource["type"],
  id: string
): Promise<LookupOutcome> {
  try {
    const d = await graphql<Record<string, { id?: string; name?: string | null } | null>>(query, { id });
    const node = d[field];
    if (node?.id) return { kind: "found", source: { id: node.id, name: node.name ?? null, type } };
    return { kind: "not_found" };
  } catch (e) {
    return classifySybFailure(e);
  }
}

/**
 * Look up a playlist or schedule by ID so a baseline gets the ID, name and type
 * SYB has on record (and a bad ID is caught before it becomes a baseline).
 * Both lookups run unless the playlist one finds it; a not-found on either
 * (GraphQL error or HTTP 404) doesn't stop the other.
 *
 * Returns null only when both say "not found". Throws SourceLookupError when
 * neither found it and at least one failed for another reason: rate limit,
 * permission, or anything else (outage, missing token).
 */
export async function resolveSource(id: string): Promise<SybSource | null> {
  const p = await lookup(PLAYLIST_BY_ID_QUERY, "playlist", "Playlist", id);
  if (p.kind === "found") return p.source;
  const s = await lookup(SCHEDULE_BY_ID_QUERY, "schedule", "Schedule", id);
  if (s.kind === "found") return s.source;

  const failures = [p, s].filter(
    (o): o is { kind: SourceLookupFailure; message: string } =>
      o.kind === "rate_limited" || o.kind === "forbidden" || o.kind === "error"
  );
  if (failures.length === 0) return null;
  const pick = (k: SourceLookupFailure) => failures.find((f) => f.kind === k);
  const rl = pick("rate_limited");
  if (rl) {
    throw new SourceLookupError(
      "rate_limited",
      `SYB is rate-limiting the monitor; couldn't check source ${id}. Try again in a minute. (${rl.message})`
    );
  }
  const fb = pick("forbidden");
  if (fb) {
    throw new SourceLookupError(
      "forbidden",
      `SYB refused the lookup of source ${id} (permission). The monitor's SYB token may not see it. (${fb.message})`
    );
  }
  throw new SourceLookupError(
    "error",
    `Couldn't check source ${id} in SYB: ${failures[0].message}`
  );
}

const MUSIC_LIBRARY_PLAYLISTS_QUERY = `
  query LibraryPlaylists($id: ID!, $first: Int!, $after: String) {
    account(id: $id) {
      musicLibrary {
        playlists(first: $first, after: $after) {
          edges { node { id name } }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
`;
const MUSIC_LIBRARY_SCHEDULES_QUERY = `
  query LibrarySchedules($id: ID!, $first: Int!, $after: String) {
    account(id: $id) {
      musicLibrary {
        schedules(first: $first, after: $after) {
          edges { node { id name } }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
`;

type LibraryConn = {
  edges: Array<{ node: { id: string; name?: string | null } }>;
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
};

async function pageLibrary(
  query: string,
  field: "playlists" | "schedules",
  accountId: string,
  maxPages: number
): Promise<{ items: Array<{ id: string; name: string | null }>; truncated: boolean }> {
  const items: Array<{ id: string; name: string | null }> = [];
  let after: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const data: { account: { musicLibrary: Record<string, LibraryConn | undefined> | null } | null } =
      await graphql(query, { id: accountId, first: 100, after });
    const conn = data.account?.musicLibrary?.[field];
    if (!conn) break;
    for (const e of conn.edges) items.push({ id: e.node.id, name: e.node.name ?? null });
    const next = conn.pageInfo.endCursor;
    if (!conn.pageInfo.hasNextPage || !next || next === after) {
      return { items, truncated: false };
    }
    after = next;
  }
  return { items, truncated: true };
}

/**
 * The playlists + schedules saved in an account's SYB music library — the
 * sources a zone baseline can point at without extra lookups. Read-only.
 */
export async function listAccountSources(
  accountId: string,
  maxPages = 10
): Promise<{
  playlists: Array<{ id: string; name: string | null }>;
  schedules: Array<{ id: string; name: string | null }>;
  truncated: boolean;
}> {
  const [p, s] = await Promise.all([
    pageLibrary(MUSIC_LIBRARY_PLAYLISTS_QUERY, "playlists", accountId, maxPages),
    pageLibrary(MUSIC_LIBRARY_SCHEDULES_QUERY, "schedules", accountId, maxPages),
  ]);
  return { playlists: p.items, schedules: s.items, truncated: p.truncated || s.truncated };
}
