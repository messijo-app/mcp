import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { logEvent } from "./log";
import { UsageWindow, WINDOW_MS, type UsageSignal, type UsageTotal } from "./usage-window";

const DAY = 86_400_000;
export const WEEK = 7 * DAY;

export function monday(time: number) {
  const date = new Date(time);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - (date.getUTCDay() + 6) % 7);
}

export function dateKey(time: number) {
  return new Date(time).toISOString().slice(0, 10);
}

/** Private RPC only. One instance per Worker, never one per person or organization. */
export class UsageCollector extends DurableObject<Env> {
  #active?: UsageWindow;
  #timer?: ReturnType<typeof setTimeout>;

  /** Only the preceding UTC week is final and still covered by SQLite retention. */
  completedWeek(week: string): UsageTotal[] | null {
    const now = Date.now();
    const current = monday(now);
    if (this.env.WORKFLOW_DISABLED !== "false" || week !== dateKey(current - WEEK) ||
        now < current + 15 * 60_000) return null;
    const { sql } = this.ctx.storage;
    // There is no table until the first nonempty window. Other SQL errors must
    // fail the export instead of being turned into a permanent empty report.
    if (!sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='weekly_usage'").toArray().length) {
      return [];
    }
    return sql.exec<UsageTotal>(
      `SELECT action, next_action AS next, contributions AS count FROM weekly_usage
       WHERE week = ? ORDER BY contributions DESC, action, next_action`, week,
    ).toArray();
  }

  record(signal: UsageSignal): void {
    if (this.env.WORKFLOW_DISABLED !== "false") return;
    const now = Date.now();
    const start = Math.floor(now / WINDOW_MS) * WINDOW_MS;
    if (signal?.window !== start) return;
    if (this.#active && this.#active.start !== start) this.#flush();

    if (!this.#active) {
      this.#active = new UsageWindow(start);
      // A timer keeps this one instance awake only through the current window.
      // On restart, lose the unfinished window rather than checkpoint identifiers.
      this.#timer = setTimeout(() => this.#flush(), start + WINDOW_MS - now);
    }
    this.#active.accept(signal);
  }

  #flush() {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    if (!this.#active) return;
    const week = monday(this.#active.start);
    const totals = this.#active.totals();
    this.#active = undefined;
    if (totals.length) {
      this.ctx.waitUntil(this.#save(week, totals).catch(() => {
        logEvent("warn", "usage_batch_dropped");
      }));
    }
  }

  #prepareTable() {
    const storage = this.ctx.storage;
    const { sql } = storage;
    const existing = sql.exec<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='weekly_usage'",
    ).toArray()[0];
    // CREATE IF NOT EXISTS leaves the original five-account CHECK in place.
    // Rebuild only that deployed schema, atomically, keeping both weeks intact.
    if (existing && !/CHECK\s*\(\s*contributions\s*>=\s*5\s*\)/i.test(existing.sql)) return;
    storage.transactionSync(() => {
      if (existing) sql.exec("ALTER TABLE weekly_usage RENAME TO weekly_usage_legacy");
      sql.exec(`CREATE TABLE weekly_usage (
        week TEXT NOT NULL, action TEXT NOT NULL, next_action TEXT NOT NULL,
        contributions INTEGER NOT NULL CHECK (typeof(contributions) = 'integer' AND contributions > 0),
        PRIMARY KEY (week, action, next_action)
      ) WITHOUT ROWID`);
      if (existing) {
        sql.exec(`INSERT INTO weekly_usage (week, action, next_action, contributions)
          SELECT week, action, next_action, contributions FROM weekly_usage_legacy`);
        sql.exec("DROP TABLE weekly_usage_legacy");
      }
    });
  }

  async #save(week: number, totals: UsageTotal[]) {
    const storage = this.ctx.storage;
    this.#prepareTable();
    // If alarm scheduling fails, drop this batch before storing any counts.
    const current = monday(Date.now());
    await storage.setAlarm(current + WEEK);
    storage.transactionSync(() => {
      storage.sql.exec("DELETE FROM weekly_usage WHERE week < ?", dateKey(current - WEEK));
      for (const { action, next, count } of totals) {
        storage.sql.exec(`INSERT INTO weekly_usage VALUES (?, ?, ?, ?)
          ON CONFLICT (week, action, next_action)
          DO UPDATE SET contributions = contributions + excluded.contributions`,
          dateKey(week), action, next, count);
      }
    });
  }

  // Keep only the current and previous UTC week, even if activity stops.
  override async alarm() {
    const { sql } = this.ctx.storage;
    const current = monday(Date.now());
    sql.exec("DELETE FROM weekly_usage WHERE week < ?", dateKey(current - WEEK));
    if (sql.exec("SELECT 1 FROM weekly_usage LIMIT 1").toArray().length) {
      await this.ctx.storage.setAlarm(current + WEEK);
    }
  }
}
