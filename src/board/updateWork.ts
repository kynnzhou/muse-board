import { active, type Batch } from "./studioQueue.ts";

export function pendingUpdateWork(reservations: { accounts: string[]; running: number }, stored: string | null): boolean {
  // Waiting approvals reserve an account but do not use a running slot.
  if (!Array.isArray(reservations.accounts) || !Number.isInteger(reservations.running) || reservations.running < 0)
    throw Error("Invalid task reservations");
  if (reservations.running || reservations.accounts.length) return true;
  // restoreQueue pauses queued jobs on restart. Check the live flags before restarting.
  const batches: Batch[] = JSON.parse(stored ?? "[]");
  return batches.some(batch => batch.jobs.some(job => active(job) || (job.status === "queued" && !batch.paused)));
}
