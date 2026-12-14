#!/usr/bin/env node
/**
 * 試験公開の接続先の利用数（src/usage.ts が数えたもの）を表で出す。
 *
 *   node scripts/usage_report.mjs [--days 30]
 *
 * 保存先は環境変数 KV_REST_API_URL・KV_REST_API_TOKEN（または UPSTASH_REDIS_REST_URL・UPSTASH_REDIS_REST_TOKEN）。
 * なければ .env.local から読む（`npx vercel env pull .env.local` で Vercel の設定を取ってこられる）。
 * 利用者数は HyperLogLog の見積もり（誤差 1% 程度）。共有の送信元（claude.ai など）で ?u= を付けない人はまとめて 1 人。
 */
import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values: a } = parseArgs({ options: { days: { type: "string", default: "30" } } });

function env() {
  const e = { ...process.env };
  if (existsSync(".env.local")) {
    for (const line of readFileSync(".env.local", "utf-8").split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*"?([^"]*)"?\s*$/.exec(line);
      if (m && e[m[1]] === undefined) e[m[1]] = m[2];
    }
  }
  const url = e.KV_REST_API_URL ?? e.UPSTASH_REDIS_REST_URL;
  const token = e.KV_REST_API_TOKEN ?? e.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    console.error("保存先がありません: KV_REST_API_URL・KV_REST_API_TOKEN を設定するか .env.local に置いてください");
    process.exit(2);
  }
  return { url: url.replace(/\/+$/, ""), token };
}

async function pipeline(store, cmds) {
  const r = await fetch(`${store.url}/pipeline`, {
    method: "POST",
    headers: { authorization: `Bearer ${store.token}`, "content-type": "application/json" },
    body: JSON.stringify(cmds),
  });
  if (!r.ok) throw new Error(`Upstash ${r.status}: ${await r.text()}`);
  return (await r.json()).map((x) => {
    if (x.error) throw new Error(x.error);
    return x.result;
  });
}

const jstDay = (t) => new Date(t + 9 * 3_600_000).toISOString().slice(0, 10);
const days = [];
for (let i = Number(a.days) - 1; i >= 0; i--) days.push(jstDay(Date.now() - i * 86_400_000));
const months = [...new Set(days.map((d) => d.slice(0, 7)))];

const store = env();
const res = await pipeline(store, [
  ...days.flatMap((d) => [["HGETALL", `u:d:${d}`], ["PFCOUNT", `u:du:${d}`]]),
  ...months.map((m) => ["PFCOUNT", `u:mu:${m}`]),
]);

const top = (h, prefix, n = 3) => Object.entries(h).filter(([k]) => k.startsWith(prefix))
  .map(([k, v]) => [k.slice(prefix.length), Number(v)]).sort((x, y) => y[1] - x[1]).slice(0, n)
  .map(([k, v]) => `${k} ${v}`).join(", ");

const total = {};
console.log("日付        呼出  利用者  接続  制限  混雑  多いツール / クライアント");
days.forEach((d, i) => {
  const flat = res[2 * i] ?? [];
  const h = {};
  for (let j = 0; j < flat.length; j += 2) h[flat[j]] = flat[j + 1];
  for (const [k, v] of Object.entries(h)) total[k] = (total[k] ?? 0) + Number(v);
  const n = (k) => String(Number(h[k] ?? 0)).padStart(4);
  if (!flat.length && !res[2 * i + 1]) return;
  console.log(`${d}  ${n("calls")}  ${String(res[2 * i + 1]).padStart(6)}  ${n("init")}  ${n("limited")}  ${n("busy")}  ` +
    `${top(h, "tool:")}${top(h, "client:") ? " / " + top(h, "client:") : ""}`);
});
console.log(`\n${a.days} 日の合計: 呼出 ${total.calls ?? 0}、接続 ${total.init ?? 0}、制限 ${total.limited ?? 0}、混雑 ${total.busy ?? 0}`);
console.log(`ツール: ${top(total, "tool:", 20) || "なし"}`);
console.log(`クライアント: ${top(total, "client:", 10) || "なし"}`);
months.forEach((m, i) => console.log(`${m} の利用者（見積もり）: ${res[2 * days.length + i]}`));
