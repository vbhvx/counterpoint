/**
 * Simulated assets and default markets. These names are invented: no real currency, coin or
 * exchange is represented. Amounts are integer minor units.
 */
import type { MarketConfig } from "@counterpoint/engine";

export const ASSET_DECIMALS: Record<string, number> = {
  CRD: 2, // "credits", the simulated quote currency
  SIM: 3,
  ORB: 2,
};

export const DEFAULT_MARKETS: MarketConfig[] = [
  // price in CRD per 1 SIM, tick 0.10 CRD, lot 0.100 SIM
  { symbol: "SIM-CRD", base: "SIM", quote: "CRD", baseScale: 1000n, tickSize: 10n, lotSize: 100n, minNotional: 100n },
  // price in CRD per 1 ORB, tick 0.01 CRD, lot 1.00 ORB
  { symbol: "ORB-CRD", base: "ORB", quote: "CRD", baseScale: 100n, tickSize: 1n, lotSize: 100n, minNotional: 100n },
];

/** Simulated funds credited to every new account. */
export const STARTING_FUNDS: Record<string, bigint> = {
  CRD: 10_000_000n, // 100,000.00 CRD
  SIM: 100_000n, // 100.000 SIM
  ORB: 500_000n, // 5,000.00 ORB
};

/** Faucet: top an asset up by this much, only while the account holds less than the cap. */
export const FAUCET_AMOUNT: Record<string, bigint> = { CRD: 5_000_000n, SIM: 50_000n, ORB: 250_000n };
export const FAUCET_CAP: Record<string, bigint> = { CRD: 50_000_000n, SIM: 500_000n, ORB: 2_500_000n };

export function decimalsOf(asset: string): number {
  return ASSET_DECIMALS[asset] ?? 0;
}
