import nodemailer from "nodemailer";
import {
  filterSharedCompanyRecords,
  getCompanyWorkspaceContextForUser
} from "@/lib/company-workspace";
import { resolveDispatchSettings } from "@/lib/dispatch-settings";
import { readDatabase } from "@/lib/storage";
import type { AppDatabase, DispatchSettings, DueRecord, ReminderLog, User, ReminderRule } from "@/lib/types";
import { daysBetween, formatCurrency, formatDate, getBillAgeDays } from "@/lib/utils";
import { generateSalespersonSummaryPDF } from "@/lib/pdf-generator";
import { uploadPdfToGoogleDrive } from "@/services/googleDriveService";
import { sendSalespersonSummaryWhatsapp } from "@/services/interaktService";

type ReportUser = Pick<User, "id" | "companyName" | "name" | "email" | "role">;

function getDay(value: string) {
  return value ? value.slice(0, 10) : "";
}

function logDay(log: ReminderLog) {
  return getDay(log.sentAt || log.scheduledFor || log.createdAt);
}

function groupBy<T>(items: T[], getKey: (item: T) => string) {
  return items.reduce((summary, item) => {
    const key = getKey(item) || "Unassigned";
    const entries = summary.get(key) || [];
    entries.push(item);
    summary.set(key, entries);
    return summary;
  }, new Map<string, T[]>());
}

function getSettings(database: AppDatabase, user: ReportUser) {
  const workspace = getCompanyWorkspaceContextForUser(database, user);
  return resolveDispatchSettings(
    database.dispatchSettings.find((entry) => entry.ownerId === workspace.configOwnerId) ?? {
      ownerId: workspace.configOwnerId
    }
  );
}

function escapeHtml(value: string | number) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function sendReportEmail(
  settings: DispatchSettings,
  to: string[],
  subject: string,
  text: string,
  html?: string,
  attachments?: any[],
  cc?: string[]
) {
  if (to.length === 0) {
    return { skipped: true, recipientCount: 0 };
  }

  if (!settings.smtpHost || !(settings.senderEmail || settings.smtpFrom)) {
    throw new Error("SMTP settings are incomplete for report email.");
  }

  const transporter = nodemailer.createTransport({
    host: settings.smtpHost,
    port: settings.smtpPort,
    secure: settings.smtpSecure,
    connectionTimeout: 10000, // 10 seconds
    greetingTimeout: 10000,
    socketTimeout: 10000,
    auth: settings.smtpUser
      ? {
          user: settings.smtpUser,
          pass: settings.smtpPass
        }
      : undefined
  });

  await transporter.sendMail({
    from: settings.senderEmail || settings.smtpFrom,
    to,
    cc: cc && cc.length > 0 ? cc : undefined,
    subject,
    text,
    html,
    attachments
  });

  return { skipped: false, recipientCount: to.length };
}

function buildMetricCard(label: string, value: string | number, accent = "#0f766e") {
  return `
    <td class="metric-td" style="width:25%;padding:4px;vertical-align:top;">
      <div class="metric-card-inner" style="border:1px solid #e2e8f0;border-radius:8px;padding:12px 14px;background:#ffffff;box-sizing:border-box;">
        <div class="metric-label" style="font-size:11px;color:#64748b;font-weight:700;text-transform:uppercase;letter-spacing:.03em;">${escapeHtml(label)}</div>
        <div class="metric-value" style="font-size:20px;font-weight:800;margin-top:6px;color:${accent};">${escapeHtml(value)}</div>
      </div>
    </td>
  `;
}

function buildSectionTitle(title: string) {
  return `<h2 class="section-title" style="font-size:17px;line-height:1.3;margin:22px 0 10px;color:#0f172a;font-weight:800;">${escapeHtml(title)}</h2>`;
}

function getOverdueDays(due: DueRecord, reportDate: Date) {
  const age = getBillAgeDays(due.billDate || due.invoiceDate, reportDate);
  if (age === null) {
    return 0;
  }
  return Math.max(0, age - 60);
}

