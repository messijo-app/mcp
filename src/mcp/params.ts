import { z } from "zod";
import type { RouteEntry } from "./route-table";

const platform = z.enum(["bluesky", "lobsters", "hackernews", "lemmy.world"]);
const status = z.enum(["unread", "read"]);
const filters = z.object({
  status: status.optional(),
  platform: z.enum(["all", ...platform.options]).optional(),
}).strict();

// Preserve integer query strings while rejecting coercions of arrays and booleans.
function pageNumber(max: number) {
  return z.union([z.number(), z.string().regex(/^\d+$/).transform(Number)])
    .pipe(z.number().int().min(1).max(max)).optional();
}
const events = filters.extend({ page: pageNumber(10000), per_page: pageNumber(1000) });

const text = z.string().regex(/\S/, "Must contain a non-whitespace character");
// Elixir String.length/1 counts graphemes, whereas Zod's .max counts UTF-16 units.
const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
function boundedText(max: number) {
  return text.refine(input => {
    let count = 0;
    for (const _ of graphemes.segment(input)) {
      if (++count > max) return false;
    }
    return true;
  }, `Must contain at most ${max} characters`);
}
const value = boundedText(32);
const part = z.object({
  value,
  is_whole_word: z.boolean(),
  qualifier: z.enum(["and", "not"]).optional(),
}).strict();
const keyword = z.object({
  value,
  type: z.enum(["simple", "compound"]),
  is_whole_word: z.boolean(),
  parts: z.array(part).max(4),
  ignored_users: z.array(z.object({ name: text, platform }).strict()),
  platforms: z.array(platform),
}).strict();
// Updates cannot rename the keyword or its parts. A client may repeat the
// existing part values, as in the released UpdateKeywordParams example.
const updateKeyword = keyword.omit({ value: true, type: true }).extend({
  parts: z.array(part.partial({ value: true })).max(4),
});
const lens = z.object({
  name: value,
  prompt: boundedText(200),
  enabled: z.boolean(),
}).strict();

const noParams = z.object({}).strict();
const schemas: Record<string, z.ZodType<Record<string, unknown>>> = {
  "keywords.create": keyword,
  "keywords.update": updateKeyword,
  "keyword_events.list": events,
  "keyword_events.full_events": events,
  "keyword_events.mark_all_read": z.object({ include_lenses: z.boolean() }).strict(),
  "keyword_events.update_status": z.object({ status }).strict(),
  "lenses.create": lens,
  "lenses.update": lens,
  "lens_results.list": filters,
};

export function validateParams(entry: RouteEntry, params: Record<string, unknown>) {
  const schema = schemas[`${entry.tool}.${entry.action}`] ?? noParams;
  return schema.safeParse(params);
}
