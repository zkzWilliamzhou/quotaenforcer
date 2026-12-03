// quotaenforcer — Tiered storage budget manager for JS. Zero dependencies.

/** Base error for this package's budget-level failures. */
export class BudgetExceededError extends Error {
  constructor(message = "Budget exceeded") {
    super(message);
    this.name = "BudgetExceededError";
  }
}

/** QuotaExceededError-like error used by adapters when capacity is full. */
export class QuotaExceededError extends Error {
  constructor(message = "Quota exceeded") {
    super(message);
    this.name = "QuotaExceededError";
  }
}

/** Approximate serialized size of a value in UTF-8 bytes. */
function serializedByteLength(value) {
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    // Circular, BigInt or otherwise unserializable: signal via Infinity so the
    // accounting layer can refuse the write instead of under-counting.
    return Infinity;
  }
  // JSON.stringify returns undefined for Symbol, function and undefined values.
  if (serialized === undefined) return Infinity;
  return Buffer.byteLength(serialized, "utf8");
}

/**
 * In-memory adapter implementing the adapter interface.
 * set() rejects with a QuotaExceededError-like error when capacityBytes is exceeded.
 */
export function createMemoryAdapter({ capacityBytes = null, name = "memory" } = {}) {
  const store = new Map();

  return {
    name,
    capacityBytes: capacityBytes === undefined || capacityBytes === Infinity ? null : capacityBytes,

    async get(key) {
      return store.has(key) ? store.get(key) : undefined;
    },

    async set(key, value) {
      const incoming = serializedByteLength(value);
      const current = store.has(key) ? serializedByteLength(store.get(key)) : 0;
      if (capacityBytes !== null && usedBytes(store) - current + incoming > capacityBytes) {
        throw new QuotaExceededError(
          `memory adapter capacity ${capacityBytes} bytes exceeded (needed ${incoming} bytes)`
        );
      }
      store.set(key, value);
    },

    async delete(key) {
      store.delete(key);
    },

    keys() {
      return Array.from(store.keys());
    },

    sizeOf(value) {
      return serializedByteLength(value);
    },
  };
}

function usedBytes(store) {
  let total = 0;
  for (const value of store.values()) total += serializedByteLength(value);
  return total;
}

/**
 * localStorage-backed adapter for browsers. Returns null when localStorage
 * is not available (e.g. plain Node), so callers can feature-detect safely.
 */
export function createLocalStorageAdapter({ prefix = "quotaenforcer:" } = {}) {
  if (typeof localStorage === "undefined") return null;

  return {
    name: "local-storage",

    async get(key) {
      const raw = localStorage.getItem(prefix + key);
      if (raw === null) return undefined;
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    },

    async set(key, value) {
      const serialized = JSON.stringify(value);
      // localStorage throws a QuotaExceededError-like exception synchronously;
      // normalize it into a rejected promise with a stable error name.
      try {
        localStorage.setItem(prefix + key, serialized);
      } catch (err) {
        const wrapped = new QuotaExceededError(
          `localStorage quota exceeded for key "${key}": ${err && err.message}`
        );
        throw wrapped;
      }
    },

    async delete(key) {
      localStorage.removeItem(prefix + key);
    },

    keys() {
      const out = [];
      for (let i = 0; i < localStorage.length; i++) {
        const fullKey = localStorage.key(i);
        if (fullKey !== null && fullKey.startsWith(prefix)) {
          out.push(fullKey.slice(prefix.length));
        }
      }
      return out.sort();
    },

    sizeOf(value) {
      return serializedByteLength(value);
    },
  };
}

const ADAPTER_REQUIRED_METHODS = ["get", "set", "delete", "keys", "sizeOf"];

/** Validate that adapter implements the full adapter interface. */
function validateAdapter(adapter, fnName) {
  if (!adapter || typeof adapter !== "object") {
    throw new TypeError(`${fnName}: adapter object is required`);
  }
  for (const method of ADAPTER_REQUIRED_METHODS) {
    if (typeof adapter[method] !== "function") {
      throw new TypeError(`${fnName}: adapter missing ${method}`);
    }
  }
}

/**
 * Probe an adapter's current usage and capacity.
 * Returns { usedBytes, capacityBytes }; capacityBytes is null when unknown.
 */
export async function probeQuota(adapter) {
  validateAdapter(adapter, "probeQuota");
  let usedBytes = 0;
  for (const key of adapter.keys()) {
    const value = await adapter.get(key);
    usedBytes += adapter.sizeOf(value);
  }
  return {
    usedBytes,
    capacityBytes: adapter.capacityBytes !== undefined ? adapter.capacityBytes : null,
  };
}