export function buildDailyActivityReportHtml(input: {
  day: string;
  dues: DueRecord[];
  todayLogs: ReminderLog[];
  dealerGroups: Map<string, DueRecord[]>;
  salespersonGroups: Map<string, DueRecord[]>;
  failedLogs: ReminderLog[];
  topOutstanding: Array<{ dealer: string; invoiceCount: number; amount: number }>;
  topOverdue: Array<{
    dealer: string;
    invoiceCount: number;
    amount: number;
    oldestDueDate: string;
    maxOverdueDays: number;
  }>;
  rules?: ReminderRule[];
}) {
  const {
    day,
    dues,
    todayLogs,
    dealerGroups,
    salespersonGroups,
    failedLogs,
    topOutstanding,
    topOverdue,
    rules
  } = input;
  const reportDate = new Date(day);
  const currency = dues[0]?.currency || "INR";

  const totalOutstanding = formatCurrency(
    dues.reduce((sum, entry) => sum + entry.amount, 0),
    currency
  );

  // Aging bucket definitions (decreasing order) — label shown on left card
  const agingBuckets = [
    { dealerLabel: "DEALERS MORE THAN 180 DAYS", min: 181, max: Infinity },
    { dealerLabel: "DEALERS BETWEEN 120 \u2013 180 DAYS", min: 121, max: 180 },
    { dealerLabel: "DEALERS BETWEEN 90 \u2013 120 DAYS", min: 91, max: 120 },
    { dealerLabel: "DEALERS IN 90 DAYS", min: 90, max: 90 },
    { dealerLabel: "DEALERS IN 75 DAYS", min: 75, max: 89 },
    { dealerLabel: "DEALERS IN 60 DAYS", min: 60, max: 74 },
    { dealerLabel: "DEALERS IN 45 DAYS", min: 45, max: 59 },
    { dealerLabel: "DEALERS IN 30 DAYS", min: 30, max: 44 },
    { dealerLabel: "DEALERS LESS THAN 30 DAYS", min: 0, max: 29 },
  ];

  // Active dealer sets derived strictly from the current updated due sheet
  const activeDealerCodes = new Set(
    dues.map((d) => (d.dealerCode || d.customerCode || "").trim().toLowerCase()).filter(Boolean)
  );
  const activeDealerNames = new Set(
    dues.map((d) => (d.companyName || "").trim().toLowerCase()).filter(Boolean)
  );

  // Returns unique dealer count, total outstanding, and reminders sent today for a bucket.
  // Dealer count + outstanding are computed from BILL AGE in due records (matches dashboard).
  // remindersSentToday still comes from todayLogs.
  const getBucketInfo = (minAge: number, maxAge: number) => {
    const today = new Date();

    // Group dues by dealer key, find each dealer's OLDEST invoice age
    const dealerMap = new Map<string, { dues: typeof dues; oldestAge: number }>();
    for (const due of dues) {
      const key = (due.companyName || due.dealerCode || due.customerCode || "Unknown").trim();
      const age = getBillAgeDays(due.billDate || due.invoiceDate, today) ?? 0;
      const existing = dealerMap.get(key);
      if (!existing) {
        dealerMap.set(key, { dues: [due], oldestAge: age });
      } else {
        existing.dues.push(due);
        if (age > existing.oldestAge) existing.oldestAge = age;
      }
    }

    // A dealer falls in this bucket if their OLDEST invoice age is within [minAge, maxAge]
    const matchedDealers = Array.from(dealerMap.values()).filter(
      (d) => d.oldestAge >= minAge && d.oldestAge <= maxAge
    );

    const dealerCount = matchedDealers.length;
    const amount = matchedDealers.reduce(
      (sum, d) => sum + d.dues.reduce((s, due) => s + (due.amount || 0), 0),
      0
    );

    // Reminders sent today: still from todayLogs using rule trigger day range
    const matchingRules = (rules || []).filter(r => r.triggerDay >= minAge && r.triggerDay <= maxAge);
    const ruleIds = matchingRules.map(r => r.id);
    const remindersSentToday = todayLogs.filter(
      (log) => log.status === "sent" && (ruleIds.includes(log.ruleId) || (log.reminderDay >= minAge && log.reminderDay <= maxAge))
    ).length;

    return { amount, dealerCount, remindersSentToday };
  };

  const bucketCardRows = agingBuckets.map((b) => {
    const info = getBucketInfo(b.min, b.max);
    return `
      <tr>
        <td class="metric-td" style="width:33.33%;padding:4px;vertical-align:top;">
          <div class="metric-card-inner" style="border:1px solid #e2e8f0;border-radius:8px;padding:12px 14px;background:#ffffff;box-sizing:border-box;">
            <div class="metric-label" style="font-size:11px;color:#64748b;font-weight:800;text-transform:uppercase;letter-spacing:.03em;line-height:1.35;word-break:break-word;">${escapeHtml(b.dealerLabel)}</div>
            <div class="metric-value" style="font-size:22px;font-weight:800;margin-top:6px;color:#0f172a;">${escapeHtml(info.dealerCount)}</div>
          </div>
        </td>
        <td class="metric-td" style="width:33.33%;padding:4px;vertical-align:top;">
          <div class="metric-card-inner" style="border:1px solid #e2e8f0;border-radius:8px;padding:12px 14px;background:#ffffff;box-sizing:border-box;">
            <div class="metric-label" style="font-size:11px;color:#64748b;font-weight:800;text-transform:uppercase;letter-spacing:.03em;line-height:1.35;">TOTAL OUTSTANDING</div>
            <div class="metric-value" style="font-size:22px;font-weight:800;margin-top:6px;color:#0f172a;">${escapeHtml(formatCurrency(info.amount, currency))}</div>
          </div>
        </td>
        <td class="metric-td" style="width:33.33%;padding:4px;vertical-align:top;">
          <div class="metric-card-inner" style="border:1px solid #e2e8f0;border-radius:8px;padding:12px 14px;background:#ffffff;box-sizing:border-box;">
            <div class="metric-label" style="font-size:11px;color:#64748b;font-weight:800;text-transform:uppercase;letter-spacing:.03em;line-height:1.35;">REMINDERS SENT TODAY</div>
            <div class="metric-value" style="font-size:22px;font-weight:800;margin-top:6px;color:#0f172a;">${escapeHtml(info.remindersSentToday)}</div>
          </div>
        </td>
      </tr>
    `;
  }).join("");

  const topOutstandingRows = topOutstanding.map((entry, index) => `
    <tr>
      <td class="table-cell" style="padding:10px 12px;border-bottom:1px solid #e2e8f0;color:#64748b;font-weight:700;font-size:13px;">${escapeHtml(index + 1)}</td>
      <td class="table-cell wrap-cell" style="padding:10px 12px;border-bottom:1px solid #e2e8f0;font-weight:700;color:#0f172a;font-size:13px;word-break:break-word;">${escapeHtml(entry.dealer)}</td>
      <td class="table-cell" style="padding:10px 12px;border-bottom:1px solid #e2e8f0;color:#334155;font-size:13px;">${escapeHtml(entry.invoiceCount)}</td>
      <td class="table-cell" style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;color:#0f172a;font-size:13px;white-space:nowrap;">${escapeHtml(formatCurrency(entry.amount, currency))}</td>
    </tr>
  `).join("");

  const topOverdueRows = topOverdue.map((entry, index) => `
    <tr>
      <td class="table-cell" style="padding:10px 12px;border-bottom:1px solid #e2e8f0;color:#64748b;font-weight:700;font-size:13px;">${escapeHtml(index + 1)}</td>
      <td class="table-cell wrap-cell" style="padding:10px 12px;border-bottom:1px solid #e2e8f0;font-weight:700;color:#0f172a;font-size:13px;word-break:break-word;">${escapeHtml(entry.dealer)}</td>
      <td class="table-cell" style="padding:10px 12px;border-bottom:1px solid #e2e8f0;color:#334155;font-size:13px;">${escapeHtml(entry.invoiceCount)}</td>
      <td class="table-cell" style="padding:10px 12px;border-bottom:1px solid #e2e8f0;color:#b91c1c;font-weight:700;font-size:13px;white-space:nowrap;">${escapeHtml(`${entry.maxOverdueDays} days`)}</td>
      <td class="table-cell" style="padding:10px 12px;border-bottom:1px solid #e2e8f0;color:#334155;font-size:13px;white-space:nowrap;">${escapeHtml(entry.oldestDueDate ? formatDate(entry.oldestDueDate) : "Not available")}</td>
      <td class="table-cell" style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;color:#0f172a;font-size:13px;white-space:nowrap;">${escapeHtml(formatCurrency(entry.amount, currency))}</td>
    </tr>
  `).join("");

  const todayForAging = new Date();
  const salespersonRows = Array.from(salespersonGroups.entries()).map(([salesperson, records]) => {
    const uniqueDealers = new Set(
      records.map((r) => (r.companyName || r.dealerCode || "Unknown").trim().toLowerCase()).filter(Boolean)
    );
    const dealerCount = uniqueDealers.size;

    const over120Amt = records.filter(r => {
      const age = getBillAgeDays(r.billDate || r.invoiceDate, todayForAging) || 0;
      return age > 120;
    }).reduce((sum, r) => sum + (r.amount || 0), 0);

    const age90to120Amt = records.filter(r => {
      const age = getBillAgeDays(r.billDate || r.invoiceDate, todayForAging) || 0;
      return age >= 91 && age <= 120;
    }).reduce((sum, r) => sum + (r.amount || 0), 0);

    const age60to90Amt = records.filter(r => {
      const age = getBillAgeDays(r.billDate || r.invoiceDate, todayForAging) || 0;
      return age >= 61 && age <= 90;
    }).reduce((sum, r) => sum + (r.amount || 0), 0);

    const age30to60Amt = records.filter(r => {
      const age = getBillAgeDays(r.billDate || r.invoiceDate, todayForAging) || 0;
      return age >= 31 && age <= 60;
    }).reduce((sum, r) => sum + (r.amount || 0), 0);

    const age0to30Amt = records.filter(r => {
      const age = getBillAgeDays(r.billDate || r.invoiceDate, todayForAging) || 0;
      return age >= 0 && age <= 30;
    }).reduce((sum, r) => sum + (r.amount || 0), 0);

    const totalAmt = records.reduce((sum, r) => sum + (r.amount || 0), 0);
    const rowCurrency = records[0]?.currency || currency;

    return `
      <tr>
        <td class="table-cell wrap-cell" style="padding:10px 12px;border-bottom:1px solid #e2e8f0;font-weight:700;color:#0f172a;font-size:13px;word-break:break-word;">${escapeHtml(salesperson)}</td>
        <td class="table-cell" style="padding:10px 12px;border-bottom:1px solid #e2e8f0;color:#334155;font-size:13px;text-align:center;font-weight:700;">${escapeHtml(dealerCount)}</td>
        <td class="table-cell" style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;color:${over120Amt > 0 ? "#b91c1c" : "#64748b"};font-size:13px;white-space:nowrap;">${escapeHtml(formatCurrency(over120Amt, rowCurrency))}</td>
        <td class="table-cell" style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;color:${age90to120Amt > 0 ? "#b45309" : "#64748b"};font-size:13px;white-space:nowrap;">${escapeHtml(formatCurrency(age90to120Amt, rowCurrency))}</td>
        <td class="table-cell" style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:right;color:#334155;font-size:13px;white-space:nowrap;">${escapeHtml(formatCurrency(age60to90Amt, rowCurrency))}</td>
        <td class="table-cell" style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:right;color:#2563eb;font-size:13px;white-space:nowrap;">${escapeHtml(formatCurrency(age30to60Amt, rowCurrency))}</td>
        <td class="table-cell" style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:right;color:#16a34a;font-size:13px;white-space:nowrap;">${escapeHtml(formatCurrency(age0to30Amt, rowCurrency))}</td>
        <td class="table-cell" style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:800;color:#0f172a;font-size:13px;white-space:nowrap;">${escapeHtml(formatCurrency(totalAmt, rowCurrency))}</td>
      </tr>
    `;
  }).join("");

  const table = (headers: string[], rows: string, emptyText = "No records found.", minWidth = "360px") => `
    <div class="table-scroll-wrapper" style="width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch;border:1px solid #e2e8f0;border-radius:8px;margin-bottom:22px;background:#ffffff;">
      <table class="data-table" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;width:100%;min-width:${minWidth};">
        <thead>
          <tr style="background:#f8fafc;">
            ${headers.map((header, index) => {
              const align = (header === "Salesperson" || header === "Dealer" || header === "Oldest Due") 
                ? "left" 
                : (header === "Dealers" || header === "Rank" || header === "Invoices" || header === "Max Overdue") 
                  ? "center" 
                  : "right";
              return `<th align="${align}" class="table-cell" style="padding:10px 12px;border-bottom:1px solid #e2e8f0;color:#475569;font-size:11px;text-transform:uppercase;letter-spacing:.03em;font-weight:800;white-space:nowrap;text-align:${align};">${escapeHtml(header)}</th>`;
            }).join("")}
          </tr>
        </thead>
        <tbody>
          ${rows || `<tr><td colspan="${headers.length}" class="table-cell" style="padding:14px;color:#64748b;font-size:13px;text-align:center;">${escapeHtml(emptyText)}</td></tr>`}
        </tbody>
      </table>
    </div>
  `;

  return `
    <!doctype html>
    <html lang="en" xmlns="http://www.w3.org/1999/xhtml">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <meta http-equiv="X-UA-Compatible" content="IE=edge">
        <meta name="x-apple-disable-message-reformatting">
        <meta name="format-detection" content="telephone=no,address=no,email=no,date=no,url=no">
        <title>Daily Activity Report - ${escapeHtml(day)}</title>
        <style>
          html, body {
            margin: 0 !important;
            padding: 0 !important;
            width: 100% !important;
            min-width: 100% !important;
            -webkit-text-size-adjust: 100%;
            -ms-text-size-adjust: 100%;
            background-color: #f1f5f9;
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
            color: #0f172a;
          }
          * {
            box-sizing: border-box;
          }
          table {
            border-collapse: collapse !important;
            mso-table-lspace: 0pt;
            mso-table-rspace: 0pt;
          }
          @media screen and (max-width: 640px) {
            .email-outer-wrap {
              padding: 10px 6px !important;
            }
            .email-container {
              width: 100% !important;
              max-width: 100% !important;
              border-radius: 6px !important;
            }
            .header-box {
              padding: 18px 16px !important;
            }
            .content-box {
              padding: 16px 12px !important;
            }
            .header-title {
              font-size: 22px !important;
              line-height: 1.2 !important;
            }
            .section-title {
              font-size: 16px !important;
              margin: 20px 0 8px !important;
            }
            .metric-td {
              display: block !important;
              width: 100% !important;
              max-width: 100% !important;
              padding: 0 0 8px 0 !important;
              box-sizing: border-box !important;
            }
            .metric-card-inner {
              padding: 10px 12px !important;
            }
            .metric-value {
              font-size: 18px !important;
            }
            .metric-label {
              font-size: 10px !important;
            }
            .table-scroll-wrapper {
              margin-bottom: 16px !important;
              border-radius: 6px !important;
            }
            .table-cell {
              padding: 8px 8px !important;
              font-size: 11px !important;
            }
          }
        </style>
      </head>
      <body style="margin:0;padding:0;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;-webkit-font-smoothing:antialiased;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;width:100%;background:#f1f5f9;">
          <tr>
            <td align="center" class="email-outer-wrap" style="padding:24px 12px;">
              <div class="email-container" style="max-width:760px;width:100%;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.05);text-align:left;">

                <!-- Header -->
                <div class="header-box" style="padding:22px 24px;background:#0f172a;color:#ffffff;">
                  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
                    <tr>
                      <td style="vertical-align:middle;">
                        <div style="font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#94a3b8;font-weight:700;">Daily Activity Report</div>
                        <h1 class="header-title" style="margin:4px 0 0;font-size:26px;font-weight:800;color:#ffffff;line-height:1.15;">${escapeHtml(day)}</h1>
                      </td>
                      <td style="text-align:right;vertical-align:middle;">
                        <svg width="34" height="28" viewBox="0 0 38 32" fill="none" xmlns="http://www.w3.org/2000/svg" style="opacity:0.4;">
                          <rect x="0" y="20" width="10" height="12" fill="white" rx="2"/>
                          <rect x="14" y="11" width="10" height="21" fill="white" rx="2"/>
                          <rect x="28" y="0" width="10" height="32" fill="white" rx="2"/>
                        </svg>
                      </td>
                    </tr>
                  </table>
                </div>

                <!-- Card grid -->
                <div class="content-box" style="padding:16px 20px 24px;">
                  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;width:100%;">
                    <!-- Row 1: Total Dealers | Total Outstanding | Reminders Sent Today -->
                    <tr>
                      <td class="metric-td" style="width:33.33%;padding:4px;vertical-align:top;">
                        <div class="metric-card-inner" style="border:1px solid #e2e8f0;border-radius:8px;padding:12px 14px;background:#ffffff;box-sizing:border-box;">
                          <div class="metric-label" style="font-size:11px;color:#64748b;font-weight:800;text-transform:uppercase;letter-spacing:.03em;line-height:1.35;">TOTAL DEALERS</div>
                          <div class="metric-value" style="font-size:22px;font-weight:800;margin-top:6px;color:#0f172a;">${escapeHtml(dealerGroups.size)}</div>
                        </div>
                      </td>
                      <td class="metric-td" style="width:33.33%;padding:4px;vertical-align:top;">
                        <div class="metric-card-inner" style="border:1px solid #e2e8f0;border-radius:8px;padding:12px 14px;background:#ffffff;box-sizing:border-box;">
                          <div class="metric-label" style="font-size:11px;color:#64748b;font-weight:800;text-transform:uppercase;letter-spacing:.03em;line-height:1.35;">TOTAL OUTSTANDING</div>
                          <div class="metric-value" style="font-size:22px;font-weight:800;margin-top:6px;color:#0f172a;">${escapeHtml(totalOutstanding)}</div>
                        </div>
                      </td>
                      <td class="metric-td" style="width:33.33%;padding:4px;vertical-align:top;">
                        <div class="metric-card-inner" style="border:1px solid #e2e8f0;border-radius:8px;padding:12px 14px;background:#ffffff;box-sizing:border-box;">
                          <div class="metric-label" style="font-size:11px;color:#64748b;font-weight:800;text-transform:uppercase;letter-spacing:.03em;line-height:1.35;">REMINDERS SENT TODAY</div>
                          <div class="metric-value" style="font-size:22px;font-weight:800;margin-top:6px;color:#0f172a;">${escapeHtml(todayLogs.filter((entry) => entry.status === "sent").length)}</div>
                        </div>
                      </td>
                    </tr>
                    <!-- Per-bucket rows -->
                    ${bucketCardRows}
                  </table>

                  <!-- Salesperson-wise Summary (MOVED TO TOP!) -->
                  <h2 class="section-title" style="font-size:17px;margin:24px 0 10px;color:#0f172a;font-weight:800;">Salesperson-wise Summary</h2>
                  ${table(["Salesperson", "Dealers", "> 120 Days", "90–120 Days", "60–90 Days", "30–60 Days", "0–30 Days", "Total Outstanding"], salespersonRows, "No records found.", "750px")}

                  <!-- Top Dealers by Outstanding (Top 20) -->
                  <h2 class="section-title" style="font-size:17px;margin:24px 0 10px;color:#0f172a;font-weight:800;">Top Dealers by Outstanding (Top 20)</h2>
                  ${table(["Rank", "Dealer", "Invoices", "Outstanding"], topOutstandingRows, "No records found.", "340px")}

                  <!-- Top Dealers by Overdue Days (Top 20) -->
                  <h2 class="section-title" style="font-size:17px;margin:24px 0 10px;color:#0f172a;font-weight:800;">Top Dealers by Overdue Days (Top 20)</h2>
                  ${table(["Rank", "Dealer", "Invoices", "Max Overdue", "Oldest Due", "Outstanding"], topOverdueRows, "No overdue dealers.", "480px")}
                </div>

              </div>
            </td>
          </tr>
        </table>
      </body>
    </html>
  `;
}

