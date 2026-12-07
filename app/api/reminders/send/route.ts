import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import {
  canDispatchReminders,
  requireOperationPassword
} from "@/lib/access-control";
import { recordAuditLog } from "@/lib/audit";
import { createManualRemindersForDues, sendPendingReminders } from "@/lib/reminder-engine";
import { sendDailyActivityReport, sendSalespersonSummaries } from "@/lib/reports";

function makeRedirect(url: URL | string, reminderCount: number, status = 303) {
  const res = NextResponse.redirect(url, { status });
  res.headers.set("x-reminder-count", String(reminderCount));
  res.headers.set("access-control-expose-headers", "x-reminder-count");
  return res;
}

function makeResponse(
  request: NextRequest | Request,
  redirectPath: string,
  reminderCount: number
) {
  const isClientFetch = (request.headers.get("x-queue-fetch") === "1");
  const redirectUrl = new URL(redirectPath, request.url).toString();
  if (isClientFetch) {
    return NextResponse.json({ count: reminderCount, redirectUrl }, { status: 200 });
  }
  return makeRedirect(redirectUrl, reminderCount);
}


export async function POST(request: NextRequest) {
  const user = await requireUser();
  const formData = await request.formData();
  const dueId = String(formData.get("dueId") || "").trim();
  const dueIds = formData.getAll("dueIds").map((entry) => String(entry).trim()).filter(Boolean);
  const ruleId = String(formData.get("ruleId") || "").trim();
  const bulkSelection = String(formData.get("bulkSelection") || "");
  const logIds = formData.getAll("logIds").map((entry) => String(entry).trim()).filter(Boolean);
  const isQueueSend = formData.get("isQueueSend") === "true";
  const operationPassword = String(formData.get("operationPassword") || "");
  const selectedChannels = {
    email: formData.get("channelEmail") === "on",
    whatsapp: formData.get("channelWhatsapp") === "on",
    sms: formData.get("channelSms") === "on"
  };
  const hasChannelOverride =
    selectedChannels.email || selectedChannels.whatsapp || selectedChannels.sms;

  try {
    if (!canDispatchReminders(user)) {
      throw new Error("Reminder dispatch access denied.");
    }

    await requireOperationPassword(user, "dispatch", operationPassword);

    const selectedDueIds = dueIds.length > 0 ? dueIds : dueId ? [dueId] : [];

    if (bulkSelection === "selected" && selectedDueIds.length === 0) {
      throw new Error("Select at least one due record before dispatching reminders.");
    }

    let logs: Awaited<ReturnType<typeof sendPendingReminders>> = [];
    let skippedNote = "";

    if (selectedDueIds.length > 0 && ruleId) {
      const created = await createManualRemindersForDues(
        user.id,
        selectedDueIds,
        ruleId,
        hasChannelOverride ? selectedChannels : undefined
      );

      if (created.length > 0) {
        logs = await sendPendingReminders(
          user.id,
          undefined,
          created.map((entry) => entry.id)
        );
      }

      const skippedCount = selectedDueIds.length - created.length;
      if (skippedCount > 0) {
        skippedNote = ` (skipped ${skippedCount} invoice${skippedCount === 1 ? "" : "s"} with no matched contact)`;
      }
    } else if (isQueueSend) {
      if (logIds.length === 0) {
        throw new Error("Select at least one reminder from the queue before sending.");
      }
      logs = await sendPendingReminders(user.id, undefined, logIds);
    } else {
      logs = await sendPendingReminders(user.id);
    }

    // Safely generate and send salesperson/manager summaries and owner activity report
    const managerReports = await sendSalespersonSummaries(user, logs).catch((err) => {
      console.error("Manager report dispatch failed:", err);
      return [{ name: "Manager reports", email: "", generated: false, sent: false, status: "failed" as const, reason: err instanceof Error ? err.message : "Unexpected report error." }];
    });
    let activityReport: { generated: boolean; sent: boolean; reason?: string };
    try {
      const result = await sendDailyActivityReport(user);
      activityReport = { generated: result.generated, sent: result.sent, ...(result.error ? { reason: result.error } : {}) };
    } catch (err) {
      console.error("Daily activity report dispatch failed:", err);
      activityReport = { generated: false, sent: false, reason: err instanceof Error ? err.message : "Unexpected report error." };
    }
    const managerSentCount = managerReports.filter((entry) => entry.sent).length;
    const managerGeneratedCount = managerReports.filter((entry) => entry.generated).length;
    const managerDetails = managerReports.map((entry) =>
      `${entry.name}: ${entry.generated ? "generated" : "not generated"}, ${entry.sent ? "sent" : "not sent"}${entry.reason ? ` (${entry.reason})` : ""}`
    ).join("; ") || "No managers configured.";
    const reportMessage = `Daily activity report: ${activityReport.generated ? "generated" : "not generated"}, ${activityReport.sent ? "sent" : "not sent"}${activityReport.reason ? ` (${activityReport.reason})` : ""}. Manager reports: ${managerSentCount}/${managerReports.length} sent; ${managerGeneratedCount}/${managerReports.length} generated. ${managerDetails}`;

    await recordAuditLog(
      user,
      "Reminder Dispatch",
      "success",
      `Processed ${logs.length} reminders. ${reportMessage}`
    );

    return makeResponse(
      request,
      `/dashboard/dues?message=${encodeURIComponent(
        `Sent ${logs.length} reminder${logs.length === 1 ? "" : "s"} for matched contacts${skippedNote}. ${reportMessage}`
      )}`,
      logs.length
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Sending reminders failed.";
    try {
      await recordAuditLog(user, "Reminder Dispatch", "failed", message);
    } catch (auditError) {
      console.error("Failed to record audit log:", auditError);
    }
    if (request.headers.get("x-queue-fetch") === "1") {
      return NextResponse.json({ error: message }, { status: 400 });
    }
    return NextResponse.redirect(
      new URL(`/dashboard/dues?error=${encodeURIComponent(message)}`, request.url),
      { status: 303 }
    );
  }
}
