import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { formatDateTime, relativeTime } from "@/lib/utils";
import AccountControls from "./AccountControls";

export default async function AccountPage(props: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  if (!session.isLoggedIn) redirect("/login");

  const { id } = await props.params;
  const account = await prisma.account.findUnique({
    where: { id },
    include: {
      zones: { orderBy: { name: "asc" } },
      _count: { select: { alerts: { where: { resolvedAt: null } } } },
    },
  });
  if (!account) notFound();

  const changes = await prisma.auditEvent.findMany({
    where: { accountId: id },
    orderBy: { createdAt: "desc" },
    take: 15,
  });

  return (
    <div>
      <div className="mb-2 text-sm text-[var(--fg-dim)]">
        <Link href="/dashboard" className="no-underline">← Dashboard</Link>
      </div>
      <h1 className="mb-6 text-2xl font-semibold">{account.businessName}</h1>

      <AccountControls
        accountId={account.id}
        businessName={account.businessName}
        monitored={account.monitored}
        autoRevertEnabled={account.autoRevertEnabled}
        preventionApplied={account.preventionApplied}
        zones={account.zones.map((z) => ({
          id: z.id,
          name: z.name,
          monitored: z.monitored,
          approvedPlayFromId: z.approvedPlayFromId,
          approvedPlayFromName: z.approvedPlayFromName,
          lastSeenPlayFromId: z.lastSeenPlayFromId,
          lastSeenPlayFromName: z.lastSeenPlayFromName,
          baselineCapturedAt: z.baselineCapturedAt?.toISOString() ?? null,
          driftDetectedAt: z.driftDetectedAt?.toISOString() ?? null,
          staffControlLocked: z.staffControlLocked,
        }))}
      />

      <div className="mt-8 grid grid-cols-3 gap-6 text-sm">
        <div>
          <div className="text-[var(--fg-dim)]">Open alerts</div>
          <div className="text-lg">{account._count.alerts}</div>
        </div>
        <div>
          <div className="text-[var(--fg-dim)]">Last polled</div>
          <div className="text-lg">{relativeTime(account.lastPolledAt)}</div>
        </div>
        <div>
          <div className="text-[var(--fg-dim)]">Onboarded</div>
          <div className="text-lg">{relativeTime(account.onboardedAt)}</div>
        </div>
      </div>

      <div className="mt-10">
        <h2 className="mb-2 text-lg font-semibold">Recent changes</h2>
        {changes.length === 0 ? (
          <p className="text-sm text-[var(--fg-dim)]">No changes recorded yet.</p>
        ) : (
          <table className="w-full border-collapse text-sm">
            <tbody>
              {changes.map((c) => (
                <tr key={c.id} className="align-top">
                  <td className="whitespace-nowrap border-b border-[var(--border)] py-1.5 pr-4 text-[var(--fg-dim)]">
                    {formatDateTime(c.createdAt)}
                  </td>
                  <td className="whitespace-nowrap border-b border-[var(--border)] py-1.5 pr-4">
                    {c.actor}
                  </td>
                  <td className="border-b border-[var(--border)] py-1.5">
                    {c.summary}
                    {c.ok ? null : <span className="ml-2 text-[var(--crit)]">failed</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
