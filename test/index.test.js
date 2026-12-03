import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  createMemoryAdapter,
  createBudget,
  probeQuota,
  BudgetExceededError,
  createLocalStorageAdapter,
} from "../src/index.js";

// ---------- helpers ----------

// sizeOf 近似：UTF-8 序列化长度（与实现一致的约定：key 不计，value 计序列化字节数）
function expectBytes(n) {
  return { __bytes: n, toJSON() { return { __bytes: this.__bytes }; } };
}

async function eventually(promise) {
  return promise;
}

// ---------- createMemoryAdapter ----------

describe("createMemoryAdapter", () => {
  test("name 默认为 memory", () => {
    const a = createMemoryAdapter({ capacityBytes: 100 });
    assert.equal(a.name, "memory");
  });

  test("sizeOf 使用 UTF-8 字节数", () => {
    const a = createMemoryAdapter({ capacityBytes: 1000 });
    assert.equal(a.sizeOf("hello"), Buffer.byteLength(JSON.stringify("hello"), "utf8"));
    assert.equal(a.sizeOf("中文"), Buffer.byteLength(JSON.stringify("中文"), "utf8"));
  });

  test("set/get/delete/keys 基本行为", async () => {
    const a = createMemoryAdapter({ capacityBytes: 1000 });
    await a.set("k1", "v1");
    await a.set("k2", { x: 1 });
    assert.equal(await a.get("k1"), "v1");
    assert.deepEqual(await a.get("k2"), { x: 1 });
    assert.deepEqual(a.keys().sort(), ["k1", "k2"]);
    await a.delete("k1");
    assert.deepEqual(a.keys(), ["k2"]);
    assert.equal(await a.get("k1"), undefined);
  });

  test("超容量 set reject QuotaExceededError-like", async () => {
    const a = createMemoryAdapter({ capacityBytes: 10 });
    await assert.rejects(
      () => a.set("big", "aaaaaaaaaaaaaaaaaaaa"), // 22 bytes serialized
      (err) => err.name === "QuotaExceededError"
    );
  });

  test("容量边界：恰好等于 capacityBytes 可以写入", async () => {
    const v = "abc"; // JSON.stringify -> '"abc"' = 5 bytes
    const a = createMemoryAdapter({ capacityBytes: 5 });
    await a.set("k", v);
    assert.equal(await a.get("k"), "abc");
  });
});

// ---------- probeQuota ----------

describe("probeQuota", () => {
  test("返回 usedBytes 和 capacityBytes", async () => {
    const a = createMemoryAdapter({ capacityBytes: 100 });
    await a.set("k", "value!"); // '"value!"' = 8 bytes
    const q = await probeQuota(a);
    assert.equal(q.capacityBytes, 100);
    assert.equal(q.usedBytes, 8);
  });

  test("对无 capacityBytes 的 adapter 返回 null 容量", async () => {
    const a = createMemoryAdapter({});
    const q = await probeQuota(a);
    assert.equal(q.capacityBytes, null);
  });
});

// ---------- createBudget: reject 策略 ----------

describe("createBudget strategy=reject", () => {
  test("allocate 超额抛 BudgetExceededError", () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 100, strategy: "reject" });
    budget.allocate("k1", 50);
    assert.throws(() => budget.allocate("k2", 60), BudgetExceededError);
  });

  test("allocate 边界内成功，usage 记账", () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 100, strategy: "reject" });
    budget.allocate("k1", 50);
    budget.allocate("k2", 50);
    const u = budget.usage();
    assert.equal(u.used, 100);
    assert.equal(u.max, 100);
    assert.deepEqual(u.perKey, { k1: 50, k2: 50 });
  });

  test("write 超过 maxBytes 时 adapter.set 不会被调用且抛 BudgetExceededError", async () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 10, strategy: "reject" });
    await assert.rejects(() => budget.write("k", "12-byte-str"), BudgetExceededError);
    assert.deepEqual(adapter.keys(), []);
  });

  test("write 成功：记账 + set 落盘", async () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 100, strategy: "reject" });
    await budget.write("k", "hello");
    assert.equal(await adapter.get("k"), "hello");
    assert.equal(budget.usage().perKey.k, adapter.sizeOf("hello"));
  });

  test("delete 释放记账", async () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 100, strategy: "reject" });
    await budget.write("k", "hello");
    await budget.delete("k");
    assert.equal(budget.usage().used, 0);
    assert.deepEqual(budget.usage().perKey, {});
  });
});

