# quotaenforcer

Tiered storage budget manager for JavaScript: probe quota, allocate per-key budgets and survive `QuotaExceededError` with LRU eviction and tier-down writes. Zero dependencies.

## Why

Browser and Node storage backends (localStorage, IndexedDB wrappers, custom caches) fail late and ugly: you only discover you are over quota when a `QuotaExceededError` is thrown in the middle of a user action. `quotaenforcer` puts a deterministic budget layer in front of any adapter so you can:

- **Account per key** — know exactly how many serialized bytes each key costs (`usage().perKey`).
- **Pick a strategy** when the budget is full: `reject`, `lru-evict`, or `tier-down` to a slower fallback adapter.
- **Survive adapter quota errors** — `write()` catches `QuotaExceededError` from the adapter, applies the strategy, and retries once before giving up.
- **Probe capacity** up front with `probeQuota(adapter)`.

## Install

```bash
npm install quotaenforcer
```

Requires Node >= 18. Zero runtime dependencies, pure ESM.

## Quick Start

```js
import { createMemoryAdapter, createBudget, probeQuota } from "quotaenforcer";

const adapter = createMemoryAdapter({ capacityBytes: 64 * 1024 });
const budget = createBudget({
  adapter,
  maxBytes: 16 * 1024,
  strategy: "lru-evict", // or "reject" | "tier-down"
});

await budget.write("user:42", JSON.stringify({ name: "Ada" }));

const usage = budget.usage();
// { used: 28, max: 16384, perKey: { "user:42": 28 } }

const quota = await probeQuota(adapter);
// { usedBytes: 28, capacityBytes: 65536 }
```

Tier-down writes overflow to a fallback adapter instead of failing:

```js
import { createMemoryAdapter, createBudget } from "quotaenforcer";

const hot = createMemoryAdapter({ capacityBytes: 8 * 1024 });
const cold = createMemoryAdapter({ capacityBytes: 1024 * 1024 });
const budget = createBudget({
  adapter: hot,
  fallbackAdapter: cold,
  maxBytes: 4 * 1024,
  strategy: "tier-down",
});

await budget.write("big", "x".repeat(9000));
budget.usage().perKey.big; // { bytes: 9002, tier: "fallback" }
```

## API

| Export | Signature | Description |
| --- | --- | --- |
| `createMemoryAdapter` | `({capacityBytes?, name?}) -> adapter` | In-memory adapter. `set` rejects with a `QuotaExceededError`-like error when serialized size exceeds `capacityBytes`. |
| `createLocalStorageAdapter` | `({prefix?}) -> adapter \| null` | localStorage-backed adapter for browsers. Returns `null` when `typeof localStorage === "undefined"`. |
| `createBudget` | `({adapter, maxBytes, strategy?, fallbackAdapter?}) -> budget` | Budget manager. Strategies: `"reject"`, `"lru-evict"`, `"tier-down"`. |
| `budget.allocate` | `(key, bytes) -> {ok, tier?}` | Synchronous bookkeeping only — it updates the ledger but does **not** write to any adapter. Use `write` to store an actual value. Over-budget behaves per strategy (`reject` throws `BudgetExceededError`, `lru-evict` evicts least-recently-used keys, `tier-down` marks the key as fallback). |
| `budget.write` | `async (key, value) -> {ok, bytes, tier?}` | `sizeOf` accounting + `adapter.set`. Catches the adapter's `QuotaExceededError`, applies the strategy, and retries once; a second failure propagates. |
| `budget.get` | `async (key) -> value` | Reads from the tier the key lives in; refreshes LRU access order. |
| `budget.delete` | `async (key)` | Removes the key from both ledger and adapters. |
| `budget.touch` | `(key)` | Refreshes LRU access order without I/O. |
| `budget.usage` | `() -> {used, max, perKey}` | Deterministic output: `perKey` keys are sorted. Values are `{bytes, tier}` under `tier-down`, plain byte counts otherwise. |
| `probeQuota` | `async (adapter) -> {usedBytes, capacityBytes}` | Sums `sizeOf` over all keys; `capacityBytes` is `null` when the adapter does not declare one. |
| `BudgetExceededError` | `extends Error` | Thrown when an allocation cannot fit under the chosen strategy. |
| `QuotaExceededError` | `extends Error` | The built-in adapters reject with this error (`.name === "QuotaExceededError"`) when the backend is full. |

Adapter interface: `{ name, get(key), set(key, value) -> Promise, delete(key), keys(), sizeOf(value) }`. `set` must reject with an error whose `name` is `"QuotaExceededError"` when the backend is full.

## Design notes

**Size accounting.** `sizeOf` approximates the stored size as the UTF-8 byte length of the JSON serialization (`Buffer.byteLength(JSON.stringify(value), "utf8")`). This over-counts by the surrounding quotes/escapes but is deterministic and backend-agnostic — the same value always costs the same everywhere.

**LRU eviction.** The budget keeps an access-ordered list. `get`, `write`, `allocate` and `touch` all refresh the calling key's position; eviction always removes the least-recently-accessed key first (never the key currently being written). Under `lru-evict`, an allocation that can never fit (larger than `maxBytes`) throws immediately.

**Tier-down.** When `used + bytes > maxBytes` (or the primary adapter itself throws `QuotaExceededError`), the write goes to `fallbackAdapter` and the ledger marks the key `tier: "fallback"`. Reads and deletes transparently hit the right tier. Without a fallback adapter, overflow throws `BudgetExceededError`.

**QuotaExceededError retry.** `write()` treats adapter quota errors as a signal, not a failure: it applies the configured strategy (evict / tier down), then retries the write exactly once. If the retry also fails, the original error propagates.

**Determinism.** `usage()` sorts `perKey` keys, so output is stable across calls and suitable for golden tests and diffing.

## CLI

```bash
node bin/quotaenforcer.js
```

Runs an offline demo that writes a scripted workload through all three strategies against the built-in memory adapter and prints a human-readable usage table per strategy. No network access.

## License

MIT — see [LICENSE](./LICENSE).
