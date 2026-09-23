/** Simulated plans. They differ by usage limits only, never by feature. No money moves. */
export type PlanKey = "free" | "trader" | "desk";
export interface Plan {
  key: PlanKey;
  name: string;
  priceCents: number;
  apiKeys: number;
  faucetPerDay: number;
  supportThreads: number;
}
export const PLANS: Record<PlanKey, Plan> = {
  free: { key: "free", name: "Free", priceCents: 0, apiKeys: 1, faucetPerDay: 3, supportThreads: 3 },
  trader: { key: "trader", name: "Trader", priceCents: 900, apiKeys: 5, faucetPerDay: 20, supportThreads: 20 },
  desk: { key: "desk", name: "Desk", priceCents: 2900, apiKeys: 25, faucetPerDay: 200, supportThreads: 200 },
};
export const PLAN_KEYS = Object.keys(PLANS) as PlanKey[];
export const isPlanKey = (s: unknown): s is PlanKey => typeof s === "string" && s in PLANS;