export async function buildDailyActivityReport(user: ReportUser, reportDate = new Date()) {
  const database = await readDatabase();
  const workspace = getCompanyWorkspaceContextForUser(database, user);
  const day = reportDate.toISOString().slice(0, 10);
  const dues = filterSharedCompanyRecords(database.dueRecords, workspace.sharedOwnerIds)
    .filter((due) => (due.amount || 0) > 0);

  // Active dealer identifiers present strictly in the updated due sheet
  const activeDealerCodes = new Set(
    dues.map((d) => (d.dealerCode || d.customerCode || "").trim().toLowerCase()).filter(Boolean)
  );
  const activeDealerNames = new Set(
    dues.map((d) => (d.companyName || "").trim().toLowerCase()).filter(Boolean)
  );

  const logs = filterSharedCompanyRecords(database.reminderLogs, workspace.sharedOwnerIds);
  // Strict scope: only include logs for dealers actively present in the updated due sheet
  const todayLogs = logs.filter((entry) => {
    if (logDay(entry) !== day) return false;
    const code = (entry.dealerCode || "").trim().toLowerCase();
    const name = (entry.dealerName || "").trim().toLowerCase();
    return (code && activeDealerCodes.has(code)) || (name && activeDealerNames.has(name));
  });

  const dealerGroups = groupBy(dues, (entry) => entry.companyName || entry.dealerCode);
  const salespersonGroups = groupBy(dues, (entry) => entry.salespersonName || entry.salespersonEmail);
  const failedLogs = todayLogs.filter((entry) => entry.status === "failed");
  const topOutstanding = Array.from(dealerGroups.entries())
    .map(([dealer, records]) => ({
      dealer,
      invoiceCount: records.length,
      amount: records.reduce((sum, entry) => sum + entry.amount, 0)
    }))
    .sort((left, right) => right.amount - left.amount)
    .slice(0, 20);
  const topOverdue = Array.from(dealerGroups.entries())
    .map(([dealer, records]) => {
      const overdueDays = records.map((entry) => getOverdueDays(entry, reportDate));
      const datedRecords = records
        .filter((entry) => entry.dueDate && !Number.isNaN(new Date(entry.dueDate).getTime()))
        .sort((left, right) => left.dueDate.localeCompare(right.dueDate));

      return {
        dealer,
        invoiceCount: records.length,
        amount: records.reduce((sum, entry) => sum + entry.amount, 0),
        oldestDueDate: datedRecords[0]?.dueDate || "",
        maxOverdueDays: Math.max(0, ...overdueDays)
      };
    })
    .filter((entry) => entry.maxOverdueDays > 0)
    .sort((left, right) => right.maxOverdueDays - left.maxOverdueDays || right.amount - left.amount)
    .slice(0, 20);
  const overdueDues = dues.filter((entry) => getOverdueDays(entry, reportDate) > 0);
  const sentLogs = todayLogs.filter((entry) => entry.status === "sent");

  const lines = [
    `Daily Activity Report - ${day}`,
    "",
    `Total Dealers Processed: ${dealerGroups.size}`,
    `Total Companies Processed: ${new Set(dues.map((entry) => entry.companyName).filter(Boolean)).size}`,
    `Total Due Records: ${dues.length}`,
    `Total Reminders Sent: ${sentLogs.length}`,
    `WhatsApp Success Count: ${todayLogs.filter((entry) => entry.channel === "whatsapp" && entry.status === "sent").length}`,
    `WhatsApp Failure Count: ${todayLogs.filter((entry) => entry.channel === "whatsapp" && entry.status === "failed").length}`,
    `Email Success Count: ${todayLogs.filter((entry) => entry.channel === "email" && entry.status === "sent").length}`,
    `Email Failure Count: ${todayLogs.filter((entry) => entry.channel === "email" && entry.status === "failed").length}`,
    `Total Outstanding Amount: ${formatCurrency(dues.reduce((sum, entry) => sum + entry.amount, 0), dues[0]?.currency || "INR")}`,
    `Overdue Invoices: ${overdueDues.length}`,
    `Overdue Outstanding Amount: ${formatCurrency(overdueDues.reduce((sum, entry) => sum + entry.amount, 0), dues[0]?.currency || "INR")}`,
    "",
    "Salesperson-wise Summary:",
    ...Array.from(salespersonGroups.entries()).map(([salesperson, records]) => {
      const uniqueDealers = new Set(
        records.map((r) => (r.companyName || r.dealerCode || "Unknown").trim().toLowerCase()).filter(Boolean)
      );
      const rowCurrency = records[0]?.currency || dues[0]?.currency || "INR";
      const over120Amt = records.filter(r => (getBillAgeDays(r.billDate || r.invoiceDate, reportDate) || 0) > 120).reduce((sum, r) => sum + (r.amount || 0), 0);
      const age90to120Amt = records.filter(r => { const a = getBillAgeDays(r.billDate || r.invoiceDate, reportDate) || 0; return a >= 91 && a <= 120; }).reduce((sum, r) => sum + (r.amount || 0), 0);
      const age60to90Amt = records.filter(r => { const a = getBillAgeDays(r.billDate || r.invoiceDate, reportDate) || 0; return a >= 61 && a <= 90; }).reduce((sum, r) => sum + (r.amount || 0), 0);
      const age30to60Amt = records.filter(r => { const a = getBillAgeDays(r.billDate || r.invoiceDate, reportDate) || 0; return a >= 31 && a <= 60; }).reduce((sum, r) => sum + (r.amount || 0), 0);
      const age0to30Amt = records.filter(r => { const a = getBillAgeDays(r.billDate || r.invoiceDate, reportDate) || 0; return a >= 0 && a <= 30; }).reduce((sum, r) => sum + (r.amount || 0), 0);
      const totalAmt = records.reduce((sum, r) => sum + (r.amount || 0), 0);

      return `${salesperson}: ${uniqueDealers.size} dealers | >120d: ${formatCurrency(over120Amt, rowCurrency)}, 90-120d: ${formatCurrency(age90to120Amt, rowCurrency)}, 60-90d: ${formatCurrency(age60to90Amt, rowCurrency)}, 30-60d: ${formatCurrency(age30to60Amt, rowCurrency)}, 0-30d: ${formatCurrency(age0to30Amt, rowCurrency)} | Total: ${formatCurrency(totalAmt, rowCurrency)}`;
    }),
    "",
    "Top Outstanding Dealers (Top 20):",
    ...topOutstanding.map((entry) => `${entry.dealer}: ${entry.invoiceCount} invoices, ${formatCurrency(entry.amount, dues[0]?.currency || "INR")}`),
    "",
    "Top Dealers by Overdue Days (Top 20):",
    ...(topOverdue.length === 0
      ? ["None"]
      : topOverdue.map((entry) => `${entry.dealer}: ${entry.maxOverdueDays} days overdue, ${entry.invoiceCount} invoices, oldest due ${entry.oldestDueDate ? formatDate(entry.oldestDueDate) : "Not available"}, ${formatCurrency(entry.amount, dues[0]?.currency || "INR")}`)),
  ];

  return {
    date: day,
    settings: getSettings(database, user),
    text: lines.join("\n"),
    html: buildDailyActivityReportHtml({
      day,
      dues,
      todayLogs,
      dealerGroups,
      salespersonGroups,
      failedLogs,
      topOutstanding,
      topOverdue,
      rules: database.reminderRules
    })
  };
}

