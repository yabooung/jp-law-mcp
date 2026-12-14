import { describe, expect, it, vi } from "vitest";

import { fetchUsage, lastDays, renderUsage, totals } from "../src/usage-page.js";

const now = Date.parse("2026-12-14T15:30:00Z"); // 日本時間 12-15
const store = { url: "https://x.upstash.io", token: "t", secret: "t" };

describe("usage page", () => {
  it("covers the last 30 days in JST, oldest first", () => {
    const d = lastDays(now);
    expect(d.length).toBe(30);
    expect(d[29]).toBe("2026-12-15");
    expect(d[0]).toBe("2026-11-16");
  });

  it("reads one pipeline: a hash and a user count per day, then the month counts", async () => {
    const send = vi.fn(async (_url: string, init: RequestInit) => {
      const cmds = JSON.parse(String(init.body)) as string[][];
      const result = cmds.map((c) =>
        c[0] === "HGETALL" && c[1] === "u:d:2026-12-15" ? { result: ["calls", "5", "tool:find_law", "3", "tool:get_article", "2", "init", "2", "client:claude-ai", "2"] }
          : c[0] === "HGETALL" ? { result: [] }
          : c[1] === "u:du:2026-12-15" ? { result: 2 }
          : c[1].startsWith("u:mu:") ? { result: 4 } : { result: 0 });
      return new Response(JSON.stringify(result), { status: 200 });
    });
    const data = await fetchUsage(store, now, send as unknown as typeof fetch);
    expect(send).toHaveBeenCalledTimes(1);
    const last = data.days[data.days.length - 1];
    expect(last).toEqual({ day: "2026-12-15", users: 2,
      fields: { calls: 5, "tool:find_law": 3, "tool:get_article": 2, init: 2, "client:claude-ai": 2 } });
    expect(data.months).toEqual([{ month: "2026-11", users: 4 }, { month: "2026-12", users: 4 }]);
    expect(totals(data.days, "tool:")).toEqual([["find_law", 3], ["get_article", 2]]);

    const html = renderUsage(data, now);
    expect(html).toContain("noindex");
    expect(html).toContain("<b>5</b><span>tool calls");
    expect(html).toContain("find_law");
    expect(html).toContain("claude-ai");
  });

  it("escapes names and says when there is no data", () => {
    const html = renderUsage({ days: [{ day: "2026-12-15", users: 1, fields: { calls: 1, "tool:<b>x</b>": 1 } }], months: [] }, now);
    expect(html).not.toContain("<b>x</b>");
    expect(html).toContain("&#60;b&#62;x");
    expect(renderUsage({ days: [], months: [] }, now)).toContain("No data yet.");
  });

  it("fails loudly when the store answers with an error", async () => {
    const bad = vi.fn(async () => new Response("unauthorized", { status: 401 }));
    await expect(fetchUsage(store, now, bad as unknown as typeof fetch)).rejects.toThrow("store 401");
  });
});
