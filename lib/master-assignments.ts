import { createHash } from "node:crypto";
import { mapMasterRows } from "@/lib/excel";
import { buildDueContactMatch } from "@/lib/contact-matching";
import type { AppDatabase, MasterContact } from "@/lib/types";

const key = (value: string) => (value || "").trim().toLowerCase();

// Imported fields, including blanks, are authoritative. Never fall back to old profiles.
function sourceContact(contact: MasterContact) {
  return mapMasterRows([contact.raw], contact.ownerId)[0];
}

export function validateMasterAssignments(contacts: MasterContact[]) {
  const dealers = new Map<string, number>();
  const managers = new Map<string, { identity: string; row: number }>();
  contacts.forEach((contact, index) => {
    const row = index + 2;
    const code = key(contact.dealerCode);
    if (code && dealers.has(code)) {
      throw new Error(`Duplicate dealer ${contact.dealerCode} in data rows ${dealers.get(code)} and ${row}. Keep one current row per dealer.`);
    }
    dealers.set(code, row);
    const manager = key(contact.salespersonId);
    const identity = `${key(contact.salespersonName)}|${key(contact.salespersonEmail)}`;
    const previous = managers.get(manager);
    if (manager && previous && previous.identity !== identity) {
      throw new Error(`Conflicting manager ${contact.salespersonId} in data rows ${previous.row} and ${row}. Use one name and email per manager code.`);
    }
    if (manager) managers.set(manager, { identity, row });
  });
}

export function rebuildMasterAssignments(database: AppDatabase, sharedOwnerIds: Set<string>, configOwnerId: string) {
  const contacts = database.masterContacts.filter(c => sharedOwnerIds.has(c.ownerId));
  const previous = database.salespersons.filter(s => sharedOwnerIds.has(s.ownerId));
  database.salespersons = database.salespersons.filter(s => !sharedOwnerIds.has(s.ownerId));
  const managers = new Map<string, AppDatabase["salespersons"][number]>();
  for (const contact of contacts) {
    const source = sourceContact(contact);
    const code = source?.salespersonId || "";
    const name = source?.salespersonName || "";
    const email = source?.salespersonEmail || "";
    contact.salespersonId = "";
    contact.salespersonName = "";
    contact.salespersonEmail = "";
    if (!code && !name && !email) continue;
    const managerKey = key(code || name || email);
    let manager = managers.get(managerKey);
    if (!manager) {
      const old = previous.find(s => key(s.employeeId) === managerKey);
      manager = {
        id: old?.id || createHash("sha256").update(`${configOwnerId}:${managerKey}`).digest("hex"),
        ownerId: configOwnerId, employeeId: code || managerKey, name, email,
        phoneNumber: "", backOfficeEmail: source?.backOfficeEmail || "",
        areaManagerCode: source?.areaManagerCode || "", areaManagerName: source?.areaManagerName || "",
        areaManagerEmail: source?.areaManagerEmail || "", dealerCodes: [],
        createdAt: contact.importedAt, updatedAt: contact.importedAt
      };
      managers.set(managerKey, manager);
    }
    if (!manager.dealerCodes.includes(contact.dealerCode)) manager.dealerCodes.push(contact.dealerCode);
    contact.salespersonId = manager.id;
    contact.salespersonName = name;
    contact.salespersonEmail = email;
  }
  database.salespersons.push(...managers.values());
  for (const due of database.dueRecords) {
    if (!sharedOwnerIds.has(due.ownerId)) continue;
    const match = buildDueContactMatch(due, contacts);
    const { matchedContact, ...fields } = match;
    Object.assign(due, fields, {
      salespersonId: matchedContact?.salespersonId || "",
      salespersonName: matchedContact?.salespersonName || "",
      salespersonEmail: matchedContact?.salespersonEmail || ""
    });
  }
}
