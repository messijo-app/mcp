import { createScheduledController, env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import app from "../src/index";
import type { Env } from "../src/env";
import { USAGE_OBJECT } from "../src/usage-window";
import { WEEK } from "../src/usage-collector";

const bucket = env.REPORTS!;
const stub = () => env.USAGE!.get(env.USAGE!.idFromName(USAGE_OBJECT));
const week = "2026-12-28";
const monday = Date.parse("2027-01-04T00:15:00Z");
const csv = week + "/usage.csv";
const html = week + "/report.html";
const header = "week,action,followed_by,contributions\r\n";
const meta = { customMetadata: { format: "weekly-v1", environment: "staging", counting: "all" } };

function run(time = monday, overrides: Partial<Env> = {}) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(time);
  return app.scheduled(createScheduledController({ scheduledTime: time, cron: "15 0 * * MON,TUE" }),
    { ...env, ENVIRONMENT: "staging", ...overrides });
}
async function body(key: string) {
  return (await bucket.get(key))?.text();
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("archives only the previous UTC week, compares the prior archive and never serves a report over HTTP", async () => {
  await runInDurableObject(stub(), (_, state) => {
    state.storage.sql.exec(`CREATE TABLE weekly_usage (week TEXT, action TEXT, next_action TEXT, contributions INTEGER, hidden TEXT)`);
    state.storage.sql.exec(`INSERT INTO weekly_usage VALUES
      ('2027-01-04','keywords.get','',888,'CANARY'),
      ('2026-12-28','keywords.list','keyword_events.list',12,'CANARY'),
      ('2026-12-28','keywords.list','',16,'CANARY'),
      ('2026-12-28','keyword_events.list','',12,'CANARY')`);
  });
  await bucket.put("2026-12-21/usage.csv", header + "2026-12-21,keywords.list,keyword_events.list,6\r\n", meta);
  await run();
  const file = await bucket.get(csv);
  expect(file?.httpMetadata?.contentType).toBe("text/csv; charset=utf-8");
  expect(file?.customMetadata).toEqual(meta.customMetadata);
  expect(await file?.text()).toBe(header +
    week + ",keywords.list,,16\r\n" +
    week + ",keyword_events.list,,12\r\n" +
    week + ",keywords.list,keyword_events.list,12\r\n");
  const report = await body(html);
  expect(report).toContain("12 contributions, compared with 6 the previous week.");
  expect(report).not.toMatch(/CANARY|keywords\.get|888|<script/);
  const before = (await bucket.list()).objects.map(o => o.version);
  await run(monday + 86_400_000);
  expect((await bucket.list()).objects.map(o => o.version)).toEqual(before);
  expect((await app.request("/" + html, undefined, env)).status).toBe(404);
});

it("writes a header and explicit no-data report when the table has never been created", async () => {
  await run();
  expect(await body(csv)).toBe(header);
  expect(await body(html)).toContain("No data recorded this week");
  expect((await bucket.list()).objects.map(o => o.key)).toEqual([html, csv]);
});

it("refuses early, stale and in-progress weeks, disabled collection and pre-launch exports", async () => {
  await run(monday, { WORKFLOW_DISABLED: "true" });
  await run(monday - 3 * WEEK);
  expect((await bucket.list()).objects).toHaveLength(0);
  await expect(run(monday - 1)).rejects.toThrow("Weekly MCP report failed");
  vi.setSystemTime(monday);
  expect(await stub().completedWeek("2027-01-04")).toBeNull();
  expect(await stub().completedWeek("2026-12-21")).toBeNull();
  await expect(run(monday, { REPORTS: undefined })).rejects.toThrow("Weekly MCP report failed");
  expect((await bucket.list()).objects).toHaveLength(0);
});

it("repairs a partial upload using only the existing CSV without extending its retention", async () => {
  await bucket.put(csv, header + week + ",keywords.list,,12\r\n", meta);
  const version = (await bucket.head(csv))!.version;
  await run(monday + 86_400_000);
  expect(await body(html)).toContain("keywords.list");
  expect((await bucket.head(csv))!.version).toBe(version);
});

it("labels the partial launch week and omits its counts as a baseline", async () => {
  await run(monday - 2 * WEEK);
  expect(await body("2026-12-14/report.html")).toContain("Partial week");
  await run(monday - WEEK);
  expect(await body("2026-12-21/report.html")).toContain("Prior report unavailable");
});

it("exports one contribution privately and reads small counts back for future comparisons", async () => {
  await runInDurableObject(stub(), (_, state) => {
    const { sql } = state.storage;
    sql.exec("CREATE TABLE weekly_usage (week TEXT, action TEXT, next_action TEXT, contributions INTEGER)");
    for (const date of [week, "2027-01-04"]) {
      sql.exec("INSERT INTO weekly_usage VALUES (?, 'keywords.list', '', 1), (?, 'keyword_events.list', '', 1), (?, 'keywords.list', 'keyword_events.list', 1)", date, date, date);
    }
  });
  await run();
  expect(await body(csv)).toBe(header +
    week + ",keyword_events.list,,1\r\n" +
    week + ",keywords.list,,1\r\n" +
    week + ",keywords.list,keyword_events.list,1\r\n");
  const page = await body(html);
  expect(page).toContain("1 contribution.");
  expect(page).toContain("A single observation cannot establish a recurring workflow.");
  expect(page).toContain("Rare patterns may be recognizable");
  await run(monday + WEEK);
  expect(await body("2027-01-04/report.html")).toContain("1 contribution, compared with 1 the previous week.");
});

it("preserves a legacy CSV and excludes both sides of the change from comparisons", async () => {
  const legacy = "2026-12-21/usage.csv";
  const old = header + "2026-12-21,keywords.list,,5\r\n";
  await bucket.put(legacy, old, { customMetadata: { format: "weekly-v1", environment: "staging" } });
  await run();
  expect(await body(legacy)).toBe(old);
  expect((await bucket.head(csv))?.customMetadata?.counting).toBe("transition");
  expect(await body(html)).toContain("previous counting rule");
  expect(await body(html)).not.toContain("Compared with");
  await run(monday + WEEK);
  expect(await body("2027-01-04/report.html")).toContain("Prior report unavailable");
  expect((await bucket.head("2027-01-04/usage.csv"))?.customMetadata?.counting).toBe("all");
});

it("fails closed on unrecognized SQLite actions without exporting them or logging storage errors", async () => {
  await runInDurableObject(stub(), (_, state) => {
    state.storage.sql.exec("CREATE TABLE weekly_usage (week TEXT, action TEXT, next_action TEXT, contributions INTEGER)");
    state.storage.sql.exec("INSERT INTO weekly_usage VALUES ('2026-12-28','=CANARY','',6)");
  });
  await expect(run()).rejects.toThrow(/^Weekly MCP report failed$/);
  expect((await bucket.list()).objects).toHaveLength(0);
});

it.each([
  week + ",keywords.list,,0",
  week + ",keywords.list,,-1",
  week + ",keywords.list,,1.5",
  week + ",keywords.list,keywords.list,6",
  week + ",organizations.list,keywords.list,6",
  week + ",keywords.list,,6,CANARY",
  week + ",keywords.list,,5\r\n" + week + ",keywords.list,,6",
  "2027-01-04,keywords.list,,6",
])("rejects invalid stored rows before rendering a report (%s)", async line => {
  await bucket.put(csv, header + line + "\r\n", meta);
  await expect(run()).rejects.toThrow(/^Weekly MCP report failed$/);
  expect(await bucket.head(html)).toBeNull();
});

it("will not reuse an archive from another environment", async () => {
  await bucket.put(csv, header + week + ",keywords.list,,12\r\n", meta);
  await expect(run(monday, { ENVIRONMENT: "production" })).rejects.toThrow(/^Weekly MCP report failed$/);
  expect(await bucket.head(html)).toBeNull();
  await bucket.put(html, "staging report", meta);
  await expect(run(monday, { ENVIRONMENT: "production" })).rejects.toThrow(/^Weekly MCP report failed$/);
});

it("rejects a foreign baseline before publishing a new CSV", async () => {
  await bucket.put("2026-12-21/usage.csv", header, meta);
  await expect(run(monday, { ENVIRONMENT: "production" })).rejects.toThrow(/^Weekly MCP report failed$/);
  expect(await bucket.head(csv)).toBeNull();
});

it("leaves an orphaned HTML report untouched for investigation", async () => {
  await bucket.put(html, "staging report", meta);
  await expect(run()).rejects.toThrow(/^Weekly MCP report failed$/);
  expect(await bucket.head(csv)).toBeNull();
  expect(await body(html)).toBe("staging report");
});
