/** Dev probe: run one real start() and print the plan. Usage: npx tsx --env-file=.env.local scripts/probe.ts "request" [target] */
import { createProvider } from "../src/server/provider-config";
import { start } from "../src/engine/orchestrator";

const req = process.argv[2] ?? "Build me a website for my business";
const target = (process.argv[3] ?? "generic") as "generic";
const { id, provider: p, reason } = createProvider();
if (id === "mock") {
  console.error(`No real AI provider configured: ${reason ?? "SUBTEXT_PROVIDER=mock"}. Run with: npx tsx --env-file=.env.local scripts/probe.ts "request"`);
  process.exit(1);
}
console.log(`provider=${id} samples=${p.samples}`);
const t = Date.now();
const s = await start(req, target, p);
console.log(`\n${req}\n  family=${s.task.family} complexity=${s.task.complexity} stakes=${s.task.stakes} expertise=${s.task.expertise} (${Date.now() - t}ms)`);
for (const c of s.calls) console.log(`  call ${c.stage} ${c.model} ${c.ms}ms in=${c.inputTokens} out=${c.outputTokens}`);
for (const sl of s.slots) console.log(`  [${sl.status.padEnd(9)}] ${sl.decision?.padEnd(8)} ${sl.label}: ${sl.value ?? ""}  conf=${sl.confidence.toFixed(2)} net=${sl.score?.net.toFixed(3) ?? "-"}`);
console.log(`  stop=${JSON.stringify(s.stop)}`);
for (const q of s.pending) console.log(`  Q (${q.format}) ${q.text}\n     ${q.options.map((o) => o.label).join(" | ")}  [default: ${q.defaultLabel}]`);