// ---------- createBudget: lru-evict 策略 ----------

describe("createBudget strategy=lru-evict", () => {
  test("allocate 超额时驱逐最久未访问的 key", () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 100, strategy: "lru-evict" });
    budget.allocate("a", 30);
    budget.allocate("b", 30);
    budget.allocate("c", 30);
    // 访问序（旧->新）: a, b, c；touch a 后: b, c, a
    budget.touch("a");
    // 再 allocate 40：90+40=130>100，驱逐最旧的 b
    budget.allocate("d", 40);
    const perKey = budget.usage().perKey;
    assert.ok(!("b" in perKey), "最久未访问的 b 应被驱逐");
    assert.deepEqual(Object.keys(perKey).sort(), ["a", "c", "d"]);
  });

  test("LRU 驱逐顺序依赖 get/write 刷新访问序", async () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 60, strategy: "lru-evict" });
    await budget.write("a", "aaaa"); // 6 bytes
    await budget.write("b", "bbbb");
    await budget.write("c", "cccc"); // 访问序（旧->新）: a, b, c
    // 访问 a、b 刷新 -> 访问序变为 c, a, b
    await budget.get("a");
    await budget.get("b");
    // 写 50 bytes：used 18 -> 需要驱逐。最旧的 c 先被驱逐（6），仍 62>60，再驱逐 a（6）-> 56<=60
    await budget.write("d", "x".repeat(48)); // 50 bytes serialized
    // c 和 a 被驱逐，b 因最近被访问而保留
    assert.equal(await adapter.get("c"), undefined);
    assert.equal(await adapter.get("a"), undefined);
    assert.equal(await adapter.get("b"), "bbbb");
    assert.deepEqual(Object.keys(budget.usage().perKey).sort(), ["b", "d"]);
  });

  test("驱逐到无法容纳时抛 BudgetExceededError", () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 100, strategy: "lru-evict" });
    // 单个 key 超过 maxBytes：驱逐任何 key 都无法容纳
    assert.throws(() => budget.allocate("big", 150), BudgetExceededError);
    assert.deepEqual(budget.usage().perKey, {});
  });

  test("不驱逐新写入的 key 本身", () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 100, strategy: "lru-evict" });
    budget.allocate("a", 10);
    budget.allocate("b", 10);
    budget.allocate("c", 85); // 需要腾出 15：驱逐 a（10）不够，驱逐 b 后 a 剩 10+85=95 > 100？10+10-20=0 + 85 = 85 ok
    const perKey = budget.usage().perKey;
    assert.ok("c" in perKey);
  });

  test("write 捕获 adapter QuotaExceededError 后 LRU 驱逐重试成功", async () => {
    const adapter = createMemoryAdapter({ capacityBytes: 20 });
    const budget = createBudget({ adapter, maxBytes: 1000, strategy: "lru-evict" });
    await budget.write("a", "aaaa"); // 6
    await budget.write("b", "bbbb"); // 6 -> 12
    // 写 c (10 bytes) -> 总 22 > 20：adapter 抛 QEE -> 驱逐 a -> 重试成功
    await budget.write("c", "cc".repeat(4)); // '"cccccccc"' = 10 bytes
    assert.equal(await adapter.get("c"), "cccccccc");
    assert.equal(await adapter.get("a"), undefined);
  });
});

// ---------- createBudget: tier-down 策略 ----------

describe("createBudget strategy=tier-down", () => {
  test("maxBytes 内写主 adapter", async () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const fallback = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 100, strategy: "tier-down", fallbackAdapter: fallback });
    await budget.write("a", "hello");
    assert.equal(await adapter.get("a"), "hello");
    assert.deepEqual(fallback.keys(), []);
    assert.equal(budget.usage().perKey.a.tier, "primary");
  });

  test("超出 maxBytes 写 fallbackAdapter 并标记 tier", async () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const fallback = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 10, strategy: "tier-down", fallbackAdapter: fallback });
    await budget.write("a", "small"); // 7 bytes -> primary
    await budget.write("b", "way-too-big-value"); // 19 -> fallback
    assert.equal(await adapter.get("b"), undefined);
    assert.equal(await fallback.get("b"), "way-too-big-value");
    const perKey = budget.usage().perKey;
    assert.equal(perKey.a.tier, "primary");
    assert.equal(perKey.b.tier, "fallback");
  });

  test("tier-down 主 adapter 容量不足时也 fallback", async () => {
    const adapter = createMemoryAdapter({ capacityBytes: 10 });
    const fallback = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 1000, strategy: "tier-down", fallbackAdapter: fallback });
    await budget.write("big", "x".repeat(50));
    assert.equal(await adapter.get("big"), undefined);
    assert.equal(await fallback.get("big"), "x".repeat(50));
  });

  test("tier-down 无 fallbackAdapter 且超额抛 BudgetExceededError", async () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 5, strategy: "tier-down" });
    await assert.rejects(() => budget.write("a", "too-big"), BudgetExceededError);
  });

  test("usage().perKey 含 tier 标记且 used 汇总两个 tier", async () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const fallback = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 10, strategy: "tier-down", fallbackAdapter: fallback });
    await budget.write("a", "small");
    await budget.write("b", "way-too-big-value");
    const u = budget.usage();
    assert.equal(u.used, adapter.sizeOf("small") + fallback.sizeOf("way-too-big-value"));
  });
});

