/**
 * Run the reference bots against a Counterpoint server (simulated funds).
 *
 *   npm run bots -- --url http://127.0.0.1:8080 --bots mm,noise,meanrev --markets SIM-CRD,ORB-CRD --duration 120
 *
 * Each bot gets its own simulated account (kind "bot").
 */
import { parseArgs } from "node:util";
import { MarketMaker, MeanReverter, NoiseTaker, runBots, seeded, type Bot } from "./bots.js";
import { CounterpointClient } from "./client.js";

const { values } = parseArgs({
  options: {
    url: { type: "string", default: process.env.COUNTERPOINT_URL ?? "http://127.0.0.1:8080" },
    bots: { type: "string", default: "mm,noise,meanrev" },
    markets: { type: "string", default: "SIM-CRD,ORB-CRD" },
    seed: { type: "string", default: "49" },
    duration: { type: "string", default: "0" },
    speed: { type: "string", default: "1" },
  },
});

const FAIR: Record<string, number> = { "SIM-CRD": 100, "ORB-CRD": 2.5 };
const url = values.url!;
const kinds = values.bots!.split(",");
const speed = Number(values.speed);
const rng = seeded(Number(values.seed));
const markets = (await new CounterpointClient(url).markets()).filter((m) => values.markets!.split(",").includes(m.symbol));
const bots: Bot[] = [];
for (const m of markets) {
  for (const kind of kinds) {
    const { client, accountId } = await CounterpointClient.createAccount(url, `${kind}-${m.symbol}`, "bot");
    const iv = (ms: number) => Math.round(ms / speed);
    if (kind === "mm") bots.push(new MarketMaker(client, m, rng, { fair: FAIR[m.symbol] ?? 10, intervalMs: iv(1500) }));
    else if (kind === "noise") bots.push(new NoiseTaker(client, m, rng, { intervalMs: iv(700) }));
    else if (kind === "meanrev") bots.push(new MeanReverter(client, m, rng, { intervalMs: iv(2000) }));
    else throw new Error(`unknown bot ${kind} (mm, noise, meanrev)`);
    console.log(`started ${kind} on ${m.symbol} as ${accountId}`);
  }
}
const ac = new AbortController();
process.on("SIGINT", () => ac.abort());
process.on("SIGTERM", () => ac.abort());
const duration = Number(values.duration);
if (duration > 0) setTimeout(() => ac.abort(), duration * 1000);
console.log(`running ${bots.length} bots against ${url} (simulation)${duration ? ` for ${duration}s` : "; Ctrl-C to stop"}`);
await runBots(bots, ac.signal);
console.log("bots stopped");
