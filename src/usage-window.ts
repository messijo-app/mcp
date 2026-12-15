import { ROUTE_TABLE } from "./mcp/route-table";

export const WINDOW_MS = 300_000;
export const USAGE_OBJECT = "weekly-v1";

export type UsageSignal = {
  window: number;
  group: string;
  contributor: string;
  action: string;
};

export type UsageTotal = { action: string; next: string; count: number };

const fields = ["window", "group", "contributor", "action"] as const;
const labels = ROUTE_TABLE.map(route => route.tool + "." + route.action);
const scoped = ROUTE_TABLE.map(route => route.pathParams.includes("organization_id"));
const actions = new Map(labels.map((label, index) => [label, index]));
const maxLabelLength = Math.max(...labels.map(label => label.length));

// Each row counts the action itself (column 0), then its possible successors.
// A contributor uses 812 bytes for the current 28 actions, regardless of traffic.
const columns = ["", ...labels];
const cells = labels.length * columns.length;
const MAX_GROUPS = 4_096;

/** Only known single actions and valid, same-scope pairs can appear in an archive. */
export function validTotal({ action, next, count }: UsageTotal) {
  const from = actions.get(action);
  const to = actions.get(next);
  return Number.isSafeInteger(count) && count > 0 && from !== undefined &&
    (next === "" || (to !== undefined && from !== to && scoped[from] === scoped[to]));
}

function isToken(value: unknown, length: number): value is string {
  return typeof value === "string" && value.length === length && /^[0-9a-f]+$/.test(value);
}

/** One in-memory UTC window. The owner discards it after reading the final totals. */
export class UsageWindow {
  readonly #groups = new Map<string, { seen: Uint8Array; previous: number }>();
  readonly #contributors = new Map<string, Uint8Array>();
  readonly #counts = new Uint32Array(cells);
  #keyTag?: string;

  constructor(readonly start: number) {
    if (!Number.isSafeInteger(start) || start < 0 || start % WINDOW_MS !== 0) {
      throw new RangeError("Expected a five-minute UTC window boundary");
    }
  }

  accept(signal: UsageSignal): void {
    // Require exactly four own data properties. Ignore malformed inputs before
    // allocating any group state or changing the order of accepted actions.
    if (!signal || typeof signal !== "object" || Array.isArray(signal) ||
        Reflect.ownKeys(signal).length !== fields.length ||
        fields.some(key => Object.getOwnPropertyDescriptor(signal, key)?.value === undefined)) return;

    const { window, group, contributor, action } = signal;
    if (window !== this.start || !isToken(group, 32) || !isToken(contributor, 64) ||
        typeof action !== "string" || action.length > maxLabelLength) return;
    const current = actions.get(action);
    if (current === undefined) return;
    // During a rolling key change the same account would otherwise count twice.
    const keyTag = contributor.slice(0, 32);
    this.#keyTag ??= keyTag;
    if (this.#keyTag !== keyTag) return;

    let state = this.#groups.get(group);
    let seen = this.#contributors.get(contributor);
    if (state) {
      // The same account shares one deduplication table across all its grants.
      if (state.seen !== seen) return;
    } else {
      // Never evict an existing group or its contributor's deduplication state.
      // Only admitting a new group can allocate a contributor, bounding both maps.
      if (this.#groups.size >= MAX_GROUPS) return;
      if (!seen) {
        seen = new Uint8Array(cells);
        this.#contributors.set(contributor, seen);
      }
      state = { seen, previous: current };
      this.#groups.set(group, state);
    }

    this.#record(state.seen, current * columns.length);
    const previous = state.previous;
    if (previous !== current && scoped[previous] === scoped[current]) {
      this.#record(state.seen, previous * columns.length + current + 1);
    }
    state.previous = current;
  }

  #record(seen: Uint8Array, cell: number): void {
    if (seen[cell]) return;
    seen[cell] = 1;
    this.#counts[cell] = this.#counts[cell]! + 1;
  }

  totals(): UsageTotal[] {
    const totals: UsageTotal[] = [];
    this.#counts.forEach((count, cell) => {
      if (count === 0) return;
      totals.push({
        action: labels[Math.floor(cell / columns.length)]!,
        next: columns[cell % columns.length]!,
        count,
      });
    });
    return totals;
  }
}
