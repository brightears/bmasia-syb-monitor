import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticate } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { recordChange } from "@/lib/audit";

const schema = z.object({
  monitored: z.boolean().optional(),
  autoRevertEnabled: z.boolean().optional(),
  chatSpaceId: z.string().nullable().optional(),
  telegramChatId: z.string().nullable().optional(),
});

function onOff(v: boolean): string {
  return v ? "on" : "off";
}

export async function PATCH(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  const actor = await authenticate(req);
  if (actor instanceof NextResponse) return actor;

  let body: z.infer<typeof schema>;
  try {
    body = schema.parse(await req.json());
  } catch {
    return NextResponse.json({ error: "Invalid payload" }, { status: 400 });
  }

  const { id } = await ctx.params;
  const before = await prisma.account.findUnique({ where: { id } });
  if (!before) return NextResponse.json({ error: "Not found" }, { status: 404 });

  if (body.autoRevertEnabled === true) {
    const hasBaseline = await prisma.zone.findFirst({
      where: { accountId: id, monitored: true, approvedPlayFromId: { not: null } },
    });
    if (!hasBaseline) {
      return NextResponse.json(
        { error: "Cannot enable auto-revert: capture at least one zone baseline first." },
        { status: 400 }
      );
    }
  }

  const updated = await prisma.account.update({
    where: { id },
    data: body,
  });

  const changes: string[] = [];
  if (body.monitored !== undefined && body.monitored !== before.monitored) {
    changes.push(`monitoring ${onOff(body.monitored)}`);
  }
  if (body.autoRevertEnabled !== undefined && body.autoRevertEnabled !== before.autoRevertEnabled) {
    changes.push(`auto-revert ${onOff(body.autoRevertEnabled)}`);
  }
  if (body.chatSpaceId !== undefined && body.chatSpaceId !== before.chatSpaceId) {
    changes.push(`Chat space override ${body.chatSpaceId ? `set to ${body.chatSpaceId}` : "cleared"}`);
  }
  if (body.telegramChatId !== undefined && body.telegramChatId !== before.telegramChatId) {
    changes.push(
      `alert Telegram chat ${body.telegramChatId ? `set to ${body.telegramChatId}` : "reset to default"}`
    );
  }
  if (changes.length > 0) {
    await recordChange(actor, {
      action: "account.update",
      accountId: id,
      summary: `changed ${before.businessName}: ${changes.join(", ")}`,
      details: body,
    });
  }

  return NextResponse.json({
    id: updated.id,
    monitored: updated.monitored,
    autoRevertEnabled: updated.autoRevertEnabled,
    preventionApplied: updated.preventionApplied,
    changed: changes,
  });
}

export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  const auth = await authenticate(req);
  if (auth instanceof NextResponse) return auth;

  const { id } = await ctx.params;
  const account = await prisma.account.findUnique({
    where: { id },
    include: {
      zones: { orderBy: { name: "asc" } },
      _count: { select: { alerts: { where: { resolvedAt: null } } } },
    },
  });
  if (!account) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const { _count, ...rest } = account;
  return NextResponse.json({ ...rest, openAlerts: _count.alerts });
}

/**
 * Remove an account from the monitor. Cascades to its zones, alerts, and
 * applied-setting records (see schema.prisma `onDelete: Cascade`). AuditEvent
 * rows are kept.
 *
 * This is a LOCAL delete only — it intentionally fires no SYB mutation. The
 * account keeps whatever prevention/lockdown it already has in Soundtrack;
 * we simply stop tracking it here. Re-add it any time from the dashboard.
 */
export async function DELETE(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  const actor = await authenticate(req);
  if (actor instanceof NextResponse) return actor;

  const { id } = await ctx.params;

  let deleted;
  try {
    deleted = await prisma.account.delete({ where: { id } });
  } catch (e) {
    // P2025 = record to delete was not found.
    if ((e as { code?: string }).code === "P2025") {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    throw e;
  }

  await recordChange(actor, {
    action: "account.delete",
    accountId: id,
    summary: `removed ${deleted.businessName} from the monitor (zones, baselines and alerts deleted here; SYB untouched)`,
  });

  return NextResponse.json({ ok: true });
}
