import { describe, expect, it } from "vitest";
import { FIRST_WEEK, renderReport } from "../src/usage-report";
import type { UsageTotal } from "../src/usage-window";
import { ROUTE_TABLE } from "../src/mcp/route-table";

function total(action: string, count: number, next = ""): UsageTotal {
  return { action, next, count };
}

function text(html: string) {
  return html.replace(/<style>[\s\S]*?<\/style>/, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
}

const a = "keywords.list";
const b = "keyword_events.list";
const c = "keyword_events.get";

describe("weekly usage report", () => {
  it("matches ordered pairs and individual actions independently, including unchanged counts", () => {
    const rows = [total(a, 180), total(b, 150), total(b, 52, a), total(a, 120, b)];
    const previous = [total(a, 152), total(b, 150), total(a, 96, b), total(b, 68, a)];
    const html = renderReport("2026-12-07", rows, previous, "production");
    const page = text(html);
    expect(page).toContain("Messijo / MCP Beta production Weekly tool usage");
    expect(page).toContain("Dec 7 – 13, 2026 UTC · Compared with Nov 30 – Dec 6, 2026");
    expect(page).toContain("120 contributions, compared with 96 the previous week.");
    expect(page).toContain("one focused tool");
    expect(page).toContain(`1. ${a} → ${b} 120 96 +24 2. ${b} → ${a} 52 68 −16`);
    expect(page).toContain(`1. ${a} 180 152 +28 2. ${b} 150 150 0`);
    expect(html).toContain('style="width:43.3%"');
    expect(page).toContain("A total can come from one account.");
    expect(page).toContain("Rare patterns may be recognizable");
    expect(page).toContain("five-minute UTC window");
    expect(page).toContain("cannot tell us total calls, unique users or intent");
    expect(page).not.toMatch(/fictional|synthetic/i);
  });

  it("keeps missing rows distinct from zero and handles a UTC year boundary", () => {
    const page = text(renderReport("2026-12-28", [total(a, 15)], [total(c, 7)], "staging"));
    expect(page).toContain("Dec 28, 2026 – Jan 3, 2027 UTC · Compared with Dec 21 – 27, 2026");
    expect(page).toContain("No pairs recorded this week.");
    expect(page).toContain(`1. ${a} 15 — —`);
    expect(page).not.toContain(c);
    expect(page).not.toContain("focused tool");
  });

  it("flags the partial launch week in both environments and leaves the next baseline blank", () => {
    expect(FIRST_WEEK).toBe("2026-12-14");
    for (const environment of ["production", "staging"] as const) {
      const page = text(renderReport(FIRST_WEEK, [], undefined, environment));
      expect(page).toContain("Partial week. Collection began partway through Monday.");
      expect(page).toContain(environment);
    }
    const page = text(renderReport("2026-12-21", [total(a, 6)], undefined, "production"));
    expect(page).not.toContain("Partial week");
    expect(page).toContain("Prior report unavailable");
    expect(page).toContain(`1. ${a} 6 — —`);
  });

  it("distinguishes an empty week, an empty baseline and an unavailable baseline", () => {
    const empty = renderReport("2027-01-04", [], [total(a, 6)], "staging");
    expect(empty).toContain("No data recorded this week");
    expect(empty).not.toMatch(/<table|<aside|keywords\.list/);
    const page = text(renderReport("2027-01-11", [total(a, 1200)], [], "staging"));
    expect(page).toContain("No counts in the prior report");
    expect(page).toContain(`1. ${a} 1,200 — —`);
    expect(page).not.toContain("Prior report unavailable");
  });

  it("ranks ties deterministically, limits each table independently and leaves inputs intact", () => {
    const actions = ROUTE_TABLE.slice(2, 14).map(r => r.tool + "." + r.action);
    const rows = Object.freeze(actions.flatMap(action => [total(action, 20), total(action, 12, "stats.dashboard")]));
    const html = renderReport("2027-01-18", rows, undefined, "production");
    expect(renderReport("2027-01-18", [...rows].reverse(), undefined, "production")).toBe(html);
    expect(html.match(/Showing the top 10 of 12\./g)).toHaveLength(2);
    expect(html.match(/scope="row"/g)).toHaveLength(20);
    expect(html.match(/class="rank">1\./g)).toHaveLength(20);
    expect(html).toContain("CSV contains all recorded totals");
  });

  it("escapes labels and emits a standalone report without active content or network resources", () => {
    const unsafe = '<script>bad("&")</script>';
    const html = renderReport("2027-01-25", [total(unsafe, 5, "a'b")], undefined, "staging");
    expect(html).toContain("&lt;script&gt;bad(&quot;&amp;&quot;)&lt;/script&gt;");
    expect(html).toContain("a&#39;b");
    expect(html).toContain("default-src 'none'");
    expect(html).not.toMatch(/<script|<link|<iframe|<img|\b(?:src|href)=|url\(|@import/i);
  });
});
