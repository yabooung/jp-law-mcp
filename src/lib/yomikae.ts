/**
 * 読替え規定の知らせ。ある対象についてだけ、この条の期間・割合・人数などが別の数値に読み替えられることを、
 * 対象と、読み替えた後の文の一部とともに示す。その件が対象に当たるかは判定しない。
 */
import { articleLabel } from "./article.js";
import type { Reading, Yomikae } from "../sources/yomikae.js";

const MAX_GROUPS = 8;
const MAX_SCOPES = 12;
const FULL_SCOPES = 3;
const SHORT_SCOPE = 50;
const MAX_CHANGES = 4;
const MAX_WORDS = 90;
const AROUND = 20;
const BRIEF_ROWS = 3;
const BRIEF_WORDS = 40;
const BRIEF_SCOPE = 60;

const squash = (s: string) => s.replace(/\s+/g, "");
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);

/** いちばん外側の括弧書き（括弧を含む） */
function parens(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "（" && depth++ === 0) start = i;
    else if (s[i] === "）" && depth > 0 && --depth === 0) out.push(s.slice(start, i + 1));
  }
  return out;
}

const QUANTITY = /[〇一二三四五六七八九十百千万]+(?:分の[〇一二三四五六七八九十百千]+|年|月|日|週間|箇月|円|人|歳|倍|割)/g;
const OMIT = "…（中略）…";

function shorten(s: string, other: string, max: number): string {
  if (s.length <= max) return s;
  const theirs = new Set(other.match(QUANTITY));
  const news = [...s.matchAll(QUANTITY)].filter((m) => !theirs.has(m[0]));
  const long = Math.ceil(max * 0.7);
  const short = max - long;
  const end = (m: RegExpExecArray) => m.index + m[0].length;
  if (news.every((m) => end(m) <= long || m.index >= s.length - short)) return s.slice(0, long) + OMIT + s.slice(-short);
  if (news.every((m) => end(m) <= max)) return `${s.slice(0, max)}…`;
  const first = news.find((m) => end(m) > short)!;
  const from = Math.min(Math.max(short, first.index - AROUND), s.length - long);
  return `${s.slice(0, short)}${from > short ? OMIT : ""}${s.slice(from, from + long)}${from + long < s.length ? "…" : ""}`;
}

/**
 * 【前→後】。長い字句を途中で切ると括弧の掛かり方を読み違えるので、読替えで変わらない括弧書きと、読替えでなくなる括弧書きを「（略）」にする。
 * 後の字句にだけある括弧書きは、変わった数値が入っていることがあるので略さない。それでも長ければ、相手にない数値のある所を残して中ほどを省く。
 */
function pair(from: string, to: string, max: number): string {
  const short = (s: string, gone: string[]) => gone.reduce((t, p) => t.replace(p, "（略）"), s);
  let [a, b] = [from, to];
  if (Math.max(a.length, b.length) > max) {
    const [pa, pb] = [parens(from), parens(to)];
    a = short(from, pa.filter((p) => p.length > 10 && (pb.length === 0 || pb.includes(p))));
    b = short(to, pb.filter((p) => p.length > 10 && pa.includes(p)));
  }
  return `【${shorten(a, b, max)}→${shorten(b, a, max)}】`;
}

/** renderArticle の行を項ごとの本文に（2 項以降は行頭に項番号がある） */
export function paragraphs(lines: string[]): string[] {
  const out = [""];
  for (const l of lines.slice(1)) {
    const m = /^([0-9０-９]+)　/.exec(l);
    if (m) out.push("");
    out[out.length - 1] += squash(m ? l.slice(m[0].length) : l);
  }
  return out;
}

/** 「…の日から【七日→三日】以内に…」。いまの条文に読替え前の字句がなければ undefined（索引を作った後に改正された） */
function change(paras: string[], c: Reading["changes"][number]): string | undefined {
  const i = c.paragraph ? c.paragraph - 1 : paras.findIndex((p) => p.includes(c.from));
  const text = paras[i];
  const at = text?.indexOf(c.from) ?? -1;
  if (at < 0) return undefined;
  const end = at + c.from.length;
  const before = text.slice(Math.max(0, at - AROUND), at);
  const after = text.slice(end, end + AROUND);
  return `${paras.length > 1 ? `第${i + 1}項` : ""}「${at > AROUND ? "…" : ""}${before}${pair(c.from, c.to, MAX_WORDS)}${after}${end + AROUND < text.length ? "…" : ""}」`;
}

