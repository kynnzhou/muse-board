import type { AccountRecord } from "../types";

export function quotaPercent(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.min(100, value))
    : null;
}

// The detail reports usage, but the account-level field is remaining quota.
export function planUsage(account: Pick<AccountRecord, "quotaDetail" | "quotaPercent">): number | null {
  if (account.quotaDetail) return quotaPercent(account.quotaDetail.planUsedPercent);
  const remaining = quotaPercent(account.quotaPercent);
  return remaining === null ? null : 100 - remaining;
}