// ---------- QuotaExceededError 重试 ----------

describe("write QuotaExceededError retry", () => {
  test("二次仍失败才抛 QuotaExceededError", async () => {
    const adapter = createMemoryAdapter({ capacityBytes: 5 });
    const budget = createBudget({ adapter, maxBytes: 1000, strategy: "reject" });
    // '"too-big-value"' 15 bytes > 5 容量，reject 策略下 maxBytes 不拦 -> adapter 抛 QEE
    await assert.rejects(
      () => budget.write("k", "too-big-value"),
      (err) => err.name === "QuotaExceededError"
    );
  });

  test("retry 后成功（reject 策略先 delete 旧 key 再重试）", async () => {
    const adapter = createMemoryAdapter({ capacityBytes: 30 });
    const budget = createBudget({ adapter, maxBytes: 1000, strategy: "reject" });
    await budget.write("k", "short");       // 7 bytes
    // 更新为更大值：11 bytes，总 used 7 + 11 = 18 < 30 ok
    await budget.write("k", "a-bit-long"); // '"a-bit-long"' = 12 bytes
    assert.equal(await adapter.get("k"), "a-bit-long");
    assert.equal(budget.usage().perKey.k, 12);
  });
});

// ---------- usage 确定性 ----------

describe("usage determinism", () => {
  test("perKey 键序稳定（插入序或排序序，多次调用一致）", () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 1000, strategy: "reject" });
    budget.allocate("zebra", 1);
    budget.allocate("apple", 2);
    budget.allocate("mango", 3);
    const u1 = budget.usage();
    const u2 = budget.usage();
    assert.deepEqual(Object.keys(u1.perKey), Object.keys(u2.perKey));
    // 规格要求键序稳定（排序）
    assert.deepEqual(Object.keys(u1.perKey), ["apple", "mango", "zebra"]);
  });
});

// ---------- 不可序列化值（循环引用 / BigInt / Symbol）----------

describe("unserializable values", () => {
  test("write 循环引用抛 BudgetExceededError 且 usage 不变、不落盘", async () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 100, strategy: "reject" });
    const before = budget.usage();
    const cyc = {};
    cyc.self = cyc;
    await assert.rejects(() => budget.write("k", cyc), (err) => {
      assert.ok(err instanceof BudgetExceededError);
      assert.match(err.message, /unserializable/);
      return true;
    });
    // usage 不变
    const after = budget.usage();
    assert.deepEqual(after, before);
    // adapter.set 未被调用
    assert.deepEqual(adapter.keys(), []);
  });

  test("write BigInt 值抛 BudgetExceededError", async () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 100, strategy: "reject" });
    await assert.rejects(
      () => budget.write("k", 10n),
      (err) => err instanceof BudgetExceededError && /unserializable/.test(err.message)
    );
    assert.deepEqual(adapter.keys(), []);
  });

  test("write Symbol 值抛 BudgetExceededError", async () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 100, strategy: "reject" });
    await assert.rejects(
      () => budget.write("k", Symbol("s")),
      (err) => err instanceof BudgetExceededError && /unserializable/.test(err.message)
    );
    assert.deepEqual(adapter.keys(), []);
  });

  test("sizeOf 对循环引用返回 Infinity", () => {
    const a = createMemoryAdapter({ capacityBytes: 1000 });
    const cyc = {};
    cyc.self = cyc;
    assert.equal(a.sizeOf(cyc), Infinity);
  });

  test("allocate 无限 bytes 抛错（Infinity 记账层拒绝）", () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 100, strategy: "reject" });
    assert.throws(() => budget.allocate("k", Infinity), TypeError);
  });
});