export async function sendDailyActivityReport(user: ReportUser, reportDate = new Date()) {
  const report = await buildDailyActivityReport(user, reportDate);
  const recipients = report.settings.reportRecipients.filter(Boolean);
  try {
    const result = await sendReportEmail(
      report.settings,
      recipients,
      `Daily Activity Report - ${report.date}`,
      report.text,
      report.html
    );
    return {
      ...result,
      generated: true,
      sent: !result.skipped,
      ...(result.skipped ? { error: "No daily activity report recipients are configured." } : {}),
      report
    };
  } catch (error) {
    return {
      skipped: false,
      recipientCount: 0,
      generated: true,
      sent: false,
      error: error instanceof Error ? error.message : "Unknown daily activity report delivery error.",
      report
    };
  }
}

export function buildSalespersonSummaryText(
  name: string,
  dues: DueRecord[],
  sentLogs: ReminderLog[] = [],
  rules?: ReminderRule[]
) {
  const currency = dues[0]?.currency || "INR";
  const today = new Date();
  const totalOutstanding = dues.reduce((sum, d) => sum + (d.amount || 0), 0);
  const totalInvoices = dues.length;

  // Group by dealer
  const dealerMap = new Map<string, DueRecord[]>();
  for (const due of dues) {
    const key = (due.companyName || due.dealerCode || "Unknown Dealer").trim();
    if (!dealerMap.has(key)) dealerMap.set(key, []);
    dealerMap.get(key)!.push(due);
  }

  // 5 Aging stage definitions (based strictly on oldest invoice of the dealer)
  const bucketDefs = [
    { label: "120+ Days", min: 121, max: Infinity },
    { label: "90-120 Days", min: 91, max: 120 },
    { label: "60-90 Days", min: 61, max: 90 },
    { label: "30-60 Days", min: 31, max: 60 },
    { label: "0-30 Days", min: 0, max: 30 },
  ];

  function getStageIndex(age: number) {
    if (age > 120) return 0;
    if (age > 90)  return 1;
    if (age > 60)  return 2;
    if (age > 30)  return 3;
    return 4;
  }

  // Classify each dealer strictly by their oldest invoice (max bill age)
  const dealerGroups = Array.from(dealerMap.entries()).map(([dealerName, dealerInvoices]) => {
    const totalAmt = dealerInvoices.reduce((sum, d) => sum + (d.amount || 0), 0);
    const ages = dealerInvoices.map((d) => getBillAgeDays(d.billDate || d.invoiceDate, today) || 0);
    const oldestAge = Math.max(0, ...ages);
    return {
      name: dealerName,
      invoices: dealerInvoices,
      totalAmt,
      oldestAge,
      stageIndex: getStageIndex(oldestAge)
    };
  });

  const bucketLines = bucketDefs.map((b) => {
    const matchingInvoices = dues.filter((d) => {
      const age = getBillAgeDays(d.billDate || d.invoiceDate, today) || 0;
      return age >= b.min && age <= b.max;
    });
    const amount = matchingInvoices.reduce((sum, d) => sum + (d.amount || 0), 0);
    const dealerKeys = new Set(
      matchingInvoices.map((d) => (d.companyName || d.dealerCode || "Unknown Dealer").trim())
    );
    return ` * ${b.label}: ${dealerKeys.size} Dealers | Total Outstanding: ${formatCurrency(amount, currency)}`;
  }).join("\n");

  return [
    `MANAGER OUTSTANDING & AGING REPORT`,
    `Manager: ${name}`,
    `Date: ${formatDate(today.toISOString())}`,
    "",
    `Dear ${name},`,
    "",
    `Please find attached your daily Manager Outstanding & Aging Portfolio Report (PDF) for all dealers assigned to you.`,
    "",
    `--- ACTION REQUIRED ---`,
    `As an assigned manager, please review this summary and thoroughly check the attached PDF report. Kindly contact your dealers immediately—especially those in 120+ Days and 90–120 Days overdue stages—and follow up vigorously to ensure pending payments are cleared ASAP.`,
    "",
    "--- PORTFOLIO SUMMARY ---",
    `Total Assigned Dealers: ${dealerMap.size}`,
    `Total Pending Invoices: ${totalInvoices}`,
    `Total Outstanding Balance: ${formatCurrency(totalOutstanding, currency)}`,
    "",
    "--- AGING STAGE BREAKDOWN ---",
    bucketLines,
    "",
    "Please find all the details of each dealer in the PDF attached. This is an auto-generated email."
  ].join("\n");
}