const STRATEGIES = ["reject", "lru-evict", "tier-down"];

/**
 * Tiered storage budget manager.
 *
 * strategy:
 *  - "reject":     over-budget allocations throw BudgetExceededError
 *  - "lru-evict":  least-recently-used keys are evicted until the write fits
 *  - "tier-down":  keys beyond maxBytes (or rejected by the primary adapter)
 *                  are written to fallbackAdapter instead
 */
export function createBudget({
  adapter,
  maxBytes,
  strategy = "reject",
  fallbackAdapter = null,
} = {}) {
  validateAdapter(adapter, "createBudget");
  if (!STRATEGIES.includes(strategy)) {
    throw new TypeError(`createBudget: unknown strategy "${strategy}"`);
  }
  if (strategy === "tier-down" && !fallbackAdapter) {
    // Allowed to construct lazily-failing: writes that need the fallback throw.
  }

  // key -> { bytes, tier: "primary" | "fallback" } for tier-down, else { bytes }
  const ledger = new Map();
  // LRU access order: least-recently-used first.
  const accessOrder = [];

  function touchAccess(key) {
    const idx = accessOrder.indexOf(key);
    if (idx !== -1) accessOrder.splice(idx, 1);
    accessOrder.push(key);
  }

  function removeAccess(key) {
    const idx = accessOrder.indexOf(key);
    if (idx !== -1) accessOrder.splice(idx, 1);
  }

  function used() {
    let total = 0;
    for (const entry of ledger.values()) total += entry.bytes;
    return total;
  }

  function recordLedger(key, bytes, tier) {
    ledger.set(key, strategy === "tier-down" ? { bytes, tier } : { bytes });
  }

  function evictOldest(excludeKey) {
    for (const candidate of accessOrder) {
      if (candidate !== excludeKey) {
        const entry = ledger.get(candidate);
        ledger.delete(candidate);
        removeAccess(candidate);
        // Keep the underlying adapters consistent with the ledger.
        adapter.delete(candidate);
        if (entry && entry.tier === "fallback" && fallbackAdapter) {
          fallbackAdapter.delete(candidate);
        }
        return entry ? entry.bytes : 0;
      }
    }
    return null;
  }

  function allocate(key, bytes) {
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
      throw new TypeError("allocate: bytes must be a non-negative finite number");
    }

    if (strategy === "reject") {
      if (used() + bytes > maxBytes) {
        throw new BudgetExceededError(
          `allocate "${key}" (${bytes} bytes) exceeds budget ${maxBytes} (used ${used()})`
        );
      }
      recordLedger(key, bytes);
      touchAccess(key);
      return { ok: true };
    }

    if (strategy === "lru-evict") {
      if (bytes > maxBytes) {
        throw new BudgetExceededError(
          `allocate "${key}" (${bytes} bytes) can never fit budget ${maxBytes}`
        );
      }
      while (used() + bytes > maxBytes) {
        const freed = evictOldest(key);
        if (freed === null) {
          throw new BudgetExceededError(
            `allocate "${key}" (${bytes} bytes) exceeds budget ${maxBytes} and nothing left to evict`
          );
        }
      }
      recordLedger(key, bytes);
      touchAccess(key);
      return { ok: true };
    }

    // tier-down
    if (used() + bytes <= maxBytes) {
      recordLedger(key, bytes, "primary");
    } else {
      if (!fallbackAdapter) {
        throw new BudgetExceededError(
          `allocate "${key}" (${bytes} bytes) exceeds budget ${maxBytes} and no fallbackAdapter configured`
        );
      }
      recordLedger(key, bytes, "fallback");
    }
    touchAccess(key);
    return { ok: true, tier: ledger.get(key).tier };
  }

  function dropLedger(key) {
    ledger.delete(key);
    removeAccess(key);
  }

  async function writePrimary(key, value, targetAdapter) {
    const size = adapter.sizeOf(value);
    await targetAdapter.set(key, value);
    return size;
  }

  async function write(key, value) {
    const size = adapter.sizeOf(value);
    if (!Number.isFinite(size)) {
      throw new BudgetExceededError(
        `write "${key}": value is unserializable (circular reference, BigInt or Symbol); refused before any adapter write`
      );
    }
    const previous = ledger.get(key);
    const previousBytes = previous ? previous.bytes : 0;

    if (strategy === "reject") {
      if (used() - previousBytes + size > maxBytes) {
        throw new BudgetExceededError(
          `write "${key}" (${size} bytes) exceeds budget ${maxBytes} (used ${used()})`
        );
      }
      try {
        await adapter.set(key, value);
      } catch (err) {
        if (!isQuotaExceededError(err)) throw err;
        // Strategy handling for reject: nothing to shed — retry once, then surface.
        await adapter.set(key, value);
      }
      recordLedger(key, size);
      touchAccess(key);
      return { ok: true, bytes: size };
    }

    if (strategy === "lru-evict") {
      if (size > maxBytes) {
        throw new BudgetExceededError(
          `write "${key}" (${size} bytes) can never fit budget ${maxBytes}`
        );
      }
      while (used() - previousBytes + size > maxBytes) {
        const freed = evictOldest(key);
        if (freed === null) break;
      }
      try {
        await adapter.set(key, value);
      } catch (err) {
        if (!isQuotaExceededError(err)) throw err;
        // Adapter capacity hit: evict other keys from the adapter and retry once.
        while (true) {
          const freed = evictOldest(key);
          if (freed === null) break;
          // Stop early once the ledger says it should fit.
          if (used() + size <= maxBytes) break;
        }
        await adapter.set(key, value); // second attempt; may throw
      }
      recordLedger(key, size);
      touchAccess(key);
      return { ok: true, bytes: size };
    }

    // tier-down
    const fitsBudget = used() - previousBytes + size <= maxBytes;
    const target = fitsBudget ? adapter : fallbackAdapter;
    const tier = fitsBudget ? "primary" : "fallback";
    // Previous tier of this key (if any); when it differs we must clean up
    // the stale value in the other tier after a successful write.
    const previousTier = previous ? previous.tier : undefined;

    if (!target) {
      if (fitsBudget) {
        // No fallback but fits: attempt primary; a QuotaExceededError there is fatal.
        try {
          await adapter.set(key, value);
        } catch (err) {
          if (!isQuotaExceededError(err)) throw err;
          await adapter.set(key, value); // retry once, then surface
        }
        recordLedger(key, size, "primary");
        touchAccess(key);
        return { ok: true, bytes: size, tier: "primary" };
      }
      throw new BudgetExceededError(
        `write "${key}" (${size} bytes) exceeds budget ${maxBytes} and no fallbackAdapter configured`
      );
    }

    try {
      await target.set(key, value);
    } catch (err) {
      if (!isQuotaExceededError(err)) throw err;
      // If the primary rejected us, tier down when possible; otherwise retry once.
      if (target === adapter && fallbackAdapter) {
        await fallbackAdapter.set(key, value);
        recordLedger(key, size, "fallback");
        // Migration primary -> fallback: clear the stale primary value.
        if (previousTier && previousTier !== "fallback") {
          await adapter.delete(key);
        }
        touchAccess(key);
        return { ok: true, bytes: size, tier: "fallback" };
      }
      await target.set(key, value); // second attempt; may throw
    }
    recordLedger(key, size, tier);
    // Tier migration: remove the stale value left in the other tier so it
    // cannot permanently ghost-occupy adapter capacity.
    if (previousTier && previousTier !== tier) {
      if (tier === "primary") {
        await fallbackAdapter.delete(key);
      } else {
        await adapter.delete(key);
      }
    }
    touchAccess(key);
    return { ok: true, bytes: size, tier };
  }

  async function get(key) {
    const entry = ledger.get(key);
    touchAccess(key);
    if (entry && entry.tier === "fallback" && fallbackAdapter) {
      return fallbackAdapter.get(key);
    }
    return adapter.get(key);
  }

  async function del(key) {
    const entry = ledger.get(key);
    ledger.delete(key);
    removeAccess(key);
    // Delete from both tiers: idempotent, clears any stale leftovers from
    // a previous tier migration.
    await adapter.delete(key);
    if (fallbackAdapter) {
      await fallbackAdapter.delete(key);
    }
    return entry;
  }

  function usage() {
    const perKey = {};
    // Normalize every key to a stable string: Symbol keys keep their
    // String() form, plain keys use String(key). Keys whose toString()
    // throws fall back to Object.prototype.toString.call.
    const entries = Array.from(ledger.keys()).map((key) => {
      let label;
      try {
        label = String(key);
      } catch {
        label = Object.prototype.toString.call(key);
      }
      return { key, label };
    });
    entries.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
    let total = 0;
    for (const { key, label } of entries) {
      const entry = ledger.get(key);
      perKey[label] = strategy === "tier-down" ? { bytes: entry.bytes, tier: entry.tier } : entry.bytes;
      total += entry.bytes;
    }
    return { used: total, max: maxBytes, perKey };
  }

  return {
    strategy,
    allocate,
    write,
    get,
    delete: del,
    usage,
    touch: touchAccess,
  };
}

function isQuotaExceededError(err) {
  return err && err.name === "QuotaExceededError";
}
