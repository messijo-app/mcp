import { env, runInDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WINDOW_MS } from "../src/usage-window";
import { Invocation } from "../src/workflow";
import { TEST_ENV } from "./helpers";

const monday = Date.UTC(2035, 0, 1);
const week = 7 * 86_400_000;
const stub = () => env.USAGE!.get(env.USAGE!.idFromName("weekly-v1"));
const readRows = () => runInDurableObject(stub(), (_, state) =>
  state.storage.sql.exec("SELECT * FROM weekly_usage ORDER BY week, action, next_action").toArray());
const tables = () => runInDurableObject(stub(), (_, state) =>
  state.storage.sql.exec(`SELECT name FROM sqlite_master WHERE type='table'
    AND name NOT GLOB '_cf_*' AND name NOT GLOB 'sqlite_*'`).toArray());
const closeWindow = () => runInDurableObject(stub(), async () => {
  await vi.advanceTimersByTimeAsync(WINDOW_MS);
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(monday);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("drops the entire batch if cleanup cannot be scheduled and never logs the exception", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await runInDurableObject(stub(), async (collector, state) => {
    const schedule = vi.spyOn(state.storage, "setAlarm").mockRejectedValueOnce(new Error("CANARY"));
    collector.record({
      window: monday, contributor: "0".repeat(64), group: "1".repeat(32), action: "keywords.list",
    });
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(schedule).toHaveBeenCalledWith(monday + week);
  });
  expect(await readRows()).toEqual([]);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(JSON.parse(warn.mock.calls[0]![0])).toEqual({
    ts: expect.any(String), level: "warn", event: "usage_batch_dropped",
  });
});

async function calls(accounts: number) {
  const bindings = {
    ...TEST_ENV, USAGE: env.USAGE, ENVIRONMENT: "staging" as const, WORKFLOW_DISABLED: "false",
  };
  for (let id = 1; id <= accounts; id++) {
    for (const suffix of ["first", "second"]) {
      const grant = {
        grant_id: `grant-${id}-${suffix}`, user_id: "user-" + id, original_client_id: "private-client",
        organization_ids: ["private-org"], resource: TEST_ENV.MCP_RESOURCE_URL, effective_scopes: ["messijo:read"],
      };
      for (const tool of ["keywords", "keyword_events", "keyword_events"]) {
        const invocation = new Invocation(bindings, "private-request", grant, undefined, {
          name: tool, arguments: { action: "list", params: { text: "CANARY" } },
        });
        invocation.restResult(200, "private-org");
        await invocation.finish();
      }
    }
  }
}

it("stores one contribution per account per window even across grants and expires idle weeks", async () => {
  const collector = stub();
  function expected(date: string, count: number) {
    return [
      { week: date, action: "keyword_events.list", next_action: "", contributions: count },
      { week: date, action: "keywords.list", next_action: "", contributions: count },
      { week: date, action: "keywords.list", next_action: "keyword_events.list", contributions: count },
    ];
  }
  let runningTotal = 0;
  for (const accounts of [1, 2, 3, 4]) {
    await calls(accounts);
    if (runningTotal === 0) expect(await tables()).toEqual([]);
    else expect(await readRows()).toEqual(expected("2035-01-01", runningTotal));
    await closeWindow();
    runningTotal += accounts;
    expect(await readRows()).toEqual(expected("2035-01-01", runningTotal));
  }
  expect(await tables()).toEqual([{ name: "weekly_usage" }]);
  vi.setSystemTime(monday + week);
  await calls(1);
  await closeWindow();
  expect(await readRows()).toEqual([...expected("2035-01-01", 10), ...expected("2035-01-08", 1)]);

  vi.setSystemTime(monday + 2 * week);
  expect(await runDurableObjectAlarm(collector)).toBe(true);
  expect(await readRows()).toEqual(expected("2035-01-08", 1));
  vi.setSystemTime(monday + 3 * week);
  expect(await runDurableObjectAlarm(collector)).toBe(true);
  expect(await readRows()).toEqual([]);
  expect(await runDurableObjectAlarm(collector)).toBe(false);
});

it("upgrades the original five-account table on a single-account flush and preserves both weeks", async () => {
  vi.setSystemTime(monday + week);
  const cleanup = monday + 2 * week;
  await runInDurableObject(stub(), async (_, state) => {
    const { sql } = state.storage;
    // Keep this DDL identical to the deployed schema, independent of the new schema.
    sql.exec(`CREATE TABLE IF NOT EXISTS weekly_usage (
      week TEXT NOT NULL, action TEXT NOT NULL, next_action TEXT NOT NULL,
      contributions INTEGER NOT NULL CHECK (contributions >= 5),
      PRIMARY KEY (week, action, next_action)
    ) WITHOUT ROWID`);
    sql.exec(`INSERT INTO weekly_usage VALUES
      ('2035-01-01', 'keyword_events.list', '', 7),
      ('2035-01-01', 'keywords.list', '', 9),
      ('2035-01-01', 'keywords.list', 'keyword_events.list', 5),
      ('2035-01-08', 'keywords.list', '', 6)`);
    await state.storage.setAlarm(cleanup);
  });

  await calls(1);
  await closeWindow();
  expect(await tables()).toEqual([{ name: "weekly_usage" }]);
  const currentWeek = [
    { week: "2035-01-08", action: "keyword_events.list", next_action: "", contributions: 1 },
    { week: "2035-01-08", action: "keywords.list", next_action: "", contributions: 7 },
    { week: "2035-01-08", action: "keywords.list", next_action: "keyword_events.list", contributions: 1 },
  ];
  expect(await readRows()).toEqual([
    { week: "2035-01-01", action: "keyword_events.list", next_action: "", contributions: 7 },
    { week: "2035-01-01", action: "keywords.list", next_action: "", contributions: 9 },
    { week: "2035-01-01", action: "keywords.list", next_action: "keyword_events.list", contributions: 5 },
    ...currentWeek,
  ]);
  expect(await runInDurableObject(stub(), (_, state) => state.storage.getAlarm())).toBe(cleanup);
  vi.setSystemTime(cleanup);
  expect(await runDurableObjectAlarm(stub())).toBe(true);
  expect(await readRows()).toEqual(currentWeek);
});
