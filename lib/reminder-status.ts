import { getMongoDatabase } from "@/lib/mongodb";
import { readPageDatabase } from "@/lib/storage";
import { getCompanyWorkspaceContextForUser } from "@/lib/company-workspace";
import { deliveryCollection } from "@/lib/reminder-delivery";
import type { User } from "@/lib/types";

export const reminderStatuses = ["sent", "failed", "pending", "sending", "unknown"] as const;
export type ReminderStatus = typeof reminderStatuses[number];
export type StatusRow = {
  id: string; status: ReminderStatus; dealerName: string; dealerCode: string;
  invoiceNumber: string; recipient: string; channel: string; failureReason: string;
  createdAt: string; attemptedAt?: string; sentAt: string;
};

export async function readReminderStatus(user: User, options: { status?: string; q?: string; date?: string; page?: string }) {
  const accounts = await readPageDatabase([], user.companyCode);
  const owners = [...getCompanyWorkspaceContextForUser(accounts, user).sharedOwnerIds];
  const database = await getMongoDatabase(user.companyCode);
  const page = Math.max(1, Math.min(100000, Math.floor(Number(options.page) || 1)));
  const status = reminderStatuses.includes(options.status as ReminderStatus) ? options.status : "";
  const q = (options.q || "").trim().slice(0, 150);
  const search = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const filters: Record<string, unknown>[] = [{ ownerId: { $in: owners } }];
  if (q) filters.push({ $or: ["dealerName", "dealerCode", "invoiceNumber", "recipient", "failureReason"].map(key => ({ [key]: { $regex: search, $options: "i" } })) });
  if (options.date && /^\d{4}-\d{2}-\d{2}$/.test(options.date)) {
    const start = new Date(`${options.date}T00:00:00+05:30`);
    if (!Number.isNaN(start.getTime())) filters.push({ createdAt: { $gte: start.toISOString(), $lt: new Date(start.getTime() + 86400000).toISOString() } });
  }
  const fields = ["ownerId", "dealerName", "dealerCode", "invoiceNumber", "recipient", "channel", "status", "failureReason", "createdAt", "sentAt"];
  const result = await database.collection(process.env.MONGODB_COLLECTION || "app_state").aggregate<{
    rows: StatusRow[]; counts: { _id: ReminderStatus; count: number }[]; total: { count: number }[];
  }>([
    { $match: { _id: "primary" } },
    { $project: { rows: { $map: { input: { $ifNull: ["$reminderLogs", []] }, as: "log", in: {
      id: "$$log.id", priority: 0, ...Object.fromEntries(fields.map(field => [field, `$$log.${field}`]))
    } } } } },
    { $unwind: "$rows" }, { $replaceRoot: { newRoot: "$rows" } },
    { $unionWith: { coll: deliveryCollection, pipeline: [{ $project: {
      _id: 0, id: "$_id", priority: { $literal: 1 }, attemptedAt: 1, ...Object.fromEntries(fields.map(field => [field, 1]))
    } }] } },
    { $sort: { priority: -1 } },
    { $group: { _id: "$id", row: { $first: "$$ROOT" } } },
    { $replaceRoot: { newRoot: "$row" } },
    { $set: { status: { $switch: { branches: [
      { case: { $eq: ["$status", "simulated"] }, then: "sent" },
      { case: { $and: [{ $eq: ["$status", "sending"] }, { $lt: ["$attemptedAt", new Date(Date.now() - 10 * 60000).toISOString()] }] }, then: "unknown" }
    ], default: "$status" } } } },
    { $match: { $and: filters } },
    { $facet: {
      counts: [{ $group: { _id: "$status", count: { $sum: 1 } } }],
      rows: [...(status ? [{ $match: { status } }] : []), { $sort: { createdAt: -1, id: 1 } }, { $skip: (page - 1) * 50 }, { $limit: 50 }],
      total: [...(status ? [{ $match: { status } }] : []), { $count: "count" }]
    } }
  ]).next();
  return { rows: result?.rows || [], counts: result?.counts || [], total: result?.total[0]?.count || 0, page };
}
