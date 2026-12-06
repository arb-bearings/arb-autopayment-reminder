import { getMongoDatabase } from "@/lib/mongodb";
import type { ReminderLog } from "@/lib/types";

export const deliveryCollection = "reminder_delivery_results";
export type DeliveryResult = {
  _id: string; ownerId: string; dealerName: string; dealerCode: string;
  invoiceNumber: string; recipient: string; channel: string;
  status: "sending" | "sent" | "failed" | "unknown"; failureReason: string;
  createdAt: string; attemptedAt: string; updatedAt: string; sentAt: string;
};

// A unique reminder ID prevents a retried HTTP request from sending the same reminder twice.
// Unfinished claims are deliberately not auto-retried: the provider may have accepted the message.
export async function claimReminder(log: ReminderLog, companyCode: string) {
  const collection = (await getMongoDatabase(companyCode)).collection<DeliveryResult>(deliveryCollection);
  const now = new Date().toISOString();
  const result: DeliveryResult = {
    _id: log.id, ownerId: log.ownerId, dealerName: log.dealerName || "", dealerCode: log.dealerCode,
    invoiceNumber: log.invoiceNumber, recipient: log.recipient, channel: log.channel,
    status: "sending", failureReason: "", createdAt: log.createdAt, attemptedAt: now, updatedAt: now, sentAt: ""
  };
  try {
    await collection.insertOne(result);
    return { claimed: true, result };
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
    const existing = await collection.findOne({ _id: log.id });
    if (!existing) throw error;
    return { claimed: false, result: existing };
  }
}

export async function finishReminder(log: ReminderLog, companyCode: string) {
  const result = await (await getMongoDatabase(companyCode)).collection<DeliveryResult>(deliveryCollection).updateOne(
    { _id: log.id, status: "sending" },
    { $set: { status: log.status as "sent" | "failed", failureReason: log.failureReason, sentAt: log.sentAt, updatedAt: new Date().toISOString() } }
  );
  if (!result.matchedCount) throw new Error("Reminder result could not be saved. Check Reminder Status before trying again.");
}

export async function markReminderUnknown(id: string, reason: string, companyCode: string) {
  await (await getMongoDatabase(companyCode)).collection<DeliveryResult>(deliveryCollection).updateOne(
    { _id: id, status: "sending" },
    { $set: { status: "unknown", failureReason: reason, updatedAt: new Date().toISOString() } }
  );
}