// ---------- usage 键稳定性（非字符串 key）----------

describe("usage key stability", () => {
  test("数字 key：usage 输出稳定且 perKey 覆盖全部 key", () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 1000, strategy: "reject" });
    budget.allocate(10, 1);
    budget.allocate(2, 2);
    const u1 = budget.usage();
    const u2 = budget.usage();
    assert.deepEqual(Object.keys(u1.perKey), Object.keys(u2.perKey));
    assert.deepEqual(Object.keys(u1.perKey), ["2", "10"]);
    assert.equal(u1.perKey["10"], 1);
    assert.equal(u1.perKey["2"], 2);
  });

  test("Symbol key：perKey 覆盖全部 key 且 used 与 perKey 一致", () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 1000, strategy: "reject" });
    const s = Symbol("sym");
    budget.allocate(s, 5);
    const u = budget.usage();
    assert.deepEqual(Object.keys(u.perKey), ["Symbol(sym)"]);
    assert.equal(u.perKey["Symbol(sym)"], 5);
    assert.equal(u.used, 5);
  });

  test("带 throwing toString 的对象 key 不崩溃，排序回退稳定", () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 1000, strategy: "reject" });
    const evil = {};
    Object.defineProperty(evil, "toString", {
      value() { throw new Error("boom"); },
    });
    assert.doesNotThrow(() => budget.allocate(evil, 3));
    const u = budget.usage();
    assert.equal(Object.keys(u.perKey).length, 1);
    assert.equal(u.used, 3);
  });

  test("混合 key 类型下多次调用稳定且覆盖全部 key", () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 1000, strategy: "reject" });
    budget.allocate("b", 1);
    budget.allocate(7, 2);
    budget.allocate(Symbol("a"), 3);
    const u1 = budget.usage();
    const u2 = budget.usage();
    assert.deepEqual(Object.keys(u1.perKey), Object.keys(u2.perKey));
    assert.deepEqual(Object.keys(u1.perKey).sort(), ["7", "Symbol(a)", "b"]);
    assert.equal(u1.used, 6);
    assert.equal(Object.keys(u1.perKey).length, 3);
  });
});

// ---------- adapter 接口校验 ----------

describe("adapter validation", () => {
  function makeAdapterWithout(method) {
    const a = createMemoryAdapter({ capacityBytes: 1000 });
    const partial = { ...a };
    delete partial[method];
    return partial;
  }

  for (const method of ["get", "set", "delete", "keys", "sizeOf"]) {
    test(`createBudget 缺 ${method} 的 adapter 抛 TypeError 且 message 指明方法名`, () => {
      const adapter = makeAdapterWithout(method);
      assert.throws(
        () => createBudget({ adapter, maxBytes: 100 }),
        (err) => err instanceof TypeError && err.message.includes(method)
      );
    });

    test(`probeQuota 缺 ${method} 的 adapter 抛 TypeError 且 message 指明方法名`, async () => {
      const adapter = makeAdapterWithout(method);
      await assert.rejects(
        () => probeQuota(adapter),
        (err) => err instanceof TypeError && err.message.includes(method)
      );
    });
  }

  test("createBudget 缺整个 adapter 抛 TypeError", () => {
    assert.throws(() => createBudget({ maxBytes: 100 }), TypeError);
  });

  test("非 function 类型的成员抛 TypeError", () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    adapter.set = "not-a-function";
    assert.throws(
      () => createBudget({ adapter, maxBytes: 100 }),
      (err) => err instanceof TypeError && err.message.includes("set")
    );
  });

  test("name 允许缺省：无 name 的完整 adapter 可用", () => {
    const a = createMemoryAdapter({ capacityBytes: 1000 });
    const noName = { get: a.get, set: a.set, delete: a.delete, keys: a.keys, sizeOf: a.sizeOf };
    assert.doesNotThrow(() => createBudget({ adapter: noName, maxBytes: 100 }));
    assert.doesNotThrow(() => probeQuota(noName));
  });
});

// ---------- tier-down 层间迁移清理 ----------

