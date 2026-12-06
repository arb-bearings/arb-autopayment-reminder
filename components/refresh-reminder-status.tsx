"use client";
import { useRouter } from "next/navigation";
import { useTransition } from "react";

export function RefreshReminderStatus() {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return <button className="button button-secondary" disabled={pending} onClick={() => startTransition(() => router.refresh())}>
    {pending ? "Refreshing…" : "Refresh status"}
  </button>;
}
