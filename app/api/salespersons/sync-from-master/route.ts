import { NextResponse } from "next/server";
import { requireAdminUser } from "@/lib/auth";
import { recordAuditLog } from "@/lib/audit";
import { getCompanyWorkspaceContextForUser } from "@/lib/company-workspace";
import { rebuildMasterAssignments } from "@/lib/master-assignments";
import { readDatabase, updateDatabase } from "@/lib/storage";

export async function POST(request: Request) {
  const user = await requireAdminUser();

  try {
    const database = await readDatabase();
    const workspace = getCompanyWorkspaceContextForUser(database, user);

    // Gather all master contacts for this workspace
    const contacts = database.masterContacts.filter((c) =>
      workspace.sharedOwnerIds.has(c.ownerId)
    );

    if (contacts.length === 0) {
      return NextResponse.redirect(
        new URL(
          "/dashboard/managers?error=" +
            encodeURIComponent("No master database records found. Upload a master file first."),
          request.url
        ),
        { status: 303 }
      );
    }

    await updateDatabase((db) => {
      rebuildMasterAssignments(db, workspace.sharedOwnerIds, workspace.configOwnerId);
    });
    const msg = "Rebuilt manager assignments from the current master. Previous dealer memberships were removed.";
    await recordAuditLog(user, "Manager Sync from Master", "success", msg);

    return NextResponse.redirect(
      new URL(`/dashboard/managers?message=${encodeURIComponent(msg)}`, request.url),
      { status: 303 }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Manager sync failed.";
    await recordAuditLog(user, "Manager Sync from Master", "failed", message);
    return NextResponse.redirect(
      new URL(`/dashboard/managers?error=${encodeURIComponent(message)}`, request.url),
      { status: 303 }
    );
  }
}