describe("tier-down migration cleanup", () => {
  test("fallback → primary 迁移后 fallback 无残留", async () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const fallback = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 10, strategy: "tier-down", fallbackAdapter: fallback });
    await budget.write("x", "way-too-big-value"); // 19 bytes -> fallback
    assert.equal(await fallback.get("x"), "way-too-big-value");
    await budget.write("x", "small"); // 7 bytes -> fits primary
    assert.equal(await adapter.get("x"), "small");
    assert.equal(await fallback.get("x"), undefined, "fallback 旧值应被清理");
    assert.deepEqual(fallback.keys(), []);
    assert.equal(budget.usage().perKey.x.tier, "primary");
  });

  test("primary → fallback 迁移后 primary 无残留", async () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const fallback = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 10, strategy: "tier-down", fallbackAdapter: fallback });
    await budget.write("x", "small"); // 7 bytes -> primary
    assert.equal(await adapter.get("x"), "small");
    await budget.write("x", "way-too-big-value"); // 19 bytes -> fallback
    assert.equal(await fallback.get("x"), "way-too-big-value");
    assert.equal(await adapter.get("x"), undefined, "primary 旧值应被清理");
    assert.deepEqual(adapter.keys(), []);
    assert.equal(budget.usage().perKey.x.tier, "fallback");
  });

  test("delete 后两层皆空（幂等）", async () => {
    const adapter = createMemoryAdapter({ capacityBytes: 1000 });
    const fallback = createMemoryAdapter({ capacityBytes: 1000 });
    const budget = createBudget({ adapter, maxBytes: 10, strategy: "tier-down", fallbackAdapter: fallback });
    await budget.write("x", "way-too-big-value"); // fallback
    await budget.delete("x");
    assert.equal(await adapter.get("x"), undefined);
    assert.equal(await fallback.get("x"), undefined);
    assert.deepEqual(adapter.keys(), []);
    assert.deepEqual(fallback.keys(), []);
    assert.equal(budget.usage().used, 0);
    // 重复 delete 幂等
    await assert.doesNotReject(() => budget.delete("x"));
  });
});

// ---------- createLocalStorageAdapter ----------

describe("localStorage adapter (fake global)", () => {
  let originalLocalStorage;

  beforeEach(() => {
    originalLocalStorage = globalThis.localStorage;
  });

  afterEach(() => {
    if (originalLocalStorage === undefined) {
      delete globalThis.localStorage;
    } else {
      globalThis.localStorage = originalLocalStorage;
    }
  });

  function makeFakeLocalStorage(quotaBytes) {
    const store = new Map();
    return {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem(k, v) {
        const newBytes = Buffer.byteLength(String(k) + String(v), "utf8");
        let used = 0;
        for (const [ek, ev] of store) {
          if (ek !== k) used += Buffer.byteLength(ek + ev, "utf8");
        }
        if (used + newBytes > quotaBytes) {
          const err = new Error("QuotaExceededError");
          err.name = "QuotaExceededError";
          throw err;
        }
        store.set(k, String(v));
      },
      removeItem: (k) => store.delete(k),
      key: (i) => Array.from(store.keys())[i] ?? null,
      get length() {
        return store.size;
      },
    };
  }

  test("仅当 typeof localStorage !== 'undefined' 时可创建", () => {
    delete globalThis.localStorage;
    assert.equal(createLocalStorageAdapter(), null);
    globalThis.localStorage = makeFakeLocalStorage(1000);
    const a = createLocalStorageAdapter();
    assert.notEqual(a, null);
  });

  test("set/get/delete/keys 走 localStorage", async () => {
    globalThis.localStorage = makeFakeLocalStorage(1000);
    const a = createLocalStorageAdapter();
    await a.set("k", "v");
    assert.equal(await a.get("k"), "v");
    assert.deepEqual(a.keys(), ["k"]);
    await a.delete("k");
    assert.deepEqual(a.keys(), []);
  });

  test("超额抛 QuotaExceededError", async () => {
    globalThis.localStorage = makeFakeLocalStorage(10);
    const a = createLocalStorageAdapter();
    await assert.rejects(
      () => a.set("k", "long-value-here"),
      (err) => err.name === "QuotaExceededError"
    );
  });

  test("与 createBudget 配合（reject 策略）", async () => {
    globalThis.localStorage = makeFakeLocalStorage(1000);
    const a = createLocalStorageAdapter();
    const budget = createBudget({ adapter: a, maxBytes: 100, strategy: "reject" });
    await budget.write("k", "hello");
    assert.equal(globalThis.localStorage.getItem("quotaenforcer:k"), JSON.stringify("hello"));
  });
});
