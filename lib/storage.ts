import { readFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { cookies } from "next/headers";
import { getMongoDatabase } from "@/lib/mongodb";
import { buildEmailBody, buildWhatsappBody, buildSubject, createDefaultRuleSet } from "@/lib/defaults";
import { extractDealerCodeAndName, splitDealerCodeAndName } from "@/lib/dealer-utils";
import { normalizeCompanyName, normalizeCompanyNameStrict } from "@/lib/utils";
import { ACTIVE_COMPANY_COOKIE, normalizeCompanyCode, type CompanyCode, SUPPORTED_COMPANIES } from "@/lib/company-workspace";
import type { AppDatabase, DashboardStats, User } from "@/lib/types";
import { getCompanyWorkspaceContextForUser } from "@/lib/company-workspace";
import type { UpdateFilter } from "mongodb";

const dbPath = path.join(process.cwd(), "data", "app-db.json");
const collectionName = process.env.MONGODB_COLLECTION || "app_state";
const documentId = "primary";

const defaultDatabase: AppDatabase = {
  users: [],
  sessions: [],
  authEvents: [],
  masterContacts: [],
  dueRecords: [],
  reminderRules: [],
  templates: [],
  dispatchSettings: [],
  cashDiscountPolicies: [],
  reminderLogs: [],
  operationPasswords: [],
  salespersons: [],
  auditLogs: []
};

type StoredDatabaseDocument = AppDatabase & {
  _id: string;
  migratedFromFileAt?: string;
  updatedAt: string;
};

function toStringValue(value: unknown) {
  return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
}

function toNumberValue(value: unknown, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function toBooleanValue(value: unknown, fallback = false) {
  return typeof value === "boolean" ? value : value === "true" ? true : value === "false" ? false : fallback;
}

function normalizeRole(value: unknown, index = 1) {
  return (value === "super_admin" || value === "admin" || value === "user"
    ? value
    : index === 0
      ? "super_admin"
      : "user") as "super_admin" | "admin" | "user";
}

function ensureAllRulesExist(db: AppDatabase): AppDatabase {
  const ownerIds = Array.from(new Set(db.reminderRules.map(r => r.ownerId).filter(Boolean)));
  if (ownerIds.length === 0 && db.users.length > 0) {
    db.users.forEach(u => ownerIds.push(u.id));
  }
  const uniqueOwnerIds = Array.from(new Set(ownerIds));

  const rulesToAdd: any[] = [];
  const templatesToAdd: any[] = [];

  const requiredTriggerDays = [100, 110, 120];

  for (const ownerId of uniqueOwnerIds) {
    for (const triggerDay of requiredTriggerDays) {
      const hasRule = db.reminderRules.some(r => r.ownerId === ownerId && r.triggerDay === triggerDay);
      if (!hasRule) {
        const ruleId = randomUUID();
        const templateId = randomUUID();

        rulesToAdd.push({
          id: ruleId,
          ownerId,
          name: `${triggerDay} Day Reminder`,
          triggerDay,
          enabled: true,
          autoSend: false,
          channels: {
            email: true,
            whatsapp: true,
            sms: false
          },
          templateId,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        });

        templatesToAdd.push({
          id: templateId,
          ownerId,
          ruleId,
          name: `${triggerDay} Day Reminder`,
          emailSubject: buildSubject(triggerDay),
          emailBody: buildEmailBody(triggerDay),
          whatsappBody: buildWhatsappBody(triggerDay),
          smsBody: buildWhatsappBody(triggerDay),
          updatedAt: new Date().toISOString()
        });
      }
    }
  }

  if (rulesToAdd.length > 0) {
    db.reminderRules.push(...rulesToAdd);
    db.templates.push(...templatesToAdd);
  }

  return db;
}

function normalizeDatabase(input: Partial<AppDatabase> | null | undefined): AppDatabase {
  const source = input || {};

  const db = {
    users: Array.isArray(source.users)
      ? source.users.map((user, index) => ({
          id: toStringValue(user?.id),
          name: toStringValue(user?.name),
          email: toStringValue(user?.email).toLowerCase(),
          companyName: toStringValue(user?.companyName),
          passwordHash: toStringValue(user?.passwordHash),
          role: normalizeRole(user?.role, index),
          canSendManualReminders: toBooleanValue((user as Record<string, unknown>)?.canSendManualReminders, true),
          createdAt: toStringValue(user?.createdAt),
          updatedAt: toStringValue((user as Record<string, unknown>)?.updatedAt || user?.createdAt)
        }))
      : [],
    sessions: Array.isArray(source.sessions)
      ? source.sessions.map((session) => ({
          token: toStringValue(session?.token),
          userId: toStringValue(session?.userId),
          ipAddress: toStringValue(session?.ipAddress),
          userAgent: toStringValue(session?.userAgent),
          lastSeenAt: toStringValue(session?.lastSeenAt || session?.createdAt),
          createdAt: toStringValue(session?.createdAt),
          expiresAt: toStringValue(session?.expiresAt)
        }))
      : [],
    authEvents: Array.isArray(source.authEvents)
      ? source.authEvents.map((event) => ({
          id: toStringValue(event?.id),
          userId: toStringValue(event?.userId),
          userEmail: toStringValue(event?.userEmail),
          userName: toStringValue(event?.userName),
          companyName: toStringValue(event?.companyName),
          userRole: normalizeRole(event?.userRole),
          type: (event?.type === "logout" ? "logout" : "login") as "login" | "logout",
          sessionTokenSuffix: toStringValue(event?.sessionTokenSuffix),
          ipAddress: toStringValue(event?.ipAddress),
          userAgent: toStringValue(event?.userAgent),
          createdAt: toStringValue(event?.createdAt)
        }))
      : [],
    masterContacts: Array.isArray(source.masterContacts)
      ? source.masterContacts.map((contact) => {
          const rawDealerCode = toStringValue(contact?.dealerCode || contact?.customerCode);
          const rawCompanyName = toStringValue(contact?.companyName);
          const { dealerCode, companyName } = extractDealerCodeAndName(rawDealerCode, rawCompanyName);
          const finalDealerCode = dealerCode || rawDealerCode;
          const finalCompanyName = companyName || rawCompanyName;
          return {
            id: toStringValue(contact?.id),
            ownerId: toStringValue(contact?.ownerId),
            dealerCode: finalDealerCode,
            customerCode: finalDealerCode,
            companyName: finalCompanyName,
            primaryContact: toStringValue(contact?.primaryContact),
            email: toStringValue(contact?.email),
            whatsapp: toStringValue(contact?.whatsapp),
            sms: toStringValue(contact?.sms),
            alternateContact: toStringValue(contact?.alternateContact),
            notes: toStringValue(contact?.notes),
            salespersonId: toStringValue((contact as Record<string, unknown>)?.salespersonId),
            salespersonName: toStringValue((contact as Record<string, unknown>)?.salespersonName),
            salespersonEmail: toStringValue((contact as Record<string, unknown>)?.salespersonEmail),
            executiveName: toStringValue((contact as Record<string, unknown>)?.executiveName),
            executiveEmail: toStringValue((contact as Record<string, unknown>)?.executiveEmail),
            backOfficeEmail:
              toStringValue((contact as Record<string, unknown>)?.backOfficeEmail) ||
              (contact?.raw && typeof contact.raw === "object"
                ? toStringValue(
                    (contact.raw as Record<string, unknown>)["back office mail id"] ||
                    (contact.raw as Record<string, unknown>)["back office mail ie"] ||
                    (contact.raw as Record<string, unknown>)["back office email"] ||
                    (contact.raw as Record<string, unknown>)["backoffice mail id"] ||
                    (contact.raw as Record<string, unknown>)["backoffice email"]
                  )
                : ""),
            areaManagerCode:
              toStringValue((contact as Record<string, unknown>)?.areaManagerCode) ||
              (contact?.raw && typeof contact.raw === "object"
                ? toStringValue(
                    (contact.raw as Record<string, unknown>)["area manager code"] ||
                    (contact.raw as Record<string, unknown>)["area manager id"] ||
                    (contact.raw as Record<string, unknown>)["areamanager code"] ||
                    (contact.raw as Record<string, unknown>)["area mgr code"]
                  )
                : ""),
            areaManagerName:
              toStringValue((contact as Record<string, unknown>)?.areaManagerName) ||
              (contact?.raw && typeof contact.raw === "object"
                ? toStringValue(
                    (contact.raw as Record<string, unknown>)["area manager"] ||
                    (contact.raw as Record<string, unknown>)["area manager name"] ||
                    (contact.raw as Record<string, unknown>)["areamanager"] ||
                    (contact.raw as Record<string, unknown>)["areamanager name"] ||
                    (contact.raw as Record<string, unknown>)["area mgr name"]
                  )
                : ""),
            areaManagerEmail:
              toStringValue((contact as Record<string, unknown>)?.areaManagerEmail) ||
              (contact?.raw && typeof contact.raw === "object"
                ? toStringValue(
                    (contact.raw as Record<string, unknown>)["area manager mail id"] ||
                    (contact.raw as Record<string, unknown>)["area manager mail"] ||
                    (contact.raw as Record<string, unknown>)["area manager email"] ||
                    (contact.raw as Record<string, unknown>)["area manager email id"] ||
                    (contact.raw as Record<string, unknown>)["area manager mailid"] ||
                    (contact.raw as Record<string, unknown>)["areamanager mail id"] ||
                    (contact.raw as Record<string, unknown>)["areamanager email"] ||
                    (contact.raw as Record<string, unknown>)["area mgr mail id"]
                  )
                : ""),
            importedAt: toStringValue(contact?.importedAt),
            raw:
              contact?.raw && typeof contact.raw === "object"
                ? Object.fromEntries(
                    Object.entries(contact.raw as Record<string, unknown>).map(([key, value]) => [
                      key,
                      toStringValue(value)
                    ])
                  )
                : {}
          };
        })
      : [],
    dueRecords: Array.isArray(source.dueRecords)
      ? source.dueRecords.map((record) => {
          const rawDealerCode = toStringValue(record?.dealerCode || record?.customerCode);
          const rawCompanyName = toStringValue(record?.companyName);
          const { dealerCode, companyName } = extractDealerCodeAndName(rawDealerCode, rawCompanyName);
          const finalDealerCode = dealerCode || rawDealerCode;
          const finalCompanyName = companyName || rawCompanyName;
          const billDate = toStringValue(record?.billDate || record?.invoiceDate);
          return {
            id: toStringValue(record?.id),
            ownerId: toStringValue(record?.ownerId),
            dealerCode: finalDealerCode,
            customerCode: finalDealerCode,
            companyName: finalCompanyName,
            billDate,
            invoiceNumber: toStringValue(record?.invoiceNumber),
            invoiceDate: billDate,
            dueDate: toStringValue(record?.dueDate),
            openingAmount: toNumberValue((record as Record<string, unknown>)?.openingAmount),
            amount: toNumberValue(record?.amount),
            quantity: toNumberValue((record as Record<string, unknown>)?.quantity, 0),
            currency: toStringValue(record?.currency) || "INR",
            overdueDays: toNumberValue((record as Record<string, unknown>)?.overdueDays, 0),
            reference: toStringValue(record?.reference),
            notes: toStringValue(record?.notes),
            matchedContactId: toStringValue(record?.matchedContactId),
            matchedContactName: toStringValue(record?.matchedContactName),
            matchedEmail: toStringValue(record?.matchedEmail),
            matchedWhatsapp: toStringValue(record?.matchedWhatsapp),
            matchedSms: toStringValue(record?.matchedSms),
            contactMatchStatus: (record?.contactMatchStatus === "matched" ? "matched" : "missing") as "matched" | "missing",
            totalDueAmount: toNumberValue((record as Record<string, unknown>)?.totalDueAmount ?? record?.amount),
            salespersonId: toStringValue((record as Record<string, unknown>)?.salespersonId),
            salespersonName: toStringValue((record as Record<string, unknown>)?.salespersonName),
            salespersonEmail: toStringValue((record as Record<string, unknown>)?.salespersonEmail),
            lastReminderDate: toStringValue((record as Record<string, unknown>)?.lastReminderDate),
            reminderCount: toNumberValue((record as Record<string, unknown>)?.reminderCount),
            lastDispatchStatus: toStringValue((record as Record<string, unknown>)?.lastDispatchStatus),
            createdBy: toStringValue((record as Record<string, unknown>)?.createdBy),
            updatedBy: toStringValue((record as Record<string, unknown>)?.updatedBy),
            importedAt: toStringValue(record?.importedAt),
            raw:
              record?.raw && typeof record.raw === "object"
                ? Object.fromEntries(
                    Object.entries(record.raw as Record<string, unknown>).map(([key, value]) => [
                      key,
                      toStringValue(value)
                    ])
                  )
                : {}
          };
        })
      : [],
    reminderRules: Array.isArray(source.reminderRules)
      ? source.reminderRules.map((rule) => {
          const legacyRule = rule as Record<string, unknown>;
          return ({
          id: toStringValue(rule?.id),
          ownerId: toStringValue(rule?.ownerId),
          name: toStringValue(rule?.name),
          triggerDay: toNumberValue(rule?.triggerDay ?? legacyRule.daysBeforeDue),
          enabled: toBooleanValue(rule?.enabled, true),
          autoSend: toBooleanValue(rule?.autoSend, false),
          channels: {
            email: toBooleanValue(rule?.channels?.email, true),
            whatsapp: toBooleanValue(rule?.channels?.whatsapp, true),
            sms: toBooleanValue(rule?.channels?.sms, false)
          },
          templateId: toStringValue(rule?.templateId),
          createdAt: toStringValue(rule?.createdAt),
          updatedAt: toStringValue(rule?.updatedAt),
          pdfBox1Visible: rule?.pdfBox1Visible !== undefined ? toBooleanValue(rule.pdfBox1Visible, true) : undefined,
          pdfBox2Visible: rule?.pdfBox2Visible !== undefined ? toBooleanValue(rule.pdfBox2Visible, true) : undefined,
          pdfBox3Visible: rule?.pdfBox3Visible !== undefined ? toBooleanValue(rule.pdfBox3Visible, true) : undefined,
          pdfBox1Label: toStringValue(rule?.pdfBox1Label) || undefined,
          pdfBox2Label: toStringValue(rule?.pdfBox2Label) || undefined,
          pdfBox3Label: toStringValue(rule?.pdfBox3Label) || undefined
          });
        })
      : [],
    templates: Array.isArray(source.templates)
      ? source.templates.map((template) => ({
          id: toStringValue(template?.id),
          ownerId: toStringValue(template?.ownerId),
          ruleId: toStringValue(template?.ruleId),
          name: toStringValue(template?.name),
          emailSubject: toStringValue(template?.emailSubject),
          emailBody: toStringValue(template?.emailBody),
          whatsappBody: toStringValue(template?.whatsappBody),
          smsBody: toStringValue(template?.smsBody),
          updatedAt: toStringValue(template?.updatedAt),
          userEdited: toBooleanValue((template as Record<string, unknown>)?.userEdited, false) || undefined,
          pdfBox1Visible: template?.pdfBox1Visible !== undefined ? toBooleanValue(template.pdfBox1Visible, true) : undefined,
          pdfBox2Visible: template?.pdfBox2Visible !== undefined ? toBooleanValue(template.pdfBox2Visible, true) : undefined,
          pdfBox3Visible: template?.pdfBox3Visible !== undefined ? toBooleanValue(template.pdfBox3Visible, true) : undefined,
          pdfBox1Label: toStringValue(template?.pdfBox1Label) || undefined,
          pdfBox2Label: toStringValue(template?.pdfBox2Label) || undefined,
          pdfBox3Label: toStringValue(template?.pdfBox3Label) || undefined
        }))
      : [],
    dispatchSettings: Array.isArray(source.dispatchSettings)
      ? source.dispatchSettings.map((settings) => ({
          ownerId: toStringValue(settings?.ownerId),
          smtpHost: toStringValue(settings?.smtpHost),
          smtpPort: toNumberValue(settings?.smtpPort, 587),
          smtpSecure: toBooleanValue(settings?.smtpSecure, false),
          smtpUser: toStringValue(settings?.smtpUser),
          smtpPass: toStringValue(settings?.smtpPass),
          senderEmail: toStringValue(settings?.senderEmail || settings?.smtpFrom),
          senderMobileNumber: toStringValue(settings?.senderMobileNumber),
          smtpFrom: toStringValue(settings?.smtpFrom || settings?.senderEmail),
          smsProviderName: toStringValue(settings?.smsProviderName) || "Twilio",
          smsApiKey: toStringValue(settings?.smsApiKey),
          smsApiSecret: toStringValue(settings?.smsApiSecret),
          smsAccountSid: toStringValue(settings?.smsAccountSid),
          smsAuthToken: toStringValue(settings?.smsAuthToken),
          smsFromNumber: toStringValue(settings?.smsFromNumber),
          smsSenderId: toStringValue(settings?.smsSenderId),
          whatsappProviderName: toStringValue(settings?.whatsappProviderName) || "Interakt",
          whatsappApiKey: toStringValue(settings?.whatsappApiKey),
          whatsappApiSecret: toStringValue(settings?.whatsappApiSecret),
          whatsappAccountSid: toStringValue(settings?.whatsappAccountSid),
          whatsappAuthToken: toStringValue(settings?.whatsappAuthToken),
          whatsappFromNumber: toStringValue(settings?.whatsappFromNumber),
          whatsappWebhookUrl: toStringValue(settings?.whatsappWebhookUrl),
          futureIntegrationNotes: toStringValue(settings?.futureIntegrationNotes),
          reportRecipients: Array.isArray((settings as Record<string, unknown>)?.reportRecipients)
            ? ((settings as Record<string, unknown>)?.reportRecipients as unknown[]).map(toStringValue).filter(Boolean)
            : [],
          reportFrequency: (
            (settings as Record<string, unknown>)?.reportFrequency === "weekly" ||
            (settings as Record<string, unknown>)?.reportFrequency === "monthly" ||
            (settings as Record<string, unknown>)?.reportFrequency === "manual"
              ? ((settings as Record<string, unknown>)?.reportFrequency as "weekly" | "monthly" | "manual")
              : "daily"
          ) as "weekly" | "monthly" | "manual" | "daily",
          reportTime: toStringValue((settings as Record<string, unknown>)?.reportTime) || "18:00",
          emailEnabled: toBooleanValue(settings?.emailEnabled, true),
          whatsappEnabled: toBooleanValue(settings?.whatsappEnabled, true),
          smsEnabled: toBooleanValue(settings?.smsEnabled, false),
          updatedAt: toStringValue(settings?.updatedAt),
          thresholdAmount: settings?.thresholdAmount !== undefined ? toNumberValue(settings.thresholdAmount, 10000) : 10000
        }))
      : [],
    cashDiscountPolicies: Array.isArray(source.cashDiscountPolicies)
      ? source.cashDiscountPolicies.map((policy) => ({
          id: toStringValue(policy?.id),
          ownerId: toStringValue(policy?.ownerId),
          name: toStringValue(policy?.name),
          paymentWindowDays: toNumberValue(policy?.paymentWindowDays),
          discountPercent: toNumberValue(policy?.discountPercent),
          enabled: toBooleanValue(policy?.enabled, true),
          description: toStringValue(policy?.description),
          cdMessageTemplate: toStringValue(policy?.cdMessageTemplate) || "Please note that a payment of {{cdAmount}} is due within the next {{daysBeforeDue}} days to avail the {{cdDiscountPercent}}% CD benefit on the basic value of invoice.\n\nTo avail the {{cdDiscountPercent}}% CD, please ensure that the payment is made before the invoice completes {{paymentWindowDays}} days.",
          cdMessageWithOlderTemplate: toStringValue(policy?.cdMessageWithOlderTemplate) || "Please note that a payment of {{cdAmount}} is due within the next {{daysBeforeDue}} days to avail the {{cdDiscountPercent}}% CD benefit on the basic value of invoice.\n\nTo avail the {{cdDiscountPercent}}% CD on {{cdAmount}}, please clear {{eligibleAmount}} before the invoice completes {{paymentWindowDays}} days to ensure that the payment is eligible for cash discount.",
          cdShortMessageTemplate: toStringValue(policy?.cdShortMessageTemplate) || "Payment of {{cdAmount}} is due in {{daysBeforeDue}} days to avail {{cdDiscountPercent}}% CD on basic value of invoice. Ensure payment before {{paymentWindowDays}} days.",
          cdShortMessageWithOlderTemplate: toStringValue(policy?.cdShortMessageWithOlderTemplate) || "Payment of {{cdAmount}} is due in {{daysBeforeDue}} days to avail {{cdDiscountPercent}}% CD on basic value of invoice. To avail CD on {{cdAmount}}, please clear {{eligibleAmount}} before invoice completes {{paymentWindowDays}} days.",
          createdAt: toStringValue(policy?.createdAt),
          updatedAt: toStringValue(policy?.updatedAt)
        }))
      : [],
    reminderLogs: Array.isArray(source.reminderLogs)
      ? source.reminderLogs.map((log) => {
          const rawStatus = (log as Record<string, unknown>)?.status;
          const rawDealerCode = toStringValue(log?.dealerCode);
          const rawDealerName = toStringValue(log?.dealerName);
          const { dealerCode, companyName } = extractDealerCodeAndName(rawDealerCode, rawDealerName);

          return {
            id: toStringValue(log?.id),
            ownerId: toStringValue(log?.ownerId),
            dueId: toStringValue(log?.dueId),
            dedupeKey: toStringValue(log?.dedupeKey),
            contactId: toStringValue(log?.contactId),
            ruleId: toStringValue(log?.ruleId),
            templateId: toStringValue(log?.templateId),
            dealerCode: dealerCode || rawDealerCode,
            dealerName: companyName || rawDealerName,
            invoiceNumber: toStringValue(log?.invoiceNumber),
            reminderDay: toNumberValue(log?.reminderDay),
            billAgeDays: toNumberValue(log?.billAgeDays),
            cdEligible: toBooleanValue(log?.cdEligible, false),
            cdPolicyId: toStringValue(log?.cdPolicyId),
            cdDiscountPercent: toNumberValue(log?.cdDiscountPercent),
            cdReason: toStringValue(log?.cdReason),
            channel:
              (log?.channel === "sms" || log?.channel === "whatsapp" ? log.channel : "email") as "email" | "whatsapp" | "sms",
            recipient: toStringValue(log?.recipient),
            scheduledFor: toStringValue(log?.scheduledFor),
            status: (
              rawStatus === "sent" || rawStatus === "failed"
                ? rawStatus
                : rawStatus === "simulated"
                  ? "sent"
                  : "pending"
            ) as "sent" | "failed" | "pending",
            subject: toStringValue(log?.subject),
            content: toStringValue(log?.content),
            failureReason: toStringValue(log?.failureReason),
            sentAt: toStringValue(log?.sentAt),
            createdAt: toStringValue(log?.createdAt),
            reminderType: toStringValue(log?.reminderType),
            selectedAgeingStage: toStringValue(log?.selectedAgeingStage),
            invoiceIdsInvolved: Array.isArray(log?.invoiceIdsInvolved) ? log.invoiceIdsInvolved.map(toStringValue) : [],
            relevantAmount: log?.relevantAmount !== undefined ? toNumberValue(log.relevantAmount) : undefined,
            totalOutstanding: log?.totalOutstanding !== undefined ? toNumberValue(log.totalOutstanding) : undefined,
            thresholdAmount: log?.thresholdAmount !== undefined ? toNumberValue(log.thresholdAmount) : undefined,
            cdAmount: log?.cdAmount !== undefined ? toNumberValue(log.cdAmount) : undefined,
            eligibleAmount: log?.eligibleAmount !== undefined ? toNumberValue(log.eligibleAmount) : undefined
          };
        })
      : [],
    operationPasswords: Array.isArray(source.operationPasswords)
      ? source.operationPasswords.map((entry) => ({
          ownerId: toStringValue(entry?.ownerId),
          key:
            entry?.key === "master_upload" ||
            entry?.key === "due_upload" ||
            entry?.key === "dispatch" ||
            entry?.key === "report_generation" ||
            entry?.key === "admin_settings"
              ? entry.key
              : "admin_settings",
          label: toStringValue(entry?.label),
          passwordHash: toStringValue(entry?.passwordHash),
          updatedAt: toStringValue(entry?.updatedAt),
          updatedBy: toStringValue(entry?.updatedBy)
        }))
      : [],
    salespersons: Array.isArray(source.salespersons)
      ? source.salespersons.map((entry) => ({
          id: toStringValue(entry?.id),
          ownerId: toStringValue(entry?.ownerId),
          name: toStringValue(entry?.name),
          employeeId: toStringValue(entry?.employeeId),
          email: toStringValue(entry?.email),
          phoneNumber: toStringValue(entry?.phoneNumber),
          backOfficeEmail: toStringValue(entry?.backOfficeEmail),
          areaManagerCode: toStringValue(entry?.areaManagerCode),
          areaManagerName: toStringValue(entry?.areaManagerName),
          areaManagerEmail: toStringValue(entry?.areaManagerEmail),
          dealerCodes: Array.isArray(entry?.dealerCodes)
            ? entry.dealerCodes
                .map((code) => {
                  const s = toStringValue(code);
                  const extracted = splitDealerCodeAndName(s);
                  return extracted.code || s;
                })
                .filter(Boolean)
            : [],
          createdAt: toStringValue(entry?.createdAt),
          updatedAt: toStringValue(entry?.updatedAt)
        }))
      : [],
    auditLogs: Array.isArray(source.auditLogs)
      ? source.auditLogs.map((entry) => ({
          id: toStringValue(entry?.id),
          ownerId: toStringValue(entry?.ownerId),
          timestamp: toStringValue(entry?.timestamp),
          userId: toStringValue(entry?.userId),
          userName: toStringValue(entry?.userName),
          userEmail: toStringValue(entry?.userEmail),
          role: normalizeRole(entry?.role),
          action: toStringValue(entry?.action),
          status: (entry?.status === "failed" ? "failed" : "success") as "failed" | "success",
          details: toStringValue(entry?.details)
        }))
      : []
  };

  // Filter out any rules and templates for deprecated trigger days: 95, 105, 115, 125
  const removedTriggerDays = new Set([95, 105, 115, 125]);
  db.reminderRules = db.reminderRules.filter((r) => !removedTriggerDays.has(r.triggerDay));
  const activeRuleIds = new Set(db.reminderRules.map((r) => r.id));
  db.templates = db.templates.filter((t) => activeRuleIds.has(t.ruleId));

  // Auto-heal dueRecords against masterContacts if contacts were missing due to embedded dealer code in companyName or punctuation variations
  if (db.masterContacts.length > 0 && db.dueRecords.length > 0) {
    const contactMapByCode = new Map<string, typeof db.masterContacts[0]>();
    const contactMapByName = new Map<string, typeof db.masterContacts[0]>();
    const contactMapByNormName = new Map<string, typeof db.masterContacts[0]>();
    const contactMapByStrictName = new Map<string, typeof db.masterContacts[0]>();

    for (const c of db.masterContacts) {
      if (c.dealerCode) contactMapByCode.set(c.dealerCode.toLowerCase().trim(), c);
      if (c.companyName) {
        contactMapByName.set(c.companyName.toLowerCase().trim(), c);
        const normKey = normalizeCompanyName(c.companyName);
        if (normKey) contactMapByNormName.set(normKey, c);
        const strictKey = normalizeCompanyNameStrict(c.companyName);
        if (strictKey) contactMapByStrictName.set(strictKey, c);
      }
    }

    for (const due of db.dueRecords) {
      if (due.contactMatchStatus === "missing" || !due.matchedContactId || !due.dealerCode) {
        const dCode = (due.dealerCode || due.customerCode || "").toLowerCase().trim();
        const dName = (due.companyName || "").toLowerCase().trim();
        const dNorm = normalizeCompanyName(due.companyName || "");
        const dStrict = normalizeCompanyNameStrict(due.companyName || "");

        const matched =
          (dCode ? contactMapByCode.get(dCode) : null) ||
          (dName ? contactMapByName.get(dName) : null) ||
          (dNorm ? contactMapByNormName.get(dNorm) : null) ||
          (dStrict && dStrict.length >= 4 ? contactMapByStrictName.get(dStrict) : null);

        if (matched) {
          due.matchedContactId = matched.id;
          due.matchedContactName = matched.primaryContact || matched.companyName || "";
          due.matchedEmail = matched.email || "";
          due.matchedWhatsapp = matched.whatsapp || "";
          due.matchedSms = matched.sms || "";
          due.contactMatchStatus = "matched";
          if (!due.dealerCode && matched.dealerCode) {
            due.dealerCode = matched.dealerCode;
            due.customerCode = matched.dealerCode;
          }
          if (matched.companyName && !due.companyName) {
            due.companyName = matched.companyName;
          }
        }
      }
    }
  }

  // Auto-heal salesperson assignments on dueRecords & masterContacts
  if (db.salespersons.length > 0) {
    const spMap = new Map<string, typeof db.salespersons[0]>();
    for (const sp of db.salespersons) {
      for (const code of sp.dealerCodes) {
        const c = code.toLowerCase().trim();
        if (c) spMap.set(c, sp);
      }
    }
    for (const c of db.masterContacts) {
      if (c.dealerCode) {
        const sp = spMap.get(c.dealerCode.toLowerCase().trim());
        if (sp) {
          if (!c.salespersonName || c.salespersonId !== sp.id) {
            c.salespersonId = sp.id;
            c.salespersonName = sp.name;
            c.salespersonEmail = sp.email;
          }
        }
      }
    }
    for (const due of db.dueRecords) {
      if (due.dealerCode) {
        const sp = spMap.get(due.dealerCode.toLowerCase().trim());
        if (sp) {
          if (!due.salespersonName || due.salespersonName === "Unassigned" || due.salespersonId !== sp.id) {
            due.salespersonId = sp.id;
            due.salespersonName = sp.name;
            due.salespersonEmail = sp.email;
          }
        }
      }
    }
  }

  return ensureAllRulesExist(db);
}

async function readLegacyFileDatabase() {
  try {
    const raw = await readFile(dbPath, "utf8");
    return JSON.parse(raw) as AppDatabase;
  } catch {
    return null;
  }
}

async function resolveActiveCompanyCode(explicitCompanyCode?: string): Promise<CompanyCode> {
  if (explicitCompanyCode) {
    return normalizeCompanyCode(explicitCompanyCode);
  }
  try {
    const cookieStore = await cookies();
    const cookieValue = cookieStore.get(ACTIVE_COMPANY_COOKIE)?.value;
    if (cookieValue) {
      return normalizeCompanyCode(cookieValue);
    }
  } catch {
    // cookies() may throw when called outside Next.js request lifecycle (e.g. standalone scripts)
  }
  return "ARB";
}

async function ensureDatabaseDocument(companyCode: CompanyCode = "ARB") {
  const database = await getMongoDatabase(companyCode);
  const collection = database.collection<StoredDatabaseDocument>(collectionName);
  const existing = await collection.findOne({ _id: documentId }, { projection: { _id: 1 } });

  if (existing) {
    return collection;
  }

  // If ARB, migrate from legacy app-db.json if available
  const legacyDatabase = companyCode === "ARB" ? await readLegacyFileDatabase() : null;

  // Initial database setup
  let initialDb: AppDatabase = legacyDatabase || defaultDatabase;
  if (companyCode === "LUB" && !legacyDatabase) {
    const defaults = createDefaultRuleSet("company:arb-lubricants");
    initialDb = {
      ...defaultDatabase,
      reminderRules: defaults.rules,
      templates: defaults.templates,
      dispatchSettings: [defaults.dispatchSettings],
      cashDiscountPolicies: defaults.cashDiscountPolicies
    };
  }

  await collection.insertOne({
    _id: documentId,
    ...initialDb,
    migratedFromFileAt: legacyDatabase ? new Date().toISOString() : undefined,
    updatedAt: new Date().toISOString()
  });

  return collection;
}

// ─── Template Migration ───────────────────────────────────────────────────────
// Runs automatically on readDatabase() if not yet migrated.
// Uses canonical templates from @/lib/defaults.
// Idempotent: templates with userEdited: true are never overwritten.

function migrateTemplates(db: AppDatabase): AppDatabase {
  // Build a map from templateId → rule so we can look up triggerDay per template
  const ruleByTemplateId = new Map(db.reminderRules.map((rule) => [rule.templateId, rule]));

  const knownTriggerDays = new Set([30, 45, 60, 75, 80, 85, 90, 95, 100, 110, 120]);

  // Old hardcoded company names that should be replaced with the {{senderCompany}} token
  const LEGACY_COMPANY_NAMES = [
    "ARB Bearings Limited",
    "ARB Bearings Private Limited",
    "ANS Bearings Private Limited",
    "ANS Lubricants",
    "ARB Lubricants"
  ];

  const migratedTemplates = db.templates.map((template) => {
    const rule = ruleByTemplateId.get(template.id) || db.reminderRules.find((r) => r.id === template.ruleId);
    if (!rule) return template; // No linked rule — leave untouched

    // If the user has manually edited this template via the admin panel, never overwrite it.
    if (template.userEdited) return template;

    // Only apply canonical body for known standard trigger days.
    // Unknown trigger days (custom rules) are left as-is.
    if (!knownTriggerDays.has(rule.triggerDay)) return template;

    const newEmailBody = buildEmailBody(rule.triggerDay);
    const newWhatsappBody = buildWhatsappBody(rule.triggerDay);
    if (!newEmailBody) return template;

    // Also patch any stored templates that still have hardcoded company names
    let patchedEmailBody = template.emailBody;
    let patchedWhatsappBody = template.whatsappBody;
    let patchedSmsBody = template.smsBody;
    for (const legacyName of LEGACY_COMPANY_NAMES) {
      patchedEmailBody = patchedEmailBody.split(legacyName).join("{{senderCompany}}");
      patchedWhatsappBody = patchedWhatsappBody.split(legacyName).join("{{senderCompany}}");
      patchedSmsBody = patchedSmsBody.split(legacyName).join("{{senderCompany}}");
    }

    return {
      ...template,
      emailSubject: buildSubject(rule.triggerDay),
      emailBody: newEmailBody,
      whatsappBody: newWhatsappBody || patchedWhatsappBody,
      smsBody: newWhatsappBody || patchedSmsBody
    };
  });

  return { ...db, templates: migratedTemplates };
}

function migrateCashDiscountPolicies(db: AppDatabase): AppDatabase {
  const migrated = db.cashDiscountPolicies.map((policy) => {
    return {
      ...policy,
      cdMessageTemplate: "Please note that a payment of {{cdAmount}} is due within the next {{daysBeforeDue}} days to avail the {{cdDiscountPercent}}% CD benefit on the basic value of invoice.\n\nTo avail the {{cdDiscountPercent}}% CD, please ensure that the payment is made before the invoice completes {{paymentWindowDays}} days.",
      cdMessageWithOlderTemplate: "Please note that a payment of {{cdAmount}} is due within the next {{daysBeforeDue}} days to avail the {{cdDiscountPercent}}% CD benefit on the basic value of invoice.\n\nTo avail the {{cdDiscountPercent}}% CD on {{cdAmount}}, please clear {{eligibleAmount}} before the invoice completes {{paymentWindowDays}} days to ensure that the payment is eligible for cash discount.",
      cdShortMessageTemplate: "Payment of {{cdAmount}} is due in {{daysBeforeDue}} days to avail {{cdDiscountPercent}}% CD on basic value of invoice. Ensure payment before {{paymentWindowDays}} days.",
      cdShortMessageWithOlderTemplate: "Payment of {{cdAmount}} is due in {{daysBeforeDue}} days to avail {{cdDiscountPercent}}% CD on basic value of invoice. To avail CD on {{cdAmount}}, please clear {{eligibleAmount}} before invoice completes {{paymentWindowDays}} days."
    };
  });
  return { ...db, cashDiscountPolicies: migrated };
}

const cacheMap = new Map<CompanyCode, { promise: Promise<AppDatabase>; timestamp: number }>();
const CACHE_TTL_MS = 2000;

export async function readDashboardOverview(user: User) {
  const companyCode = await resolveActiveCompanyCode(user.companyCode);
  const accounts = await readPageDatabase([], companyCode);
  const workspace = getCompanyWorkspaceContextForUser(accounts, user);
  const owners = [...workspace.sharedOwnerIds];
  const scoped = (field: string) => ({ $filter: { input: { $ifNull: [`$${field}`, []] }, as: "row", cond: { $in: ["$$row.ownerId", owners] } } });
  const countLogs = (condition: object) => ({ $size: { $filter: { input: "$reminderLogs", as: "log", cond: condition } } });
  const sent = { $in: ["$$log.status", ["sent", "simulated"]] };
  const database = await getMongoDatabase(companyCode);
  const result = await database.collection(collectionName).aggregate<{
    stats: Omit<DashboardStats, "totalCompanies">[]; dues: AppDatabase["dueRecords"]; logs: AppDatabase["reminderLogs"];
  }>([
    { $match: { _id: documentId } },
    { $project: { masterContacts: scoped("masterContacts"), dueRecords: scoped("dueRecords"), reminderLogs: scoped("reminderLogs") } },
    { $facet: {
      stats: [{ $project: {
        _id: 0,
        masterCount: { $size: "$masterContacts" }, dueCount: { $size: "$dueRecords" },
        pendingReminders: countLogs({ $not: [{ $in: ["$$log.status", ["sent", "simulated", "failed"]] }] }),
        sentReminders: countLogs(sent), failedDeliveries: countLogs({ $eq: ["$$log.status", "failed"] }),
        sentByChannel: {
          email: countLogs({ $and: [sent, { $not: [{ $in: ["$$log.channel", ["whatsapp", "sms"]] }] }] }),
          whatsapp: countLogs({ $and: [sent, { $eq: ["$$log.channel", "whatsapp"] }] }),
          sms: countLogs({ $and: [sent, { $eq: ["$$log.channel", "sms"] }] })
        },
        totalOutstandingAmount: { $sum: { $map: { input: "$dueRecords", as: "due", in: { $convert: { input: "$$due.amount", to: "double", onError: 0, onNull: 0 } } } } },
        todayRemindersSent: countLogs({ $and: [sent, { $eq: [
          { $substrCP: [{ $cond: [{ $in: ["$$log.sentAt", [null, ""]] }, { $ifNull: ["$$log.createdAt", ""] }, { $ifNull: ["$$log.sentAt", "$$log.createdAt"] }] }, 0, 10] },
          new Date().toISOString().slice(0, 10)
        ] }] })
      } }],
      dues: [{ $unwind: "$dueRecords" }, { $replaceRoot: { newRoot: "$dueRecords" } }, { $sort: { dueDate: 1 } }, { $limit: 5 }, { $project: { raw: 0 } }],
      logs: [{ $unwind: "$reminderLogs" }, { $replaceRoot: { newRoot: "$reminderLogs" } }, { $sort: { createdAt: -1 } }, { $limit: 6 }, { $project: { content: 0, subject: 0 } }]
    } }
  ]).next();
  if (!result?.stats[0]) throw new Error("Dashboard data was not found.");
  const stats = result.stats[0];
  const processed = stats.sentReminders + stats.failedDeliveries;
  stats.successRate = processed ? Math.round(stats.sentReminders / processed * 100) : 0;
  stats.failureRate = processed ? Math.round(stats.failedDeliveries / processed * 100) : 0;
  const preview = normalizeDatabase({ dueRecords: result.dues, reminderLogs: result.logs });
  return { stats, dueRecords: preview.dueRecords, reminderLogs: preview.reminderLogs };
}

const pageSnapshots = new WeakSet<AppDatabase>();
const pageCache = new Map<string, { version: string; data: AppDatabase }>();
const pageReads = new Map<string, Promise<AppDatabase>>();
type PageDocument = Partial<AppDatabase> & { _id: string; updatedAt: string; templatesMigratedV4?: boolean };
const pageFields = new Map<string, { version: string; fields: Set<keyof AppDatabase>; document: PageDocument }>();

async function loadPageFields(companyCode: CompanyCode, fields: (keyof AppDatabase)[], includeMessages: boolean) {
  const database = await getMongoDatabase(companyCode);
  const collection = database.collection<StoredDatabaseDocument>(collectionName);
  const exclusions = {
    "dueRecords.raw": 0, "dueRecords.createdBy": 0, "dueRecords.updatedBy": 0,
    "reminderLogs.dedupeKey": 0, "reminderLogs.invoiceIdsInvolved": 0,
    "reminderLogs.cdReason": 0, "reminderLogs.templateId": 0,
    ...(!includeMessages ? {
      "reminderLogs.content": 0, "reminderLogs.subject": 0
    } : {})
  };
  // Bound response sizes and concurrency. Never combine batches from different revisions.
  for (let attempt = 0; attempt < 3; attempt++) {
    const meta = await collection.aggregate<{ updatedAt: string; templatesMigratedV4?: boolean; counts: Record<string, number> }>([
      { $match: { _id: documentId } },
      { $project: { updatedAt: 1, templatesMigratedV4: 1, counts: Object.fromEntries(fields.map(field => [field, { $size: { $ifNull: [`$${field}`, []] } }])) } }
    ]).next();
    if (!meta) throw new Error(`Company database was not found for ${companyCode}.`);
    const jobs = fields.flatMap(field => Array.from({ length: Math.ceil(meta.counts[field] / 100) }, (_, i) => ({ field, offset: i * 100 })));
    const rows = new Map<keyof AppDatabase, unknown[]>(fields.map(field => [field, []]));
    let changed = false;
    const concurrency = 12;
    for (let offset = 0; offset < jobs.length; offset += concurrency) {
      const batch = jobs.slice(offset, offset + concurrency);
      const results = await Promise.all(batch.map(({ field, offset }) => collection.aggregate<StoredDatabaseDocument>([
        { $match: { _id: documentId, updatedAt: meta.updatedAt } },
        { $project: { [field]: { $slice: [`$${field}`, offset, 100] } } },
        { $project: exclusions }
      ]).next()));
      results.forEach((result, i) => {
        if (!result) changed = true;
        else rows.get(batch[i].field)!.push(...result[batch[i].field]);
      });
      if (changed) break;
    }
    if (!changed) return { _id: documentId, updatedAt: meta.updatedAt, templatesMigratedV4: meta.templatesMigratedV4, ...Object.fromEntries(rows) } as PageDocument;
  }
  throw new Error("Workspace is being updated. Please try again shortly.");
}

// Page snapshots are read-only: omitted arrays must never be written back to MongoDB.
// Check the small revision field on every navigation so other processes' writes are visible.
export async function readPageDatabase(fields: (keyof AppDatabase)[], explicitCompanyCode?: string, includeMessages = false): Promise<AppDatabase> {
  const companyCode = await resolveActiveCompanyCode(explicitCompanyCode);
  const selected = new Set<keyof AppDatabase>(["users", ...fields]);
  if (selected.has("dueRecords")) selected.add("masterContacts");
  if (selected.has("masterContacts")) selected.add("salespersons");
  if (selected.has("templates")) selected.add("reminderRules");
  const scope = `${companyCode}:${includeMessages ? "messages" : "summary"}`;
  const key = `${scope}:${[...selected].sort().join(",")}`;
  const pending = pageReads.get(key);
  if (pending) return pending;

  const promise = (async () => {
    const database = await getMongoDatabase(companyCode);
    const collection = database.collection<StoredDatabaseDocument>(collectionName);
    const revision = await collection.findOne({ _id: documentId }, { projection: { updatedAt: 1 } });
    if (!revision) throw new Error(`Company database was not found for ${companyCode}.`);
    const cached = pageCache.get(key);
    if (revision.updatedAt && cached?.version === revision.updatedAt) return cached.data;
    let available = pageFields.get(scope);
    const other = pageFields.get(`${companyCode}:${includeMessages ? "summary" : "messages"}`);
    if (other?.version === revision.updatedAt) {
      const shared = [...other.fields].filter(field => field !== "reminderLogs");
      const sharedDocument = Object.fromEntries(shared.map(field => [field, other.document[field]]));
      const current = available?.version === revision.updatedAt ? available : undefined;
      available = {
        version: other.version,
        fields: new Set([...shared, ...(current?.fields ?? [])]),
        document: { _id: documentId, updatedAt: other.version, templatesMigratedV4: other.document.templatesMigratedV4, ...sharedDocument, ...current?.document }
      };
    }
    let reusable = revision.updatedAt && available?.version === revision.updatedAt ? available : undefined;
    let missing = [...selected].filter(field => !reusable?.fields.has(field));
    let fetched = missing.length ? await loadPageFields(companyCode, missing, includeMessages) : null;
    // A write between revision and data reads must not merge two database versions.
    if (fetched && reusable && fetched.updatedAt !== reusable.version) {
      pageFields.delete(scope);
      reusable = undefined;
      missing = [...selected];
      fetched = await loadPageFields(companyCode, missing, includeMessages);
    }
    const document = fetched ? { ...reusable?.document, ...fetched } : reusable?.document;
    if (!document) throw new Error(`Company database was not found for ${companyCode}.`);
    pageFields.set(scope, { version: document.updatedAt, fields: new Set([...(reusable?.fields ?? []), ...missing]), document });
    let data = migrateCashDiscountPolicies(normalizeDatabase(document));
    if (selected.has("templates") && !(document as StoredDatabaseDocument & { templatesMigratedV4?: boolean }).templatesMigratedV4) {
      data = migrateTemplates(data);
    }
    pageSnapshots.add(data);
    pageCache.set(key, { version: document.updatedAt, data });
    return data;
  })();
  pageReads.set(key, promise);
  try {
    return await promise;
  } finally {
    if (pageReads.get(key) === promise) pageReads.delete(key);
  }
}

// Authentication must not download invoices, contacts or reminder history.
export async function readAuthDatabase(companyCode: string, token?: string) {
  const database = await getMongoDatabase(companyCode);
  const document = await database.collection<StoredDatabaseDocument>(collectionName).findOne(
    { _id: documentId },
    { projection: { users: 1, ...(token ? { sessions: { $elemMatch: { token } } } : {}) } }
  );
  const normalized = normalizeDatabase({ users: document?.users, sessions: document?.sessions });
  return { users: normalized.users, sessions: normalized.sessions };
}

export async function updateAuthDatabase(companyCode: string, update: UpdateFilter<StoredDatabaseDocument>, userId?: string) {
  const database = await getMongoDatabase(companyCode);
  const result = await database.collection<StoredDatabaseDocument>(collectionName).updateOne(
    { _id: documentId },
    update,
    userId ? { arrayFilters: [{ "user.id": userId }] } : {}
  );
  if (!result.matchedCount) throw new Error("Company database was not found.");
  cacheMap.delete(normalizeCompanyCode(companyCode));
}

export async function readDatabase(explicitCompanyCode?: string): Promise<AppDatabase> {
  const companyCode = await resolveActiveCompanyCode(explicitCompanyCode);
  const now = Date.now();
  const cached = cacheMap.get(companyCode);

  if (cached && (now - cached.timestamp < CACHE_TTL_MS)) {
    return cached.promise;
  }

  const promise = (async () => {
    try {
      const collection = await ensureDatabaseDocument(companyCode);
      const document = await collection.findOne({ _id: documentId });

      if (!document) {
        throw new Error(`MongoDB app state document was not found for company ${companyCode}.`);
      }

      const { _id, migratedFromFileAt, updatedAt, ...appDatabase } = document;
      // Normalize then apply auto-migration for cash discount policies
      const normalized = migrateCashDiscountPolicies(normalizeDatabase(appDatabase));
      
      // If templatesMigrated has not been run for V4, run it once, save it back, and mark it done.
      // V4 replaces hardcoded company names with {{senderCompany}} token.
      const hasMigrated = (document as any).templatesMigratedV4 === true;
      if (!hasMigrated) {
        const migrated = migrateTemplates(normalized);
        await collection.updateOne(
          { _id: documentId },
          {
            $set: {
              templates: migrated.templates,
              cashDiscountPolicies: migrated.cashDiscountPolicies,
              templatesMigratedV4: true,
              updatedAt: new Date().toISOString()
            }
          }
        );
        return migrated;
      }

      return normalized;
    } catch (err) {
      cacheMap.delete(companyCode);
      throw err;
    }
  })();

  cacheMap.set(companyCode, { promise, timestamp: now });
  return promise;
}

export async function writeDatabase(database: AppDatabase, explicitCompanyCode?: string) {
  if (pageSnapshots.has(database)) throw new Error("A partial page snapshot cannot be saved as the full database.");
  const companyCode = await resolveActiveCompanyCode(explicitCompanyCode);
  const collection = await ensureDatabaseDocument(companyCode);
  const normalized = normalizeDatabase(database);

  await collection.updateOne(
    { _id: documentId },
    {
      $set: {
        ...normalized,
        updatedAt: new Date().toISOString()
      }
    },
    { upsert: true }
  );

  // Invalidate cache and update with the newly written data
  cacheMap.set(companyCode, { promise: Promise.resolve(normalized), timestamp: Date.now() });
}

export async function updateDatabase<T>(
  updater: (database: AppDatabase) => T | Promise<T>,
  explicitCompanyCode?: string
) {
  const companyCode = await resolveActiveCompanyCode(explicitCompanyCode);
  const database = await readDatabase(companyCode);
  const result = await updater(database);
  await writeDatabase(database, companyCode);
  return result;
}

export async function readDispatchDatabase(logIds?: string[]) {
  const companyCode = await resolveActiveCompanyCode();
  const database = structuredClone(await readPageDatabase([
    "dueRecords", "masterContacts", "dispatchSettings", "cashDiscountPolicies", "reminderRules", "templates"
  ], companyCode));
  const mongo = await getMongoDatabase(companyCode);
  const document = await mongo.collection<StoredDatabaseDocument>(collectionName).aggregate<StoredDatabaseDocument>([
    { $match: { _id: documentId } },
    { $project: { reminderLogs: { $filter: { input: "$reminderLogs", as: "log", cond: logIds
      ? { $in: ["$$log.id", logIds] } : { $eq: ["$$log.status", "pending"] } } } } }
  ]).next();
  database.reminderLogs = normalizeDatabase({ reminderLogs: document?.reminderLogs }).reminderLogs;
  return { database, companyCode };
}

export async function updateSingleReminderDispatchResult(
  logId: string,
  updates: { status: "sent" | "failed"; sentAt?: string; failureReason?: string },
  dueUpdates?: { dueId: string; lastReminderDate: string; lastDispatchStatus: "sent" | "failed"; updatedBy?: string },
  explicitCompanyCode?: string
) {
  const companyCode = await resolveActiveCompanyCode(explicitCompanyCode);
  const mongo = await getMongoDatabase(companyCode);
  const set: Record<string, string> = {
    "reminderLogs.$[log].status": updates.status,
    "reminderLogs.$[log].sentAt": updates.sentAt || "",
    "reminderLogs.$[log].failureReason": updates.failureReason || "",
    updatedAt: new Date().toISOString()
  };
  if (dueUpdates) {
    set["dueRecords.$[due].lastReminderDate"] = dueUpdates.lastReminderDate;
    set["dueRecords.$[due].lastDispatchStatus"] = dueUpdates.lastDispatchStatus;
    set["dueRecords.$[due].updatedBy"] = dueUpdates.updatedBy || "";
  }
  const result = await mongo.collection<StoredDatabaseDocument>(collectionName).updateOne(
    { _id: documentId, "reminderLogs.id": logId },
    { $set: set, ...(dueUpdates && updates.status === "sent" ? { $inc: { "dueRecords.$[due].reminderCount": 1 } } : {}) },
    { arrayFilters: [{ "log.id": logId }, ...(dueUpdates ? [{ "due.id": dueUpdates.dueId }] : [])] }
  );
  cacheMap.delete(companyCode);
  if (!result.matchedCount) throw new Error("Reminder result could not be saved to the queue. Check Reminder Status.");
}
