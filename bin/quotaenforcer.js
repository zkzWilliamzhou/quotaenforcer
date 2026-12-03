#!/usr/bin/env node
// quotaenforcer CLI — offline demo of budget strategies over the built-in
// in-memory adapter. No network access, no side effects.

import {
  createMemoryAdapter,
  createBudget,
  BudgetExceededError,
} from "../src/index.js";

function pad(str, len) {
  str = String(str);
  return str.length >= len ? str : str + " ".repeat(len - str.length);
}

function renderUsageTable(budget, title) {
  const usage = budget.usage();
  const lines = [];
  lines.push(`  ${title}`);
  lines.push(`  ${pad("key", 15)}${pad("bytes", 8)}${pad("tier", 10)}bar`);
  lines.push(`  ${"-".repeat(58)}`);
  for (const [key, entry] of Object.entries(usage.perKey)) {
    const bytes = typeof entry === "number" ? entry : entry.bytes;
    const tier = typeof entry === "object" && entry.tier ? entry.tier : "primary";
    const ratio = usage.max > 0 ? bytes / usage.max : 0;
    const bar = "#".repeat(Math.max(1, Math.round(ratio * 24)));
    lines.push(`  ${pad(key, 15)}${pad(bytes, 8)}${pad(tier, 10)}${bar}`);
  }
  lines.push(`  ${"-".repeat(58)}`);
  lines.push(`  used ${usage.used} / max ${usage.max} bytes, ${Object.keys(usage.perKey).length} keys`);
  return lines.join("\n");
}

async function runStrategyDemo({ strategy, fallbackAdapter }) {
  const adapter = createMemoryAdapter({ capacityBytes: 64 });
  const budget = createBudget({
    adapter,
    maxBytes: 40,
    strategy,
    fallbackAdapter,
  });

  const log = [];
  log.push(`strategy = "${strategy}"  (adapter capacity 64 bytes, budget maxBytes 40)`);
  log.push("");

  const writes = [
    ["session:alice", "A".repeat(8)],
    ["session:bob", "B".repeat(8)],
    ["session:carol", "C".repeat(8)],
    ["session:dave", "D".repeat(8)], // pushes over budget -> strategy kicks in
    ["session:eve", "E".repeat(12)],  // larger value -> more pressure
  ];

  for (const [key, value] of writes) {
    try {
      const result = await budget.write(key, value);
      const tier = result && result.tier ? ` [tier=${result.tier}]` : "";
      log.push(`write ${pad(key, 15)} (${value.length} bytes) -> ok${tier}`);
    } catch (err) {
      if (err instanceof BudgetExceededError || err.name === "BudgetExceededError") {
        log.push(`write ${pad(key, 15)} (${value.length} bytes) -> BudgetExceededError`);
      } else if (err.name === "QuotaExceededError") {
        log.push(`write ${pad(key, 15)} (${value.length} bytes) -> QuotaExceededError`);
      } else {
        log.push(`write ${pad(key, 15)} (${value.length} bytes) -> ${err.name}: ${err.message}`);
      }
    }
  }

  // Refresh access order to demonstrate LRU semantics deterministically.
  await budget.get("session:alice");

  log.push("");
  log.push(renderUsageTable(budget, `final usage (${strategy}):`));
  log.push("");
  log.push(`primary adapter keys:    ${JSON.stringify(adapter.keys())}`);
  if (fallbackAdapter) {
    log.push(`fallback adapter keys:   ${JSON.stringify(fallbackAdapter.keys())}`);
  }
  return log;
}

export async function runDemo() {
  const lines = [];
  lines.push("quotaenforcer demo — storage budget strategies over in-memory adapters");
  lines.push("======================================================================");
  lines.push("");

  lines.push(...await runStrategyDemo({ strategy: "reject" }));
  lines.push("");
  lines.push("-".repeat(70));
  lines.push("");

  lines.push(...await runStrategyDemo({ strategy: "lru-evict" }));
  lines.push("");
  lines.push("-".repeat(70));
  lines.push("");

  const fallbackAdapter = createMemoryAdapter({ capacityBytes: 128 });
  lines.push(...await runStrategyDemo({ strategy: "tier-down", fallbackAdapter }));

  return lines.join("\n");
}

async function main() {
  process.stdout.write((await runDemo()) + "\n");
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) {
  main();
}
