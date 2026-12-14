import { describe, expect, it, vi } from "vitest";

import { requestParts } from "../src/http.js";
import { SELF_TAG, clientKind, jstDay, kind, recordUsage, storeFromEnv, usageCommands } from "../src/usage.js";

const now = Date.parse("2026-12-14T15:30:00Z"); // 日本時間 12-15 00:30
const base = { ip: "160.79.104.10", user: "", ua: "Claude-User/1.0 (+https://www.anthropic.com)", now };

describe("what is counted", () => {
  it("counts accepted tool calls by day (JST), by tool, and the user only as a keyed hash", () => {
    const cmds = usageCommands({ ...base, outcome: "accepted", tools: ["get_article", "find_law"] }, "secret");
    expect(cmds).toContainEqual(["HINCRBY", "u:d:2026-12-15", "calls", "2"]);
    expect(cmds).toContainEqual(["HINCRBY", "u:d:2026-12-15", "tool:get_article", "1"]);
    expect(cmds).toContainEqual(["HINCRBY", "u:d:2026-12-15", "tool:find_law", "1"]);
    const pf = cmds.filter((c) => c[0] === "PFADD");
    expect(pf.map((c) => c[1])).toEqual(["u:du:2026-12-15", "u:mu:2026-12"]);
    expect(pf[0][2]).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(cmds)).not.toContain("160.79");
    expect(cmds.filter((c) => c[0] === "EXPIRE").length).toBe(3);
  });

  it("gives the same user the same id, and another ?u= behind the same IP another one", () => {
    const id = (user: string) =>
      usageCommands({ ...base, user, outcome: "accepted", tools: ["find_law"] }, "secret").find((c) => c[0] === "PFADD")![2];
    expect(id("a")).toBe(id("a"));
    expect(id("a")).not.toBe(id("b"));
  });

  it("counts a connection start with the client's own name, else the User-Agent", () => {
    const named = usageCommands({ ...base, outcome: "accepted", tools: [], initClient: "claude-ai" }, "s");
    expect(named).toContainEqual(["HINCRBY", "u:d:2026-12-15", "init", "1"]);
    expect(named).toContainEqual(["HINCRBY", "u:d:2026-12-15", "client:claude-ai", "1"]);
    expect(named.some((c) => c[0] === "PFADD")).toBe(false);
    const unnamed = usageCommands({ ...base, outcome: "accepted", tools: [], initClient: "" }, "s");
    expect(unnamed).toContainEqual(["HINCRBY", "u:d:2026-12-15", "client:claude-user", "1"]);
  });

  it("counts refusals but not as use", () => {
    const limited = usageCommands({ ...base, outcome: "limited", tools: ["find_law"] }, "s");
    expect(limited).toContainEqual(["HINCRBY", "u:d:2026-12-15", "limited", "1"]);
    expect(limited.some((c) => c[2] === "calls" || c[0] === "PFADD")).toBe(false);
    expect(usageCommands({ ...base, outcome: "busy", tools: [] }, "s")).toContainEqual(["HINCRBY", "u:d:2026-12-15", "busy", "1"]);
  });

  it("does not count our own checks or requests with nothing to count", () => {
    expect(usageCommands({ ...base, user: SELF_TAG, outcome: "accepted", tools: ["find_law"] }, "s")).toEqual([]);
    expect(usageCommands({ ...base, outcome: "accepted", tools: [] }, "s")).toEqual([]); // tools/list など
  });

  it("keeps names short and safe", () => {
    expect(kind("get_article")).toBe("get_article");
    expect(kind("<script>")).toBe("other");
    expect(kind("x".repeat(41))).toBe("other");
    expect(clientKind("python-httpx/0.28")).toBe("python-httpx");
    expect(clientKind("")).toBe("other");
    expect(jstDay(Date.parse("2026-12-14T14:59:59Z"))).toBe("2026-12-14");
  });
});

describe("reading the request", () => {
  it("finds tool names and the initialize client name, also in a batch", () => {
    expect(requestParts({ method: "tools/call", params: { name: "find_law" } })).toEqual({ tools: ["find_law"] });
    expect(requestParts([
      { method: "initialize", params: { clientInfo: { name: "cursor", version: "1" } } },
      { method: "tools/call", params: { name: "get_article" } },
    ])).toEqual({ tools: ["get_article"], initClient: "cursor" });
    expect(requestParts({ method: "initialize", params: {} })).toEqual({ tools: [], initClient: "" });
    expect(requestParts(undefined)).toEqual({ tools: [] });
  });
});

describe("sending", () => {
  it("does nothing without a store", () => {
    expect(storeFromEnv({})).toBeNull();
    expect(recordUsage({ ...base, outcome: "accepted", tools: ["find_law"] }, null)).toBeUndefined();
  });

  it("reads the Vercel Upstash variable names, and the Upstash ones", () => {
    expect(storeFromEnv({ KV_REST_API_URL: "https://x.upstash.io/", KV_REST_API_TOKEN: "t" }))
      .toEqual({ url: "https://x.upstash.io", token: "t", secret: "t" });
    expect(storeFromEnv({ UPSTASH_REDIS_REST_URL: "https://y", UPSTASH_REDIS_REST_TOKEN: "u", JP_LAW_MCP_USAGE_SECRET: "k" }))
      .toEqual({ url: "https://y", token: "u", secret: "k" });
  });

  it("posts one pipeline and never throws", async () => {
    const store = { url: "https://x.upstash.io", token: "t", secret: "s" };
    const ok = vi.fn(async () => new Response("[]", { status: 200 }));
    await recordUsage({ ...base, outcome: "accepted", tools: ["find_law"] }, store, ok as unknown as typeof fetch);
    expect(ok).toHaveBeenCalledTimes(1);
    const [url, init] = ok.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://x.upstash.io/pipeline");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer t");
    expect(JSON.parse(String(init.body))[0][0]).toBe("HINCRBY");

    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const down = vi.fn(async () => { throw new Error("network down"); });
    await expect(recordUsage({ ...base, outcome: "accepted", tools: ["find_law"] }, store, down as unknown as typeof fetch))
      .resolves.toBeUndefined();
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});
