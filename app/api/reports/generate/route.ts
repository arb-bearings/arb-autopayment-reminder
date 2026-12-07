import { NextResponse } from "next/server";
import { canAccessReports, requireOperationPassword } from "@/lib/access-control";
import { requireUser } from "@/lib/auth";
import { recordAuditLog } from "@/lib/audit";
import { sendDailyActivityReport, sendSalespersonSummaries } from "@/lib/reports";
import { readDatabase } from "@/lib/storage";
import { filterSharedCompanyRecords, getCompanyWorkspaceContextForUser } from "@/lib/company-workspace";

export async function POST(request: Request) {
  const user = await requireUser();
  const formData = await request.formData();
  const reportDateValue = String(formData.get("reportDate") || "");
  const reportDate = reportDateValue ? new Date(reportDateValue) : new Date();

  try {
    if (!canAccessReports(user)) {
      throw new Error("Report access denied.");
    }
    await requireOperationPassword(user, "report_generation", String(formData.get("operationPassword") || ""));

    const result = await sendDailyActivityReport(user, reportDate);

    // Also dispatch Salesperson Summaries
    const database = await readDatabase();
    const workspace = getCompanyWorkspaceContextForUser(database, user);
    const day = reportDate.toISOString().slice(0, 10);
    const logs = filterSharedCompanyRecords(database.reminderLogs, workspace.sharedOwnerIds);
    const todaySentLogs = logs.filter((entry) => (entry.sentAt || entry.scheduledFor || entry.createdAt || "").slice(0, 10) === day && entry.status === "sent");
    const salespersonResults = await sendSalespersonSummaries(user, todaySentLogs);
    const salespersonCount = salespersonResults.filter((r) => r.sent).length;

    await recordAuditLog(
      user,
      "Report Generation",
      "success",
      `Generated report for ${result.report.date}; admin recipients: ${result.recipientCount}; salesperson summaries: ${salespersonCount}.`
    );

    const spDetails = salespersonResults.map((entry) =>
      `${entry.name}: ${entry.generated ? "generated" : "not generated"}, ${entry.sent ? "sent" : "not sent"}${entry.reason ? ` (${entry.reason})` : ""}`
    ).join("; ") || "No managers configured.";

    return NextResponse.redirect(
      new URL(
        `/dashboard/settings/reports?message=${encodeURIComponent(
            `Daily activity report: ${result.generated ? "generated" : "not generated"}, ${result.sent ? `sent to ${result.recipientCount} recipients` : "not sent"}${result.error ? ` (${result.error})` : ""}. Manager reports: ${salespersonCount}/${salespersonResults.length} sent. ${spDetails}`
        )}`,
        request.url
      ),
      { status: 303 }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Report generation failed.";
    await recordAuditLog(user, "Report Generation", "failed", message);
    return NextResponse.redirect(
      new URL(`/dashboard/settings/reports?error=${encodeURIComponent(message)}`, request.url),
      { status: 303 }
    );
  }
}
