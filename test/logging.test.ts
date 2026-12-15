import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import type { UsageSignal } from "../src/usage-window";
import { app } from "./app";
import { postMcp, signMcpToken, toolCallRequest } from "./helpers";
import { doubles, installDoubles, resetDoubles } from "./doubles";
import { resetIntrospectionCache } from "../src/auth/introspection";
import { resetJwksCache } from "../src/auth/jwks";

beforeAll(() => {
  installDoubles();
});

beforeEach(() => {
  resetDoubles();
  resetIntrospectionCache();
  resetJwksCache();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function captureLogs() {
  const logs: string[] = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => { logs.push(args.join(" ")); });
  }
  return logs;
}

describe("structured logging discipline", () => {
  it("keeps workflow data out of operational logs even when usage collection is on", async () => {
    const logs = captureLogs();
    const record = vi.fn<(signal: UsageSignal) => Promise<void>>().mockResolvedValue(undefined);
    const namespace = { idFromName: (name: string) => name, get: () => ({ record }) };
    const enabledApp = {
      request: (path: string, init: RequestInit, bindings: Env) => app.request(path, init, {
        ...bindings,
        ENVIRONMENT: "staging",
        WORKFLOW_DISABLED: "false",
        USAGE: namespace as unknown as NonNullable<Env["USAGE"]>,
      }),
    };

    const token = await signMcpToken();
    const response = await postMcp(enabledApp, token, toolCallRequest("me", { action: "me" }));
    expect(response.status).toBe(200);
    expect(record).toHaveBeenCalledTimes(1);
    const [signal] = record.mock.calls[0]!;
    expect(signal.action).toBe("me.me");
    const requestId = doubles().seen.rest[0]!.requestId;
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(logs.map(line => JSON.parse(line))).toStrictEqual([{
      ts: expect.any(String), level: "info", event: "mcp_request", requestId, outcome: "ok",
    }]);
    expect(JSON.stringify(signal)).not.toContain(requestId!);
    expect(logs.join("")).not.toContain(signal.contributor);
    expect(logs.join("")).not.toContain(signal.group);
    expect(logs.join("")).not.toMatch(/user-1|grant-1|org-1|claude|synthetic-workflow-test/);
  });

  it("never logs token or secret material on error paths", async () => {
    const logs = captureLogs();

    // Error path 1: failed verification (bad signature).
    await postMcp(app, "not-a-jwt", toolCallRequest("me", { action: "me" }));

    // Error path 2: concealed introspection with a live MCP token.
    const token = await signMcpToken();
    doubles().concealOAuthRoutes = true;
    const response = await postMcp(app, token, toolCallRequest("me", { action: "me" }));
    expect(response.status).toBe(401);

    // Error path 3: REST failure surfaced through a tool call.
    doubles().concealOAuthRoutes = false;
    doubles().rest = () => ({ status: 402, body: { error: "quota_exceeded" } });
    await postMcp(app, token, toolCallRequest("me", { action: "me" }));

    expect(logs.length).toBeGreaterThan(0);
    const allLogs = logs.join("\n");
    expect(allLogs).not.toContain(token);
    expect(allLogs).not.toContain("Basic ");
    expect(allLogs).not.toContain("Bearer ");
    expect(allLogs).not.toContain("test-active-secret");
    expect(allLogs).not.toContain("test-retiring-secret");
    expect(allLogs).not.toMatch(/mcp\.|contributor|group|me\.me|user-1|grant-1|org-1|claude/);
    // Every line is structured JSON.
    for (const line of logs) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });
});
