import { describe, expect, it } from "vitest";
import { UsageWindow, validTotal, WINDOW_MS, type UsageSignal } from "../src/usage-window";

const start = Date.UTC(2026, 11, 13, 12, 5);
const a = "keywords.list";
const b = "keyword_events.list";
const c = "keyword_events.totals";

function token(value: number) {
  return value.toString(16).padStart(32, "0");
}

function signal(account: number, action: string, group = account): UsageSignal {
  return { window: start, group: token(group), contributor: token(0) + token(10_000 + account), action };
}

describe("usage window", () => {
  it("ignores other signing keys during a rotation without double counting accounts", () => {
    const window = new UsageWindow(start);
    for (let i = 1; i <= 4; i++) {
      window.accept(signal(i, a));
      window.accept({ ...signal(i, a, 20 + i), contributor: token(1) + token(20 + i) });
      expect(window.totals()).toEqual([{ action: a, next: "", count: i }]);
    }
  });

  it("accepts only aligned UTC boundaries and isolates successive windows", () => {
    expect(WINDOW_MS).toBe(300_000);
    for (const invalid of [start + 1, -WINDOW_MS, Infinity, NaN, 1e20]) {
      expect(() => new UsageWindow(invalid)).toThrow(RangeError);
    }
    const first = new UsageWindow(start);
    const second = new UsageWindow(start + WINDOW_MS);
    const earlier = signal(1, a);
    const later = { ...signal(1, b), window: second.start };
    for (const window of [first, second]) {
      window.accept(earlier);
      window.accept(later);
    }
    expect(first.totals()).toEqual([{ action: a, next: "", count: 1 }]);
    expect(second.totals()).toEqual([{ action: b, next: "", count: 1 }]);
  });

  it("counts each action and ordered pair once per account across groups and repetitions", () => {
    const window = new UsageWindow(start);
    expect(window.totals()).toEqual([]);
    for (let account = 1; account <= 4; account++) {
      for (const group of [account, account + 100]) {
        for (const action of [a, a, b, a, b, b]) window.accept(signal(account, action, group));
      }
      expect(window.totals()).toEqual([
        { action: a, next: "", count: account },
        { action: a, next: b, count: account },
        { action: b, next: "", count: account },
        { action: b, next: a, count: account },
      ]);
    }
  });

  it("never joins actions across separate groups, even for one account", () => {
    const window = new UsageWindow(start);
    window.accept(signal(1, a));
    window.accept(signal(1, b, 101));
    expect(window.totals()).toEqual([
      { action: a, next: "", count: 1 },
      { action: b, next: "", count: 1 },
    ]);
    window.accept(signal(1, b));
    expect(window.totals()).toContainEqual({ action: a, next: b, count: 1 });
  });

  it("allows only positive integer totals for known actions and distinct same-scope pairs", () => {
    for (const count of [1, 2, 3, 4]) {
      expect(validTotal({ action: a, next: "", count })).toBe(true);
      expect(validTotal({ action: a, next: b, count })).toBe(true);
    }
    for (const count of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(validTotal({ action: a, next: b, count })).toBe(false);
    }
    for (const [action, next] of [
      [a, a], [a, "me.me"], ["organizations.list", a], ["unknown", ""], [a, "unknown"],
    ] as const) {
      expect(validTotal({ action, next, count: 1 })).toBe(false);
    }
  });

  it("uses only adjacent arrivals within a group and rejects changes of owner", () => {
    const window = new UsageWindow(start);
    for (const action of [a, b, c]) {
      for (let i = 1; i <= 6; i++) {
        window.accept(signal(i, action));
        window.accept(signal(i % 6 + 1, "lenses.list", i));
      }
    }
    expect(window.totals()).toEqual([
      { action: a, next: "", count: 6 },
      { action: a, next: b, count: 6 },
      { action: b, next: "", count: 6 },
      { action: b, next: c, count: 6 },
      { action: c, next: "", count: 6 },
    ]);
  });

  it("never pairs discovery with scoped actions or bridges across discovery", () => {
    const window = new UsageWindow(start);
    for (let i = 1; i <= 5; i++) {
      for (const action of [a, "me.me", "organizations.list", b]) {
        window.accept(signal(i, action));
      }
    }
    expect(window.totals().filter(row => row.next)).toEqual([
      { action: "me.me", next: "organizations.list", count: 5 },
    ]);
  });

  it("drops malformed or oversized signals without accepting arbitrary labels or extra data", () => {
    const window = new UsageWindow(start);
    const huge = "a".repeat(100_000);
    for (let i = 1; i <= 5; i++) {
      const valid = signal(i, a);
      const invalid: unknown[] = [
        null, undefined, 123, [], {}, { ...valid, window: String(start) },
        { ...valid, metadata: "CANARY" }, { ...valid, [Symbol()]: "CANARY" },
        Object.create(valid),
        Object.defineProperty({ ...valid }, "action", { get: () => { throw Error(); } }),
        ...[b + " ", "keywords.unknown", "KEYWORDS.list", "__proto__", huge, [a]]
          .map(action => ({ ...valid, action })),
      ];
      for (const key of ["contributor", "group"] as const) {
        const original = valid[key];
        for (const value of [null, 1, "", huge, original + "\n", original.slice(1),
          "A" + original.slice(1), "z" + original.slice(1), [original]]) {
          invalid.push({ ...valid, [key]: value });
        }
      }
      for (const item of invalid) window.accept(item as UsageSignal);
    }
    expect(window.totals()).toEqual([]);
  });

  it("bounds new groups without evicting known accounts or exposing their tokens", () => {
    const window = new UsageWindow(start);
    for (let i = 1; i <= 4_096; i++) window.accept(signal(i, a));
    for (let i = 4_097; i <= 4_110; i++) window.accept(signal(i, c));
    for (let i = 1; i <= 5; i++) {
      window.accept(signal(i, a));
      window.accept(signal(i, b));
    }
    expect(window.totals()).toEqual([
      { action: a, next: "", count: 4_096 },
      { action: a, next: b, count: 5 },
      { action: b, next: "", count: 5 },
    ]);
    expect(JSON.stringify(window)).toBe(JSON.stringify({ start }));
  });
});
