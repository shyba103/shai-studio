import { db, getSetting, monthKey } from "./db.ts";

// Committed spend: finished/in-flight jobs at actual cost when known, else estimate; queued jobs count too
// (they will be charged). Failed/cancelled jobs count only if a provider reported a charge.
const SPEND_SQL = `
  SUM(CASE WHEN status IN ('failed', 'cancelled') THEN COALESCE(cost_actual, 0)
           ELSE COALESCE(cost_actual, cost_estimate) END)`;

export function monthSpend(month = monthKey()): number {
  const row = db.prepare(`SELECT ${SPEND_SQL} AS total FROM jobs WHERE month = ?`).get(month) as { total: number | null };
  return row.total ?? 0;
}

export function monthlyCap(): number | null {
  const v = getSetting("monthly_cap_usd");
  return v == null ? null : Number(v);
}

export function budgetState() {
  const month = monthKey();
  const spent = monthSpend(month);
  const cap = monthlyCap();
  return { month, spent, cap, remaining: cap == null ? null : Math.max(0, cap - spent) };
}

/** Hard cap: refuses anything that would push this month's committed spend over the cap. */
export function assertWithinCap(additional: number) {
  const { spent, cap } = budgetState();
  if (cap == null) throw new Error("Set a monthly spending cap first (top bar → Cap).");
  if (spent + additional > cap + 1e-9) {
    throw new Error(
      `Monthly cap reached: $${spent.toFixed(2)} spent + $${additional.toFixed(2)} requested > $${cap.toFixed(2)} cap. Raise the cap to continue.`,
    );
  }
}

export function spendReport() {
  const byMonth = db
    .prepare(`SELECT month, ${SPEND_SQL} AS total, COUNT(*) AS jobs FROM jobs GROUP BY month ORDER BY month DESC LIMIT 12`)
    .all();
  const byModel = db
    .prepare(`SELECT model, ${SPEND_SQL} AS total, COUNT(*) AS jobs FROM jobs WHERE month = ? GROUP BY model ORDER BY total DESC`)
    .all(monthKey());
  return { byMonth, byModel };
}