export function buildSalespersonSummaryHtml(
  name: string,
  dues: DueRecord[],
  sentLogs: ReminderLog[] = [],
  rules?: ReminderRule[]
) {
  const currency = dues[0]?.currency || "INR";
  const today = new Date();
  const dayStr = today.toISOString().slice(0, 10);
  const totalOutstanding = dues.reduce((sum, d) => sum + (d.amount || 0), 0);
  const totalInvoices = dues.length;

  // Group by dealer
  const dealerMap = new Map<string, DueRecord[]>();
  for (const due of dues) {
    const key = (due.companyName || due.dealerCode || "Unknown Dealer").trim();
    if (!dealerMap.has(key)) dealerMap.set(key, []);
    dealerMap.get(key)!.push(due);
  }
  const uniqueDealersCount = dealerMap.size;

  // 5 Aging stage definitions (120+, 90-120, 60-90, 30-60, 0-30)
  const bucketDefs = [
    { label: "120+ DAYS", color: "#b91c1c", bg: "#fef2f2", border: "#fecaca", min: 121, max: Infinity },
    { label: "90-120 DAYS", color: "#b45309", bg: "#fffbeb", border: "#fde68a", min: 91, max: 120 },
    { label: "60-90 DAYS", color: "#334155", bg: "#f8fafc", border: "#e2e8f0", min: 61, max: 90 },
    { label: "30-60 DAYS", color: "#2563eb", bg: "#eff6ff", border: "#bfdbfe", min: 31, max: 60 },
    { label: "0-30 DAYS", color: "#15803d", bg: "#f0fdf4", border: "#bbf7d0", min: 0, max: 30 },
  ];

  // Each summary box calculates ONLY invoice amounts within that age bracket
  const bucketStats = bucketDefs.map((b) => {
    const matchingInvoices = dues.filter((d) => {
      const age = getBillAgeDays(d.billDate || d.invoiceDate, today) || 0;
      return age >= b.min && age <= b.max;
    });
    const amount = matchingInvoices.reduce((sum, d) => sum + (d.amount || 0), 0);
    const dealerKeys = new Set(
      matchingInvoices.map((d) => (d.companyName || d.dealerCode || "Unknown Dealer").trim())
    );
    const dealerCount = dealerKeys.size;
    return {
      ...b,
      dealerCount,
      amount
    };
  });

  return `
    <!doctype html>
    <html lang="en" xmlns="http://www.w3.org/1999/xhtml">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <meta http-equiv="X-UA-Compatible" content="IE=edge">
        <title>Manager Outstanding & Aging Report - ${escapeHtml(name)}</title>
        <style>
          html, body {
            margin: 0 !important;
            padding: 0 !important;
            width: 100% !important;
            background-color: #f1f5f9;
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
            color: #0f172a;
          }
          * { box-sizing: border-box; }
          table { border-collapse: collapse !important; }
          @media screen and (max-width: 640px) {
            .email-outer-wrap { padding: 12px 6px !important; }
            .email-container { width: 100% !important; }
            .metric-td { display: block !important; width: 100% !important; padding: 0 0 10px 0 !important; }
            .bucket-td { display: block !important; width: 100% !important; padding: 0 0 10px 0 !important; }
          }
        </style>
      </head>
      <body style="margin:0;padding:0;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;width:100%;background:#f1f5f9;">
          <tr>
            <td align="center" class="email-outer-wrap" style="padding:28px 12px;">
              <div class="email-container" style="max-width:680px;width:100%;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;box-shadow:0 2px 6px rgba(0,0,0,0.06);text-align:left;">

                <!-- Header -->
                <div style="padding:24px 26px;background:#0f172a;color:#ffffff;">
                  <div style="font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#94a3b8;font-weight:700;">MANAGER OUTSTANDING & AGING REPORT • ${escapeHtml(dayStr)}</div>
                  <h1 style="margin:6px 0 0;font-size:22px;font-weight:800;color:#ffffff;line-height:1.2;">${escapeHtml(name)}</h1>
                </div>

                <!-- Manager Greeting & Urgent Action Message -->
                <div style="padding:24px 26px 16px;">
                  <div style="font-size:15px;line-height:1.7;color:#1e293b;">
                    Dear <strong>${escapeHtml(name)}</strong>,
                    <br><br>
                    Please find attached your daily <strong>Manager Outstanding &amp; Aging Portfolio Report (PDF)</strong> for all dealers assigned to you.
                    <br><br>
                    <div style="background:#fffbeb;border-left:4px solid #f59e0b;padding:14px 16px;border-radius:6px;margin:12px 0 16px;">
                      <div style="font-size:12px;font-weight:800;color:#92400e;text-transform:uppercase;letter-spacing:.04em;margin-bottom:6px;">⚡ ACTION REQUIRED FOR MANAGER</div>
                      <div style="font-size:14px;color:#78350f;line-height:1.5;">
                        Please review the portfolio summary below and <strong>check the attached PDF report thoroughly</strong>. Kindly <strong>contact your assigned dealers immediately</strong>—especially those in the <strong>120+ Days</strong> and <strong>90–120 Days</strong> overdue stages—and follow up vigorously to make sure they clear their payments <strong>ASAP</strong>.
                      </div>
                    </div>
                    Full dealer-wise invoice listings, bill dates, due dates, and outstanding balances are detailed in the attached PDF.
                  </div>
                </div>

                <!-- 3 Top Executive KPI Cards -->
                <div style="padding:0 26px 14px;">
                  <div style="font-size:11px;font-weight:800;color:#64748b;text-transform:uppercase;letter-spacing:.05em;margin-bottom:8px;">Portfolio Overview</div>
                  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;width:100%;">
                    <tr>
                      <td class="metric-td" style="width:33.33%;padding:0 5px 0 0;vertical-align:top;">
                        <div style="border:1px solid #e2e8f0;border-radius:8px;padding:14px;background:#f8fafc;box-sizing:border-box;">
                          <div style="font-size:11px;color:#64748b;font-weight:800;text-transform:uppercase;letter-spacing:.03em;">TOTAL DEALERS</div>
                          <div style="font-size:24px;font-weight:800;margin-top:6px;color:#0f172a;">${escapeHtml(uniqueDealersCount)}</div>
                        </div>
                      </td>
                      <td class="metric-td" style="width:33.33%;padding:0 2.5px;vertical-align:top;">
                        <div style="border:1px solid #e2e8f0;border-radius:8px;padding:14px;background:#f8fafc;box-sizing:border-box;">
                          <div style="font-size:11px;color:#64748b;font-weight:800;text-transform:uppercase;letter-spacing:.03em;">TOTAL INVOICES</div>
                          <div style="font-size:24px;font-weight:800;margin-top:6px;color:#0f172a;">${escapeHtml(totalInvoices)}</div>
                        </div>
                      </td>
                      <td class="metric-td" style="width:33.33%;padding:0 0 0 5px;vertical-align:top;">
                        <div style="border:1px solid #e2e8f0;border-radius:8px;padding:14px;background:#f8fafc;box-sizing:border-box;">
                          <div style="font-size:11px;color:#64748b;font-weight:800;text-transform:uppercase;letter-spacing:.03em;">TOTAL OUTSTANDING</div>
                          <div style="font-size:24px;font-weight:800;margin-top:6px;color:#0f766e;">${escapeHtml(formatCurrency(totalOutstanding, currency))}</div>
                        </div>
                      </td>
                    </tr>
                  </table>
                </div>

                <!-- 5 Aging Stage Boxes -->
                <div style="padding:0 26px 20px;">
                  <div style="font-size:11px;font-weight:800;color:#64748b;text-transform:uppercase;letter-spacing:.05em;margin-bottom:8px;">Aging Breakdown by Stage</div>
                  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;width:100%;">
                    <tr>
                      ${bucketStats.map((b, idx) => `
                        <td class="bucket-td" style="width:20%;padding:${idx === 0 ? "0 3px 0 0" : idx === 4 ? "0 0 0 3px" : "0 2px"};vertical-align:top;">
                          <div style="border:1px solid ${b.border};border-radius:8px;padding:10px 8px;background:${b.bg};box-sizing:border-box;">
                            <div style="font-size:9.5px;color:#64748b;font-weight:800;text-transform:uppercase;letter-spacing:.02em;line-height:1.3;height:20px;">${escapeHtml(b.label)}</div>
                            <div style="font-size:13px;font-weight:800;margin-top:5px;color:${b.color};">${escapeHtml(b.dealerCount)} Dealers</div>
                            <div style="font-size:13px;font-weight:800;margin-top:4px;color:#0f172a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(formatCurrency(b.amount, currency))}</div>
                          </div>
                        </td>
                      `).join("")}
                    </tr>
                  </table>
                </div>

                <!-- PDF Attachment Notice & Footer -->
                <div style="padding:18px 26px;background:#f8fafc;border-top:1px solid #e2e8f0;">
                  <div style="font-size:13px;line-height:1.6;color:#334155;">
                    📎 <strong>PDF Report Attached:</strong> Please find all the details of each dealer in the PDF attached. This is an auto-generated email.
                  </div>
                  <div style="margin-top:12px;font-size:11px;color:#94a3b8;line-height:1.4;">
                    ARB Auto Payment Reminder System • Automated Daily Management Report
                  </div>
                </div>

              </div>
            </td>
          </tr>
        </table>
      </body>
    </html>
  `;
}

