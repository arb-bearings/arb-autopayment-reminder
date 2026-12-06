import Link from "next/link";
import type { Route } from "next";
import { DashboardShell } from "@/components/dashboard-shell";
import { RefreshReminderStatus } from "@/components/refresh-reminder-status";
import { isAdminUser, requireUser } from "@/lib/auth";
import { readReminderStatus, reminderStatuses } from "@/lib/reminder-status";

const labels = { sent: "Sent", failed: "Failed", pending: "Pending", sending: "Sending", unknown: "Unconfirmed" };
function dateTime(value?: string) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" }).format(date);
}

export default async function ReminderStatusPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requireUser();
  const raw = await searchParams;
  const params = Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  const result = await readReminderStatus(user, params);
  const url = (changes: Record<string, string>) => `/dashboard/reminder-status?${new URLSearchParams({ ...params, page: "1", ...changes })}` as Route;
  return <DashboardShell title="Reminder status" description="Check every reminder's outcome and the recorded reason. Times are shown in India time."
    companyName={user.companyName} companyCode={user.companyCode} userName={user.name} isAdmin={isAdminUser(user)} userRole={user.role} canSendManualReminders={user.canSendManualReminders}>
    <section className="glass-panel">
      <div className="section-heading"><div><h2>Dispatch results</h2><p>Sent means accepted by the sending provider; it does not confirm inbox delivery. Unconfirmed means an attempt started but no reliable final result was saved. Check the provider before resending.</p></div><RefreshReminderStatus /></div>
      <nav className="reminder-status-tabs" aria-label="Reminder status filters">
        <Link className={`admin-tab-link ${!params.status ? "is-active" : ""}`} href={url({ status: "" })}>All ({result.counts.reduce((sum, item) => sum + item.count, 0)})</Link>
        {reminderStatuses.map(status => <Link key={status} className={`admin-tab-link ${params.status === status ? "is-active" : ""}`} href={url({ status })}>
          {labels[status]} ({result.counts.find(item => item._id === status)?.count || 0})
        </Link>)}
      </nav>
      <details className="reminder-filter-panel" style={{ margin: "1rem 0" }}>
        <summary>Search and filter reminders</summary>
      <form method="get" className="reminder-filter-form">
        <input type="hidden" name="status" value={params.status || ""} />
        <label className="field"><span>Search dealer, invoice, recipient or reason</span><input name="q" defaultValue={params.q || ""} maxLength={150} /></label>
        <label className="field"><span>Reminder generated on (India time)</span><input type="date" name="date" defaultValue={params.date || ""} /></label>
        <button className="button" type="submit">Apply filters</button>
        <Link className="button button-secondary" href={"/dashboard/reminder-status" as Route}>Clear filters</Link>
      </form>
      </details>
      <p>{result.total} reminders match. Older pending records may have no saved attempt details; they are not proof that delivery failed.</p>
      <div className="table-wrap"><table><thead><tr><th>Generated</th><th>Dealer / invoice</th><th>Channel / recipient</th><th>Status</th><th>Attempt / sent time</th><th>Reason / next step</th></tr></thead>
        <tbody>{result.rows.length === 0 ? <tr><td colSpan={6}>No reminders match these filters.</td></tr> : result.rows.map(row => <tr key={row.id}>
          <td>{dateTime(row.createdAt)}</td><td>{row.dealerName || row.dealerCode || "—"}<br /><small>{row.invoiceNumber || "No invoice reference"}</small></td>
          <td>{row.channel}<br />{row.recipient || "No recipient"}</td>
          <td><strong style={{ color: row.status === "failed" ? "var(--danger, #b91c1c)" : undefined }}>{labels[row.status] || row.status}</strong></td>
          <td>{dateTime(row.sentAt || row.attemptedAt)}</td>
          <td style={{ minWidth: 220, maxWidth: 440, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{row.failureReason || (
            row.status === "sent" ? "Accepted by provider." : row.status === "unknown" ? "No final result saved. Check the provider before trying again." : row.status === "sending" ? "Attempt in progress. Refresh to check its result." : row.status === "failed" ? "Failure reason was not saved by the older sender." : "No confirmed sending result has been saved."
          )}</td>
        </tr>)}</tbody></table></div>
      <div className="form-actions" style={{ marginTop: "1rem" }}>
        {result.page > 1 && <Link className="button button-secondary" href={url({ page: String(result.page - 1) })}>Previous</Link>}
        <span>Page {result.page} of {Math.max(1, Math.ceil(result.total / 50))}</span>
        {result.page * 50 < result.total && <Link className="button button-secondary" href={url({ page: String(result.page + 1) })}>Next</Link>}
      </div>
    </section>
  </DashboardShell>;
}