type TitleOf = (lawId: string) => string | undefined;

/** この条の読替え。同じ法令、その施行令・施行規則、ほかの法令の順 */
function ranked(y: Yomikae, lawId: string, article: string, titleOf: TitleOf): Reading[] {
  const own = titleOf(lawId) ?? lawId;
  const rank = (r: Reading) => (r.lawId === lawId ? 0 : (titleOf(r.lawId) ?? "").startsWith(own) ? 1 : 2);
  return y.of(lawId, article).sort((a, b) => rank(a) - rank(b));
}

const whereIn = (lawId: string, titleOf: TitleOf) => (r: Reading) =>
  `${r.lawId === lawId ? "この法令の" : titleOf(r.lawId) ?? r.lawId}${articleLabel(r.article)}第${r.paragraph}項`;

/**
 * 条文の一部だけを見せるツール（検索・引用確認）用の 1 行。見せた文 shown の中の数値を読み替えるものだけを挙げる。
 * paragraph は shown のある項（分からなければ省く）。
 */
export function yomikaeBrief(y: Yomikae, lawId: string, article: string, shown: string, titleOf: TitleOf, paragraph?: number, asof?: string): string | undefined {
  const text = squash(shown);
  const where = whereIn(lawId, titleOf);
  const rows = ranked(y, lawId, article, titleOf).flatMap((r) => {
    const hits = r.changes.filter((c) => (!c.paragraph || !paragraph || c.paragraph === paragraph) && text.includes(c.from));
    return hits.length ? [`${hits.slice(0, BRIEF_ROWS).map((c) => pair(c.from, c.to, BRIEF_WORDS)).join("")}${cut(r.scope, BRIEF_SCOPE) || "対象は規定を参照"}（${where(r)}）`] : [];
  });
  if (rows.length === 0) return undefined;
  return `⚠ 読替え（次の対象に当たるときだけ${asof ? `。${asof} の時点にその規定があったとは限りません` : ""}）: ${rows.slice(0, BRIEF_ROWS).join("／")}${rows.length > BRIEF_ROWS ? `／ほか ${rows.length - BRIEF_ROWS} 件（${articleLabel(article)}を get_article で読むと一覧が出ます）` : ""}`;
}

/** get_article 用。lines は返す条文（renderArticle の結果） */
export function yomikaeNotes(y: Yomikae, lawId: string, article: string, lines: string[], titleOf: TitleOf, asof?: string): string[] {
  const paras = paragraphs(lines);
  const where = whereIn(lawId, titleOf);
  // 同じ読替えはまとめる
  const groups = new Map<string, Reading[]>();
  for (const r of ranked(y, lawId, article, titleOf)) {
    const changes = r.changes.map((c) => change(paras, c)).filter((c) => c !== undefined);
    if (changes.length === 0) continue;
    const key = changes.slice(0, MAX_CHANGES).join("、") + (changes.length > MAX_CHANGES ? ` ほか ${changes.length - MAX_CHANGES} か所` : "");
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  if (groups.size === 0) return [];
  const out = ["⚠ 読替え: 次の対象に当たるときだけ、この条の数値が【前→後】のように読み替えられます。当たらない件に、この読替えは及びません。"];
  for (const [key, rs] of [...groups].slice(0, MAX_GROUPS)) {
    const max = rs.length > FULL_SCOPES ? SHORT_SCOPE : Infinity;
    out.push(`- ${key}｜対象: ${rs.slice(0, MAX_SCOPES).map((r) => `${cut(r.scope, max) || "規定を参照"}（${where(r)}）`).join("／")}${rs.length > MAX_SCOPES ? `／ほか ${rs.length - MAX_SCOPES} 件` : ""}`);
  }
  const more = [...groups.values()].slice(MAX_GROUPS).flat();
  if (more.length) out.push(`- ほかに読み替える規定 ${more.length} 件: ${more.slice(0, MAX_SCOPES).map(where).join("、")}${more.length > MAX_SCOPES ? " など" : ""}`);
  out.push(`対象に当たるかは、読替えを定めている条を get_article で読んで確かめてください（e-Gov スナップショット ${y.snapshot} の本則から自動で拾ったもの。表や附則による読替えなど、拾い漏れがあります${asof ? `。${asof} の時点にその規定があったとは限りません` : ""}）。`);
  return out;
}
