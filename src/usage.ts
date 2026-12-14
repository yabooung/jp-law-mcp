/**
 * 試験公開の接続先（Vercel）の利用数を 1 日ごとに数える。npm・ローカル版（stdio）はこのファイルを使わず、何も送らない。
 *
 * 保存先は Upstash Redis（REST）。環境変数 KV_REST_API_URL・KV_REST_API_TOKEN（Vercel の Upstash 連携が入れる名前）
 * か UPSTASH_REDIS_REST_URL・UPSTASH_REDIS_REST_TOKEN がなければ何もしない。
 *
 * 数えるもの（日付は日本時間、KEEP_DAYS 日で消える）:
 *   u:d:<日付>   ハッシュ: calls（受け付けたツール呼び出し）, tool:<名前>, init（接続の開始）, client:<種別>,
 *                limited（回数制限で断った要求）, busy（混雑で断った要求）
 *   u:du:<日付>  その日にツールを呼んだ利用者の数（HyperLogLog）
 *   u:mu:<年月>  その月にツールを呼んだ利用者の数（HyperLogLog）
 * 利用者は「送信元 IP + ?u= + クライアント種別」を秘密の鍵で HMAC にしてから HyperLogLog に入れる。HyperLogLog は
 * 数の見積もりしか持たないので、IP もハッシュも保存されない。claude.ai のように運営側のサーバーから呼ぶクライアントは
 * 利用者全員の IP が同じなので、?u= を付けない人はまとめて 1 人になる（利用者数は目安）。
 * 自分たちの確認（?u=jp-law-mcp-smoke）は数えない。
 *
 * 記録は要求を受け付けた時点で 1 回送る（ツールの処理と並んで進み、応答を待たせない）。Vercel では関数が応答のあとに
 * 止まっても送り終えるよう waitUntil に渡す。失敗しても応答には影響しない（USAGE_TIMEOUT_MS で打ち切る）。
 */
import { createHmac } from "node:crypto";

export const SELF_TAG = "jp-law-mcp-smoke";
const KEEP_DAYS = 400;
const USAGE_TIMEOUT_MS = 1500;
const NAME = /^[A-Za-z][A-Za-z0-9._-]{0,39}$/;

export interface UsageEvent {
  /** accepted: 受け付けた / limited: 回数制限で断った / busy: 混雑で断った */
  outcome: "accepted" | "limited" | "busy";
  /** tools/call のツール名（まとめて送られたときは全部） */
  tools: string[];
  /** initialize の clientInfo.name（なければ空） */
  initClient?: string;
  ip: string;
  /** 接続 URL の ?u= */
  user: string;
  ua: string;
  now: number;
}

export interface UsageStore {
  url: string;
  token: string;
  secret: string;
}

export function storeFromEnv(env: NodeJS.ProcessEnv = process.env): UsageStore | null {
  const url = env.KV_REST_API_URL ?? env.UPSTASH_REDIS_REST_URL;
  const token = env.KV_REST_API_TOKEN ?? env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  return { url: url.replace(/\/+$/, ""), token, secret: env.JP_LAW_MCP_USAGE_SECRET || token };
}

/** 種別の名前: 英字で始まる 40 字までの英数字・. _ - を小文字にしたもの。それ以外は "other" */
export function kind(name: string | undefined): string {
  const s = (name ?? "").trim();
  return NAME.test(s) ? s.toLowerCase() : "other";
}

/** User-Agent の最初の名前（"Claude-User/1.0 (...)" → "claude-user"） */
export function clientKind(ua: string): string {
  return kind(/^[^\s/;(]+/.exec(ua.trim())?.[0]);
}

/** 日本時間の日付 YYYY-MM-DD */
export function jstDay(now: number): string {
  return new Date(now + 9 * 3_600_000).toISOString().slice(0, 10);
}

/** 1 回の要求を Redis のコマンド列にする。数えないものは空 */
export function usageCommands(e: UsageEvent, secret: string): string[][] {
  if (e.user === SELF_TAG) return [];
  const day = jstDay(e.now);
  const d = `u:d:${day}`;
  const cmds: string[][] = [];
  const incr = (field: string, n = 1) => cmds.push(["HINCRBY", d, field, String(n)]);
  if (e.outcome === "limited") incr("limited");
  if (e.outcome === "busy") incr("busy");
  if (e.outcome === "accepted") {
    if (e.initClient !== undefined) {
      incr("init");
      incr(`client:${e.initClient ? kind(e.initClient) : clientKind(e.ua)}`);
    }
    if (e.tools.length) {
      incr("calls", e.tools.length);
      for (const t of e.tools) incr(`tool:${kind(t)}`);
      const id = createHmac("sha256", secret).update(`${e.ip}|${e.user}|${clientKind(e.ua)}`).digest("hex").slice(0, 32);
      const du = `u:du:${day}`;
      const mu = `u:mu:${day.slice(0, 7)}`;
      cmds.push(["PFADD", du, id], ["PFADD", mu, id], ["EXPIRE", du, String(KEEP_DAYS * 86_400)],
        ["EXPIRE", mu, String((KEEP_DAYS + 31) * 86_400)]);
    }
  }
  if (cmds.length) cmds.push(["EXPIRE", d, String(KEEP_DAYS * 86_400)]);
  return cmds;
}

type Ctx = { waitUntil?: (p: Promise<unknown>) => void };

/** Vercel の要求の文脈（@vercel/functions の waitUntil が使うのと同じ入口）。Vercel の外では undefined */
function vercelContext(): Ctx | undefined {
  const holder = (globalThis as Record<symbol, { get?: () => Ctx | undefined } | undefined>)[
    Symbol.for("@vercel/request-context")
  ];
  return holder?.get?.();
}

/** 記録を送る。保存先がないとき・数えないときは何もしない。失敗はログに 1 行出すだけ */
export function recordUsage(e: UsageEvent, store: UsageStore | null = storeFromEnv(),
  send: typeof fetch = fetch): Promise<void> | undefined {
  if (!store) return undefined;
  const cmds = usageCommands(e, store.secret);
  if (!cmds.length) return undefined;
  const p = send(`${store.url}/pipeline`, {
    method: "POST",
    headers: { authorization: `Bearer ${store.token}`, "content-type": "application/json" },
    body: JSON.stringify(cmds),
    signal: AbortSignal.timeout(USAGE_TIMEOUT_MS),
  }).then(
    (r) => {
      if (!r.ok) console.error(JSON.stringify({ t: "usage", status: r.status }));
    },
    (err: unknown) => console.error(JSON.stringify({ t: "usage", error: String(err).slice(0, 120) })),
  );
  vercelContext()?.waitUntil?.(p);
  return p;
}
