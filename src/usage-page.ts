/**
 * 試験公開の接続先の利用数（src/usage.ts が数えたもの）を表示するページ: https://<デプロイ先>/usage
 *
 * 合計の数だけを出す（IP・ハッシュ・問い合わせの中身はもともと保存していない）。検索エンジンには載せず（noindex）、
 * CDN に 10 分保存して Redis への問い合わせを抑える。同じ送信元からは 1 分 PAGE_RATE_PER_MIN 回まで。
 */
import type { IncomingMessage, ServerResponse } from "node:http";

import { type UsageStore, jstDay, storeFromEnv } from "./usage.js";

const DAYS = 30;
const PAGE_RATE_PER_MIN = 30;
const views = new Map<string, number[]>();

export interface DayRow {
  day: string;
  fields: Record<string, number>;
  users: number;
}

export interface UsageData {
  days: DayRow[];
  months: Array<{ month: string; users: number }>;
}

/** 直近 n 日（日本時間、古い順）の日付 */
export function lastDays(now: number, n = DAYS): string[] {
  const out: string[] = [];
  for (let i = n - 1; i >= 0; i--) out.push(jstDay(now - i * 86_400_000));
  return out;
}

export async function fetchUsage(store: UsageStore, now = Date.now(), send: typeof fetch = fetch): Promise<UsageData> {
  const days = lastDays(now);
  const months = [...new Set(days.map((d) => d.slice(0, 7)))];
  const cmds = [
    ...days.flatMap((d) => [["HGETALL", `u:d:${d}`], ["PFCOUNT", `u:du:${d}`]]),
    ...months.map((m) => ["PFCOUNT", `u:mu:${m}`]),
  ];
  const r = await send(`${store.url}/pipeline`, {
    method: "POST",
    headers: { authorization: `Bearer ${store.token}`, "content-type": "application/json" },
    body: JSON.stringify(cmds),
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) throw new Error(`store ${r.status}`);
  const res = (await r.json()) as Array<{ result?: unknown; error?: string }>;
  const val = (i: number) => {
    if (res[i]?.error) throw new Error(`store: ${res[i].error}`);
    return res[i]?.result;
  };
  return {
    days: days.map((day, i) => {
      const flat = (val(2 * i) as string[] | null) ?? [];
      const fields: Record<string, number> = {};
      for (let j = 0; j + 1 < flat.length; j += 2) fields[flat[j]] = Number(flat[j + 1]);
      return { day, fields, users: Number(val(2 * i + 1) ?? 0) };
    }),
    months: months.map((month, i) => ({ month, users: Number(val(2 * days.length + i) ?? 0) })),
  };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const num = (n: number) => n.toLocaleString("en-US");

/** 接頭辞の付いた項目を合計して多い順に */
export function totals(days: DayRow[], prefix: string): Array<[string, number]> {
  const t = new Map<string, number>();
  for (const d of days) {
    for (const [k, v] of Object.entries(d.fields)) if (k.startsWith(prefix)) t.set(k.slice(prefix.length), (t.get(k.slice(prefix.length)) ?? 0) + v);
  }
  return [...t].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

function table(head: string[], rows: string[][], numeric: boolean[]): string {
  const th = head.map((h, i) => `<th${numeric[i] ? ' class="n"' : ""}>${esc(h)}</th>`).join("");
  const tr = rows.map((r) => `<tr>${r.map((c, i) => `<td${numeric[i] ? ' class="n"' : ""}>${c}</td>`).join("")}</tr>`).join("\n");
  return `<table><thead><tr>${th}</tr></thead><tbody>\n${tr}\n</tbody></table>`;
}

function page(body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>jp-law-mcp usage</title>
<style>
body{font-family:Arial,Pretendard,sans-serif;max-width:860px;margin:2rem auto;padding:0 1rem;color:#1f2328;line-height:1.5}
h1{font-size:1.4rem;margin-bottom:.2rem}h2{font-size:1.1rem;margin-top:2rem}
.sub{color:#59636e;margin-top:0}.cards{display:flex;gap:1rem;flex-wrap:wrap;margin:1.2rem 0}
.card{border:1px solid #d1d9e0;border-radius:8px;padding:.8rem 1rem;min-width:150px}
.card b{display:block;font-size:1.6rem}.card span{color:#59636e;font-size:.9rem}
table{border-collapse:collapse;width:100%;font-size:.92rem}th,td{padding:.3rem .5rem;border-bottom:1px solid #e5e9ed;text-align:left}
th{color:#59636e;font-weight:bold}.n{text-align:right;font-variant-numeric:tabular-nums}.muted{color:#8c959f}
code{font-family:"IBM Plex Mono",monospace;font-size:.88em}
</style></head><body>
${body}
</body></html>`;
}

export function renderUsage(data: UsageData, now = Date.now()): string {
  const days = data.days;
  const sum = (f: string) => days.reduce((s, d) => s + (d.fields[f] ?? 0), 0);
  const month = data.months[data.months.length - 1];
  const active = days.filter((d) => Object.keys(d.fields).length || d.users);
  const daily = [...active].reverse().map((d) => {
    const f = (k: string) => d.fields[k] ?? 0;
    const tools = totals([d], "tool:").slice(0, 3).map(([k, v]) => `${esc(k)} ${num(v)}`).join(", ");
    return [esc(d.day), num(f("calls")), num(d.users), num(f("init")), num(f("limited") + f("busy")), tools || '<span class="muted">-</span>'];
  });
  const tools = totals(days, "tool:").map(([k, v]) => [`<code>${esc(k)}</code>`, num(v)]);
  const clients = totals(days, "client:").map(([k, v]) => [esc(k), num(v)]);
  const none = '<p class="muted">No data yet.</p>';
  return page(`<h1>jp-law-mcp usage</h1>
<p class="sub">Hosted endpoint <code>jp-law-mcp.vercel.app/mcp</code>, last ${DAYS} days (JST). npm / desktop-extension use is not counted.</p>
<div class="cards">
<div class="card"><b>${num(sum("calls"))}</b><span>tool calls (${DAYS} days)</span></div>
<div class="card"><b>${num(month?.users ?? 0)}</b><span>users in ${esc(month?.month ?? "")} (estimate)</span></div>
<div class="card"><b>${num(sum("init"))}</b><span>connections (${DAYS} days)</span></div>
<div class="card"><b>${num(sum("limited") + sum("busy"))}</b><span>refused (rate limit / busy)</span></div>
</div>
<h2>By day</h2>
${daily.length ? table(["Date", "Tool calls", "Users", "Connections", "Refused", "Top tools"], daily, [false, true, true, true, true, false]) : none}
<h2>By tool</h2>
${tools.length ? table(["Tool", "Calls"], tools, [false, true]) : none}
<h2>By client</h2>
${clients.length ? table(["Client", "Connections"], clients, [false, true]) : none}
${data.months.length > 1 ? `<h2>Users by month (estimate)</h2>\n${table(["Month", "Users"], data.months.map((m) => [esc(m.month), num(m.users)]), [false, true])}` : ""}
<p class="muted">Users are estimated with a HyperLogLog of a keyed hash of IP, <code>?u=</code> and client kind; no IPs, hashes or queries are stored.
Clients that call from a shared server (such as claude.ai) count as one user unless <code>?u=</code> is set. Updated every 10 minutes.
${esc(new Date(now).toISOString().slice(0, 16).replace("T", " "))} UTC</p>`);
}

function allowView(ip: string, now: number): boolean {
  const list = (views.get(ip) ?? []).filter((t) => now - t < 60_000);
  if (list.length >= PAGE_RATE_PER_MIN) return false;
  list.push(now);
  views.set(ip, list);
  if (views.size > 5_000) views.clear();
  return true;
}

export async function handleUsage(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const now = Date.now();
  const ip = String(req.headers["x-real-ip"] ?? req.socket?.remoteAddress ?? "");
  const send = (status: number, html: string, cache: string) => {
    res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": cache, "x-robots-tag": "noindex" });
    res.end(html);
  };
  if (!allowView(ip, now)) return send(429, page("<p>Too many requests. Try again in a minute.</p>"), "no-store");
  const store = storeFromEnv();
  if (!store) return send(200, page('<h1>jp-law-mcp usage</h1><p class="muted">Counting is not set up (no store configured).</p>'), "no-store");
  try {
    send(200, renderUsage(await fetchUsage(store, now), now), "public, s-maxage=600, stale-while-revalidate=600");
  } catch (e) {
    console.error(JSON.stringify({ t: "usage-page", error: String(e).slice(0, 120) }));
    send(502, page("<p>Could not read the usage store. Try again later.</p>"), "no-store");
  }
}
