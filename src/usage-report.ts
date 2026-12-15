import type { UsageTotal } from "./usage-window";

export const FIRST_WEEK = "2026-12-14";

const LIMIT = 10;
const DAY = 86_400_000;
const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const number = new Intl.NumberFormat("en-US");

function escape(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function range(start: number) {
  const first = new Date(start);
  const last = new Date(start + 6 * DAY);
  const firstMonth = MONTHS[first.getUTCMonth()];
  const lastMonth = MONTHS[last.getUTCMonth()];
  const year = first.getUTCFullYear() === last.getUTCFullYear() ? "" : ", " + first.getUTCFullYear();
  const month = firstMonth === lastMonth ? "" : lastMonth + " ";
  return `${firstMonth} ${first.getUTCDate()}${year} – ${month}${last.getUTCDate()}, ${last.getUTCFullYear()}`;
}

function key(row: UsageTotal) {
  return row.action + "/" + row.next;
}

// Keep ties deterministic at the display limit. Never sort the caller's CSV rows.
function ranked(rows: readonly UsageTotal[], pairs: boolean) {
  return rows.filter(row => Boolean(row.next) === pairs).sort((a, b) => {
    if (a.count !== b.count) return b.count - a.count;
    if (a.action !== b.action) return a.action < b.action ? -1 : 1;
    return a.next < b.next ? -1 : a.next > b.next ? 1 : 0;
  });
}

function label(row: UsageTotal) {
  const next = row.next ? ` <span>→</span> <code>${escape(row.next)}</code>` : "";
  return `<code>${escape(row.action)}</code>${next}`;
}

function change(delta: number) {
  return (delta > 0 ? "+" : delta < 0 ? "−" : "") + number.format(Math.abs(delta));
}

function table(rows: UsageTotal[], prior: Map<string, number>, pairs: boolean) {
  const id = pairs ? "pairs" : "actions";
  const title = pairs ? "Actions used together" : "Individual actions";
  const heading = `<section><h2 id="${id}">${title}</h2>`;
  const first = rows[0];
  if (!first) return heading + `<p>No ${id} recorded this week.</p></section>`;

  const description = pairs
    ? "Each pair shows two different successful actions received in succession within the same group."
    : "An action can appear in more than one pair. Read the two tables separately.";
  const limit = rows.length > LIMIT ? ` Showing the top ${LIMIT} of ${rows.length}.` : "";
  let rank = 0;
  const body = rows.slice(0, LIMIT).map((row, index) => {
    if (rows[index - 1]?.count !== row.count) rank = index + 1;
    const before = prior.get(key(row));
    const width = (100 * row.count / first.count).toFixed(1);
    return `<tr><th scope="row"><span class="rank">${rank}.</span> ${label(row)}
      <i aria-hidden="true" style="width:${width}%"></i></th>
      <td>${number.format(row.count)}</td>
      <td>${before === undefined ? "—" : number.format(before)}</td>
      <td>${before === undefined ? "—" : change(row.count - before)}</td></tr>`;
  }).join("\n");

  return `${heading}<p>${description}${limit}</p>
    <table aria-labelledby="${id}"><thead><tr>
      <th scope="col">${pairs ? "First → next" : "Action"}</th>
      <th scope="col">This week</th><th scope="col">Prior</th><th scope="col">Change</th>
    </tr></thead><tbody>${body}</tbody></table></section>`;
}

export function renderReport(
  week: string,
  rows: readonly UsageTotal[],
  previous: readonly UsageTotal[] | undefined,
  environment: "production" | "staging",
  transition = week === FIRST_WEEK,
): string {
  const start = Date.parse(week + "T00:00:00Z");
  const prior = new Map(previous?.map(row => [key(row), row.count] as const));
  const comparison = previous === undefined ? "Prior report unavailable"
    : previous.length === 0 ? "No counts in the prior report"
      : "Compared with " + range(start - 7 * DAY);
  const pairs = ranked(rows, true);
  const actions = ranked(rows, false);
  const lead = pairs[0];
  const priorCount = lead && prior.get(key(lead));
  const highlight = lead ? `<aside><small>A leading pair to review</small>
    <div>${label(lead)}</div>
    <p>${number.format(lead.count)} ${lead.count === 1 ? "contribution" : "contributions"}${priorCount === undefined
      ? "" : ", compared with " + number.format(priorCount) + " the previous week"}.</p>
    <p>${lead.count === 1 ? "A single observation cannot establish a recurring workflow."
      : "Ask users whether one focused tool could help them complete these two steps."}</p></aside>` : "";

  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>MCP weekly report · ${escape(week)} · ${escape(environment)}</title>
<style>
*{box-sizing:border-box}
body{font:16px/1.5 system-ui,sans-serif;margin:0;color:#122f37;background:#f7f9f8;font-variant-numeric:tabular-nums}
main{max-width:890px;padding:clamp(16px,5vw,48px);margin:auto;background:white}
header{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;border-bottom:1px solid #ccd8d6;padding-bottom:16px;font-weight:750}
small{letter-spacing:.06em;font-size:12px;text-transform:uppercase;font-weight:650}
header small{background:#fff1d0;color:#714307;border-radius:4px;padding:4px 8px}
h1,h2,p{margin:0}
h1{margin:22px 0 2px;font-size:clamp(28px,4.6vw,38px);line-height:1.15;letter-spacing:-.035em}
h2{font-size:21px;letter-spacing:-.02em}
p{font-size:14px;color:#415963}
.partial{color:#714307}
aside{margin:24px 0;background:#e9f6f0;padding:16px 20px;border-left:4px solid #007957}
aside div{font-size:clamp(16px,2.5vw,21px);font-weight:700;margin:5px 0}
aside small,span{color:#00664b}
section{margin-top:24px}
table{width:100%;border-collapse:collapse;font-size:15px;margin-top:8px}
th,td{padding:9px 5px 9px 10px;border-bottom:1px solid #dce5e2;text-align:right}
td:first-of-type{font-weight:700}
th:first-child{text-align:left;padding-left:0;width:62%}
thead th,.rank{color:#425b62;font-size:13px;vertical-align:bottom}
tbody th{font-weight:500;font-size:14px}
code{font:inherit;overflow-wrap:anywhere}
i{display:block;height:4px;background:#148363;margin-top:4px;border-radius:2px}
section+section i{background:#4766a5}
footer{margin-top:22px}
p+p{margin-top:6px}
@media(max-width:570px){th,td{padding:9px 3px;font-size:12px}th:first-child{width:48%}thead th{font-size:12px}tbody th{font-size:13px}aside{padding:12px}code+span{display:block}}
@media print{main{padding:0}body{print-color-adjust:exact}tr,aside,footer{break-inside:avoid}th,td{padding-top:5px;padding-bottom:5px}}
</style></head><body><main>
<header>Messijo / MCP Beta <small>${escape(environment)}</small></header>
<h1>Weekly tool usage</h1>
<p>${range(start)} UTC · ${comparison}</p>
${week === FIRST_WEEK ? '<p class="partial"><strong>Partial week.</strong> Collection began partway through Monday.</p>' : ""}
${transition ? '<p class="partial">The previous counting rule may have excluded rare activity this week. Week-over-week comparisons are omitted.</p>' : ""}
${highlight}
${rows.length ? table(pairs, prior, true) + table(actions, prior, false)
    : "<section><h2>No data recorded this week</h2><p>No action or pair counts are available for this period.</p></section>"}
<footer><p><strong>How to read the counts</strong> · Each account counts once per action or pair in a five-minute UTC window. An account can count again in another window.</p>
<p><strong>Keep this report private.</strong> A total can come from one account. Rare patterns may be recognizable even without identifiers. Never match these counts to account or diagnostic records.</p>
<p>Counts cannot tell us total calls, unique users or intent. A dash means no comparable prior count is available. Missing rows can reflect low activity or gaps in collection.</p>
<p>The CSV contains all recorded totals for this week.</p></footer>
</main></body></html>`;
}
