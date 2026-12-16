import type { Env } from "./env";
import { dateKey, monday, WEEK } from "./usage-collector";
import { FIRST_WEEK, renderReport } from "./usage-report";
import { USAGE_OBJECT, validTotal, type UsageTotal } from "./usage-window";

const HEADER = "week,action,followed_by,contributions";
const FORMAT = "weekly-v1";
const MAX_BYTES = 128 * 1024; // At most 680 rows with the current catalogue.

function csv(week: string, rows: UsageTotal[]) {
  const lines = [HEADER];
  for (const row of rows) {
    // Project fixed fields explicitly. Labels are from the route table, never caller input.
    if (!validTotal(row)) throw new Error("Invalid aggregate");
    lines.push([week, row.action, row.next, row.count].join(","));
  }
  return lines.join("\r\n") + "\r\n";
}

function checkArchive(object: R2Object, environment: string) {
  if (object.size > MAX_BYTES || object.customMetadata?.format !== FORMAT ||
      object.customMetadata.environment !== environment) throw new Error("Incompatible archive");
}

async function readCsv(object: R2ObjectBody, week: string, environment: string) {
  try {
    checkArchive(object, environment);
  } catch (error) {
    await object.body.cancel();
    throw error;
  }
  const lines = (await object.text()).split("\r\n");
  if (lines.shift() !== HEADER || lines.pop() !== "") throw new Error("Invalid archive");
  const seen = new Set<string>();
  return lines.map(line => {
    const [date, action, next, value, extra] = line.split(",");
    const count = Number(value);
    const id = action + "/" + next;
    if (date !== week || !action || next === undefined || extra !== undefined ||
        String(count) !== value || !validTotal({ action, next, count }) || seen.has(id)) {
      throw new Error("Invalid aggregate");
    }
    seen.add(id);
    return { action, next, count };
  });
}

// Only the scheduled event handler can invoke this. There is no HTTP report route.
async function archive(time: number, env: Env) {
  if (env.WORKFLOW_DISABLED !== "false") return;
  const { REPORTS: bucket, USAGE, ENVIRONMENT: environment } = env;
  if (!bucket || !USAGE || (environment !== "production" && environment !== "staging")) {
    throw new Error("Incomplete report configuration");
  }
  const start = monday(time) - WEEK;
  const week = dateKey(start);
  if (week < FIRST_WEEK) return;
  const csvKey = week + "/usage.csv";
  const htmlKey = week + "/report.html";

  // Monday publishes, Tuesday repairs a missed run or an interrupted upload.
  // Reuse the committed CSV on retries. Never extend retention by rewriting it.
  const [saved, html] = await Promise.all([bucket.head(csvKey), bucket.head(htmlKey)]);
  if (saved) checkArchive(saved, environment);
  if (html) {
    checkArchive(html, environment);
    if (!saved) throw new Error("Report without source CSV");
    return;
  }
  const prior = dateKey(start - WEEK);
  const baseline = prior >= FIRST_WEEK ? await bucket.get(prior + "/usage.csv") : null;
  // Older CSVs have no counting marker. A rollout week can mix old and new
  // totals, so neither side of that week is a reliable comparison.
  const transition = week === FIRST_WEEK || (saved
    ? saved.customMetadata?.counting !== "all"
    : baseline !== null && !baseline.customMetadata?.counting);
  const priorRows = baseline ? await readCsv(baseline, prior, environment) : undefined;
  const previous = !transition && prior !== FIRST_WEEK && baseline?.customMetadata?.counting === "all"
    ? priorRows : undefined;
  const options = (contentType: string): R2PutOptions => ({
    onlyIf: new Headers({ "If-None-Match": "*" }),
    customMetadata: { format: FORMAT, environment, counting: transition ? "transition" : "all" },
    httpMetadata: { contentType: contentType + "; charset=utf-8", cacheControl: "private, no-store" },
  });
  let rows: UsageTotal[];
  if (saved) {
    const file = await bucket.get(csvKey);
    if (!file || file.version !== saved.version) throw new Error("Archive changed");
    rows = await readCsv(file, week, environment);
  } else {
    const totals = await USAGE.get(USAGE.idFromName(USAGE_OBJECT)).completedWeek(week);
    if (!totals) throw new Error("Usage week unavailable");
    rows = totals;
    const stored = await bucket.put(csvKey, csv(week, rows), options("text/csv"));
    if (!stored) throw new Error("Concurrent archive write");
  }
  const report = renderReport(week, rows, previous, environment, transition);
  if (!await bucket.put(htmlKey, report, options("text/html"))) throw new Error("Concurrent report write");
}

export async function scheduled(controller: ScheduledController, env: Env) {
  try {
    await archive(controller.scheduledTime, env);
  } catch {
    // Mark the Cron Trigger failed without forwarding storage errors or report data.
    throw new Error("Weekly MCP report failed");
  }
}
