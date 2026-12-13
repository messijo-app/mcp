// Request examples and successful response classes from the released OpenAPI.
// The grant user's own route is authenticated-only and covered separately.
export const keywordUpdate = {
  is_whole_word: true,
  parts: [{ value: "bar", is_whole_word: true }],
  ignored_users: [{ name: "foo", platform: "bluesky" }],
  platforms: ["bluesky"],
};
export const keywordCreate = {
  type: "compound",
  value: "foo",
  is_whole_word: true,
  platforms: ["bluesky"],
  ignored_users: [],
  parts: [{ value: "bar", is_whole_word: true }],
};
const lens = { name: "foo", prompt: "bar", enabled: true };
const filters = { platform: "all", status: "unread" };
const page = { ...filters, page: 1, per_page: 10 };

export const examples: Record<string, {
  status: number;
  response?: string;
  params?: Record<string, unknown>;
}> = {
  "me.me": { status: 200, response: "User" },
  "organizations.list": { status: 200, response: "ListOrgsResponse" },
  "organizations.get": { status: 200, response: "OrgResponse" },
  "organizations.quotas": { status: 200, response: "OrgQuotasResponse" },
  "keywords.list": { status: 200, response: "ListKeywordsResponse" },
  "keywords.get": { status: 200, response: "KeywordResponse" },
  "keywords.create": { status: 201, response: "KeywordResponse", params: keywordCreate },
  "keywords.update": { status: 200, response: "KeywordResponse", params: keywordUpdate },
  "keywords.delete": { status: 204 },
  "keyword_events.list": { status: 200, response: "ListKeywordEventsResponse", params: page },
  "keyword_events.get": { status: 200, response: "FullKeywordEventResponse" },
  "keyword_events.totals": { status: 200, response: "KeywordEventTotalsResponse" },
  "keyword_events.full_events": { status: 200, response: "ListFullKeywordEventsResponse", params: page },
  "keyword_events.mark_all_read": { status: 204, params: { include_lenses: true } },
  "keyword_events.update_status": { status: 204, params: { status: "unread" } },
  "lenses.list": { status: 200, response: "ListKeywordLensesResponse" },
  "lenses.get": { status: 200, response: "KeywordLensResponse" },
  "lenses.create": { status: 201, response: "KeywordLensResponse", params: lens },
  "lenses.update": { status: 200, response: "KeywordLensResponse", params: lens },
  "lenses.delete": { status: 204 },
  "lenses.start": { status: 200, response: "KeywordLensStatusResponse" },
  "lenses.stop": { status: 200, response: "KeywordLensStatusResponse" },
  "lenses.status": { status: 200, response: "KeywordLensStatusResponse" },
  "lens_results.list": { status: 200, response: "ListKeywordLensResultsResponse", params: filters },
  "lens_results.get": { status: 200, response: "KeywordLensResultResponse" },
  "lens_results.totals": { status: 200, response: "KeywordLensResultTotalsResponse" },
  "lens_results.mark_all_read": { status: 204 },
  "stats.dashboard": { status: 200, response: "DashboardStatsResponse" },
};