export type ManagerReportResult = {
  name: string;
  email: string;
  generated: boolean;
  sent: boolean;
  status: "sent" | "not_generated" | "failed";
  reason?: string;
};

export async function sendSalespersonSummaries(user: ReportUser, sentLogs: ReminderLog[]): Promise<ManagerReportResult[]> {
  const database = await readDatabase();
  const workspace = getCompanyWorkspaceContextForUser(database, user);
  const settings = getSettings(database, user);
  const dues = filterSharedCompanyRecords(database.dueRecords, workspace.sharedOwnerIds)
    .filter((due) => (due.amount || 0) > 0);

  // Find all salespersons defined in the workspace
  const configuredSalespersons = (database.salespersons || []).filter(
    (sp) => workspace.sharedOwnerIds.has(sp.ownerId) || sp.ownerId === workspace.configOwnerId
  );

  // Collect map of salesperson key -> { id, employeeId, name, email, phone, backOfficeEmail, records }
  // We key by salesperson ID / employeeId so that multiple managers sharing an email (e.g. ST011 & ST016)
  // each receive their own individual summary report and PDF.
  const salespersonMap = new Map<
    string,
    {
      id: string;
      employeeId?: string;
      name: string;
      email: string;
      phone?: string;
      backOfficeEmail?: string;
      areaManagerCode?: string;
      areaManagerName?: string;
      areaManagerEmail?: string;
      records: DueRecord[];
    }
  >();

  // 1. From database.salespersons
  for (const sp of configuredSalespersons) {
    const email = sp.email.trim();
    const spKey = sp.id || sp.employeeId || sp.name;
    const normalizedDealerCodes = (sp.dealerCodes || []).map((code) => code.trim().toLowerCase());

    const assignedDues = dues.filter((due) => {
      const dueDealerCode = (due.dealerCode || due.customerCode || "").trim().toLowerCase();
      const matchCode = dueDealerCode ? normalizedDealerCodes.includes(dueDealerCode) : false;
      const matchId = Boolean(due.salespersonId && due.salespersonId === sp.id);
      const matchName = Boolean(due.salespersonName && due.salespersonName.trim().toLowerCase() === sp.name.trim().toLowerCase());
      return matchCode || matchId || matchName;
    });

    salespersonMap.set(spKey, {
      id: sp.id,
      employeeId: sp.employeeId,
      name: sp.name,
      email,
      phone: sp.phoneNumber,
      backOfficeEmail: sp.backOfficeEmail?.trim(),
      areaManagerCode: sp.areaManagerCode?.trim(),
      areaManagerName: sp.areaManagerName?.trim(),
      areaManagerEmail: sp.areaManagerEmail?.trim(),
      records: assignedDues
    });
  }

  // 2. From dues with salespersonEmail that might not be in database.salespersons
  const unassignedDues = dues.filter((due) => {
    for (const spData of salespersonMap.values()) {
      if (spData.records.some((r) => r.id === due.id)) return false;
    }
    return Boolean(due.salespersonEmail);
  });

  const groupedByDueEmail = groupBy(
    unassignedDues,
    (entry) => (entry.salespersonName || entry.salespersonEmail).trim().toLowerCase()
  );

  for (const [key, records] of groupedByDueEmail.entries()) {
    const name = records[0]?.salespersonName || records[0]?.salespersonEmail || key;
    const email = records[0]?.salespersonEmail || "";
    if (email && !salespersonMap.has(key)) {
      salespersonMap.set(key, {
        id: key,
        name,
        email,
        records
      });
    }
  }

  const results: ManagerReportResult[] = [];

  for (const [spKey, spData] of salespersonMap.entries()) {
    let reportGenerated = false;
    try {
      const { name, email, phone, records } = spData;

      // If salesperson has no assigned dues, skip
      if (records.length === 0) {
        results.push({ name, email, generated: false, sent: false, status: "not_generated", reason: "No assigned outstanding invoices." });
        continue;
      }

      const salespersonLogs = sentLogs.filter((log) =>
        records.some((due) => due.id === log.dueId || due.dealerCode === log.dealerCode)
      );

      // Generate Salesperson summary PDF
      const pdfBuffer = await generateSalespersonSummaryPDF(
        name,
        records,
        salespersonLogs,
        database.reminderRules
      );
      reportGenerated = true;

      if (!email || !email.includes("@")) {
        results.push({ name, email, generated: true, sent: false, status: "failed", reason: "Manager email address is missing or invalid." });
        continue;
      }

      const filename = `reminder-summary-${name.toLowerCase().replace(/[^a-z0-9]/g, "-")}.pdf`;
      const attachments = [
        {
          filename,
          content: pdfBuffer
        }
      ];

      // Resolve back office email to CC on manager summary
      const backOfficeEmail = (() => {
        if (spData.backOfficeEmail?.trim()) {
          return spData.backOfficeEmail.trim();
        }
        const spRecord = configuredSalespersons.find(
          (sp) => (sp.id === spData.id || sp.employeeId === spData.employeeId) && sp.backOfficeEmail?.trim()
        );
        if (spRecord?.backOfficeEmail?.trim()) {
          return spRecord.backOfficeEmail.trim();
        }
        const assignedDealerCodes = new Set(
          records.map((d) => (d.dealerCode || d.customerCode || "").trim().toLowerCase())
        );
        const contacts = filterSharedCompanyRecords(database.masterContacts, workspace.sharedOwnerIds);
        const matchingContact = contacts.find((c) => {
          const contactDealer = (c.dealerCode || c.customerCode || "").trim().toLowerCase();
          const hasDealerMatch = contactDealer && assignedDealerCodes.has(contactDealer);
          const hasBo = Boolean(
            c.backOfficeEmail?.trim() ||
            (c.raw && (
              c.raw["back office mail id"] ||
              c.raw["back office mail ie"] ||
              c.raw["back office email"] ||
              c.raw["backoffice mail id"]
            ))
          );
          return hasDealerMatch && hasBo;
        });

        return (
          matchingContact?.backOfficeEmail?.trim() ||
          (matchingContact?.raw && (
            matchingContact.raw["back office mail id"] ||
            matchingContact.raw["back office mail ie"] ||
            matchingContact.raw["back office email"] ||
            matchingContact.raw["backoffice mail id"]
          )) ||
          ""
        ).trim();
      })();

      // Resolve Area Manager email(s) to CC on manager summary
      const areaManagerEmails = (() => {
        const set = new Set<string>();

        // 1. From the salesperson object
        if (spData.areaManagerEmail?.trim()) {
          set.add(spData.areaManagerEmail.trim().toLowerCase());
        }
        const spRecord = configuredSalespersons.find(
          (sp) => sp.id === spData.id || (sp.employeeId && sp.employeeId === spData.employeeId)
        );
        if (spRecord?.areaManagerEmail?.trim()) {
          set.add(spRecord.areaManagerEmail.trim().toLowerCase());
        }

        // 2. From all contacts matching the assigned dealers of this salesperson/manager
        const assignedDealerCodes = new Set(
          records.map((d) => (d.dealerCode || d.customerCode || "").trim().toLowerCase()).filter(Boolean)
        );
        const contacts = filterSharedCompanyRecords(database.masterContacts, workspace.sharedOwnerIds);

        for (const c of contacts) {
          const contactDealer = (c.dealerCode || c.customerCode || "").trim().toLowerCase();
          const matchesDealer = contactDealer && assignedDealerCodes.has(contactDealer);
          const matchesSpId = Boolean(c.salespersonId && (c.salespersonId === spData.id || c.salespersonId === spData.employeeId));
          const matchesSpName = Boolean(c.salespersonName && c.salespersonName.trim().toLowerCase() === spData.name.trim().toLowerCase());

          if (matchesDealer || matchesSpId || matchesSpName) {
            const rawAmEmail = c.raw && typeof c.raw === "object"
              ? (c.raw["area manager mail id"] ||
                 c.raw["area manager email id"] ||
                 c.raw["area manager email"] ||
                 c.raw["area manager mail"] ||
                 c.raw["area manager mailid"] ||
                 c.raw["areamanager mail id"] ||
                 c.raw["areamanager email id"] ||
                 c.raw["areamanager email"] ||
                 c.raw["areamanager mail"] ||
                 c.raw["area mgr mail id"] ||
                 c.raw["area mgr email"] ||
                 "")
              : "";
            const amEmail = (c.areaManagerEmail?.trim() || rawAmEmail.trim()).toLowerCase();
            if (amEmail && amEmail.includes("@") && amEmail !== email.toLowerCase()) {
              set.add(amEmail);
            }
          }
        }

        return Array.from(set);
      })();

      // Combine back office email and area manager emails into CC list
      const ccSet = new Set<string>();
      if (backOfficeEmail) {
        backOfficeEmail
          .split(/[,;]/)
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean)
          .forEach((e) => {
            if (e !== email.toLowerCase()) ccSet.add(e);
          });
      }
      for (const amEmail of areaManagerEmails) {
        amEmail
          .split(/[,;]/)
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean)
          .forEach((e) => {
            if (e !== email.toLowerCase()) ccSet.add(e);
          });
      }

      // CC executives assigned to the same manager's dealers in the uploaded master sheet.
      const assignedDealerCodesForExecutive = new Set(
        records.map((d) => (d.dealerCode || d.customerCode || "").trim().toLowerCase()).filter(Boolean)
      );
      for (const contact of filterSharedCompanyRecords(database.masterContacts, workspace.sharedOwnerIds)) {
        const dealerCode = (contact.dealerCode || contact.customerCode || "").trim().toLowerCase();
        const managerMatches =
          (dealerCode && assignedDealerCodesForExecutive.has(dealerCode)) ||
          Boolean(contact.salespersonId && [spData.id, spData.employeeId].includes(contact.salespersonId)) ||
          Boolean(contact.salespersonName && contact.salespersonName.trim().toLowerCase() === spData.name.trim().toLowerCase());
        const executiveEmail = (contact.executiveEmail || "").trim();
        if (managerMatches && executiveEmail) {
          executiveEmail.split(/[,;]/).map((address) => address.trim().toLowerCase())
            .filter((address) => address.includes("@") && address !== email.toLowerCase())
            .forEach((address) => ccSet.add(address));
        }
      }

      const ccList = ccSet.size > 0 ? Array.from(ccSet) : undefined;

      const result = await sendReportEmail(
        settings,
        [email],
        `Manager Outstanding & Aging Report - ${name}`,
        buildSalespersonSummaryText(name, records, salespersonLogs, database.reminderRules),
        buildSalespersonSummaryHtml(name, records, salespersonLogs, database.reminderRules),
        attachments,
        ccList
      );
      results.push({
        name,
        email,
        generated: true,
        sent: !result.skipped,
        status: result.skipped ? "failed" : "sent",
        ...(result.skipped ? { reason: "Report email was skipped because no recipient was available." } : {})
      });

      // Check if salesperson has phone number to send WhatsApp notification
      if (phone && phone.trim()) {
        try {
          const driveFileName = `reminder-summary-${name.toLowerCase().replace(/[^a-z0-9]/g, "-")}-${new Date().toISOString().slice(0, 10)}.pdf`;
          const pdfUrl = await uploadPdfToGoogleDrive(pdfBuffer, driveFileName);
          const totalOutstanding = formatCurrency(
            records.reduce((sum, d) => sum + (d.amount || 0), 0),
            records[0]?.currency || "INR"
          );

          await sendSalespersonSummaryWhatsapp(
            phone,
            name,
            totalOutstanding,
            pdfUrl
          );
        } catch (wsErr) {
          console.error(`Failed to send salesperson WhatsApp summary to ${phone}:`, wsErr);
        }
      }
    } catch (err) {
      console.error(`Failed to send salesperson summary to ${spData.email} (${spData.name}):`, err);
      results.push({
        name: spData.name,
        email: spData.email,
        generated: reportGenerated,
        sent: false,
        status: "failed",
        reason: err instanceof Error ? err.message : "Unknown report generation or delivery error."
      });
    }
  }

  return results;
}
