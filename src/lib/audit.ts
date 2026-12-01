/**
 * Change record + agent notices.
 *
 * Every write route calls recordChange() after the change. It stores one
 * AuditEvent row (for sessions and agents alike) and, when the caller is an
 * agent token, sends one short line through the ops channel in notify.ts
 * (CHAT_WEBHOOK_URL + TELEGRAM_CHAT_ID), e.g.
 *
 *   SYB Monitor: Nina set baseline of Acme Hotel / Lobby to Chill Mix
 *
 * Neither the audit write nor the notice can fail the request: the change has
 * already happened, so failures are logged and reflected in AuditEvent.notice.
 */

import type { Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { actorDisplayName, type Actor } from "./auth";
import { dispatchOpsMessage } from "./notify";

const NOTICE_TIMEOUT_MS = 5_000;

export interface ChangeRecord {
  action: string;
  /** Verb phrase without the actor: "set baseline of Acme / Lobby to Chill Mix". */
  summary: string;
  accountId?: string | null;
  zoneId?: string | null;
  details?: Prisma.InputJsonValue;
  ok?: boolean;
  /** Default true. Set false for non-changes (e.g. a manual sync) to skip the agent notice. */
  notify?: boolean;
}

export async function recordChange(actor: Actor, rec: ChangeRecord): Promise<void> {
  let notice: string | null = null;

  if (actor.kind === "agent" && rec.notify !== false) {
    const line = `SYB Monitor: ${actorDisplayName(actor)} ${rec.summary}${rec.ok === false ? " (failed)" : ""}`;
    try {
      // Short timeout: the change is already made, a slow channel mustn't hold the response.
      const res = await dispatchOpsMessage(line, { timeoutMs: NOTICE_TIMEOUT_MS });
      notice = res.channels.length > 0 ? res.channels.join(",") : null;
      if (res.errors.length > 0) {
        notice = [notice, `errors: ${res.errors.join("; ")}`].filter(Boolean).join(" | ");
        console.error(`[audit] notice errors: ${res.errors.join("; ")}`);
      }
    } catch (e) {
      notice = `errors: ${(e as Error).message}`;
      console.error(`[audit] notice failed: ${(e as Error).message}`);
    }
  }

  try {
    await prisma.auditEvent.create({
      data: {
        actor: actor.email,
        actorKind: actor.kind,
        action: rec.action,
        accountId: rec.accountId ?? null,
        zoneId: rec.zoneId ?? null,
        summary: rec.summary,
        details: rec.details,
        ok: rec.ok ?? true,
        notice: notice ? notice.slice(0, 1000) : null,
      },
    });
  } catch (e) {
    console.error(`[audit] could not write AuditEvent (${rec.action}): ${(e as Error).message}`);
  }
}

/** "Acme Hotel" or "Acme Hotel / Lobby" for summaries, falling back to IDs. */
export function placeLabel(
  account: { businessName?: string | null; id: string } | null | undefined,
  zone?: { name?: string | null; id: string } | null
): string {
  const a = account ? account.businessName || account.id : "unknown account";
  return zone ? `${a} / ${zone.name || zone.id}` : a;
}
