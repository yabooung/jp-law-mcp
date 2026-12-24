/**
 * 附則の経過措置の知らせ。どの版が適用されるかは判定せず、確かめるべき附則を挙げるところまで。
 */
import { articleLabel } from "./article.js";
import { ASOF_MIN, type RevisionInfo } from "../sources/egov.js";
import type { TransitionClause, Transitions } from "../sources/transition.js";

const MAX_EXCERPTS = 3;
const MAX_GENERAL = 2;
const MAX_LABELS = 10;
const ERA: Record<string, number> = { 明治: 1867, 大正: 1911, 昭和: 1925, 平成: 1988, 令和: 2018 };
const DIGITS = "〇一二三四五六七八九";

/** 「三一」「三十一」「百五十一」「元」を数に（法令番号には位取りと十・百の両方の書き方がある） */
function numeral(s: string): number {
  if (s === "元") return 1;
  if (!/[十百千]/.test(s)) return Number([...s].map((c) => DIGITS.indexOf(c)).join(""));
  let total = 0;
  let cur = 0;
  for (const c of s) {
    const unit = { 十: 10, 百: 100, 千: 1000 }[c];
    if (unit) { total += (cur || 1) * unit; cur = 0; } else cur = DIGITS.indexOf(c);
  }
  return total + cur;
}

const LAW_NUM = /^(明治|大正|昭和|平成|令和)([元〇一二三四五六七八九十]+)年(?:([〇一二三四五六七八九十]+)月([〇一二三四五六七八九十]+)日)?(.+)$/;

/** 書き方の違う同じ法令番号を同じ鍵にし、番号の中の公布日を取り出す。読めなければ null */
export function parseLawNum(num: string): { key: string; date?: string } | null {
  const m = LAW_NUM.exec(num.trim());
  if (!m) return null;
  const year = ERA[m[1]] + numeral(m[2]);
  const rest = m[5].replace(/第([〇一二三四五六七八九十百千]+)号/, (_, n: string) => `第${numeral(n)}号`);
  const two = (n: number) => String(n).padStart(2, "0");
  return { key: `${year}|${rest}`, date: m[3] ? `${year}-${two(numeral(m[3]))}-${two(numeral(m[4]))}` : undefined };
}

interface Dated extends TransitionClause {
  /** この法令について分かっている施行日（改正履歴と法令番号で突き合わせたもの。早い順） */
  enforced: string[];
  /** 公布日（制定時の附則は法令の公布日） */
  promulgated: string;
  /** 改正履歴（ASOF_MIN 以降の版）に出てこない、それより前に公布された改正。ASOF_MIN より前に施行ずみとみる */
  old: boolean;
}

function dated(clauses: TransitionClause[], revisions: RevisionInfo[], enactedOn: string): Dated[] {
  const byKey = new Map<string, Set<string>>();
  for (const r of revisions) {
    const key = parseLawNum(r.amendment_law_num ?? "")?.key;
    if (!key || !r.amendment_enforcement_date) continue;
    if (!byKey.has(key)) byKey.set(key, new Set());
    byKey.get(key)!.add(r.amendment_enforcement_date);
  }
  return clauses.map((c) => {
    const n = parseLawNum(c.amendNum);
    const enforced = [...(n ? byKey.get(n.key) ?? [] : [])].sort();
    const promulgated = n?.date ?? enactedOn;
    return { ...c, enforced, promulgated, old: revisions.length > 0 && enforced.length === 0 && promulgated < ASOF_MIN };
  });
}

/**
 * 改正の施行が asof の前か後か。一つの改正法でも条によって施行日が違い、どの条がどの日かはここでは分からないので、
 * 施行日が asof をまたぐもの・施行日が分からないものは "unknown" にする。
 */
function side(c: Dated, asof: string): "before" | "after" | "unknown" {
  if (c.old) return "before";
  if (c.promulgated > asof) return "after";
  if (c.enforced.length === 0) return "unknown";
  if (c.enforced[c.enforced.length - 1] <= asof) return "before";
  return c.enforced[0] > asof ? "after" : "unknown";
}

function supplLabel(c: TransitionClause): string {
  return c.supplArticle === "0" ? `附則第${c.paragraph}項` : `附則${articleLabel(c.supplArticle)}${c.paragraph > 1 ? `第${c.paragraph}項` : ""}`;
}

function source(c: Dated): string {
  const when = c.enforced.length ? `${c.enforced.slice(0, 4).join("・")}${c.enforced.length > 4 ? " ほか" : ""} 施行`
    : c.old ? `${ASOF_MIN} より前に施行` : `${c.promulgated} 公布、施行日は附則で確認`;
  return `${c.amendNum || "制定時の附則"}（${when}）${supplLabel(c)}`;
}

function list(clauses: Dated[], max: number): string[] {
  const out = clauses.slice(0, max).map((c) => `- ${source(c)}: ${c.excerpt}`);
  const rest = clauses.slice(max);
  if (rest.length) {
    out.push(`- ほか ${rest.length} 件: ${rest.slice(0, MAX_LABELS).map((c) => `${c.amendNum || "制定時"} ${supplLabel(c)}`).join("、")}${rest.length > MAX_LABELS ? " など" : ""}`);
  }
  return out;
}

const days = (d: string) => Date.parse(d) / 86_400_000;
const datesOf = (c: Dated) => (c.enforced.length ? c.enforced : [c.promulgated]);
const distance = (c: Dated, at: string) => Math.min(...datesOf(c).map((d) => Math.abs(days(d) - days(at))));
const nearest = (at: string) => (a: Dated, b: Dated) => distance(a, at) - distance(b, at);
const newest = (a: Dated, b: Dated) => b.promulgated.localeCompare(a.promulgated);

const scope = (t: Transitions) =>
  `どの版が適用されるかはここでは判定していません。附則の原文で確かめてください（${t.since} 年以降に公布された改正の附則のうち、e-Gov スナップショット ${t.snapshot} から自動で拾ったもの。拾い漏れがあり、経過措置を別の政令で定める場合は含みません）。`;

export interface TransitionQuery {
  lawId: string;
  article: string;
  revisions: RevisionInfo[];
  /** 法令の公布日（制定時の附則の日付に使う） */
  enactedOn: string;
}

/** get_article 用。asof がなければ 1 行、あれば抜粋つき */
export function transitionNotes(t: Transitions, q: TransitionQuery, asof?: string): string[] {
  const all = dated(t.clauses(q.lawId), q.revisions, q.enactedOn);
  const own = all.filter((c) => c.articles.includes(q.article));
  if (!asof) {
    if (own.length === 0) return [];
    const last = [...own].sort(newest)[0];
    return [`⚠ 経過措置: この条に触れる附則の経過措置が ${own.length} 件あります（最も新しいもの: ${source(last)}）。改正の施行日より前の申請・処分などには、改正前の条文が適用されることがあります。asof にその日を指定すると、附則の抜粋を示します。`];
  }
  const label = articleLabel(q.article);
  const group = (s: ReturnType<typeof side>) => own.filter((c) => side(c, asof) === s).sort(nearest(asof));
  const [before, after, unknown] = [group("before"), group("after"), group("unknown")];
  const general = all.filter((c) => c.articles.length === 0).sort(nearest(asof));
  const out = [`⚠ 経過措置の確認: 上は ${asof} に施行されていた条文で、その件に適用される条文とは限りません。申請・処分などが改正の施行日の前後にまたがるときは、附則により別の版が適用されることがあります。`];
  if (own.length === 0) out.push(`${label}を挙げた経過措置は、同梱のデータでは見つかりませんでした（ないとは限りません）。`);
  if (before.length) out.push(`${label}に触れる附則（${asof} までに施行された改正。施行日より前の申請などには、この版より前の条文が適用されることがある）:`, ...list(before, MAX_EXCERPTS));
  if (after.length) out.push(`${label}に触れる附則（${asof} より後に施行された改正。その施行後も、この版の条文が適用され続けることがある）:`, ...list(after, MAX_EXCERPTS));
  if (unknown.length) out.push(`${label}に触れる附則（施行日が ${asof} の前後に分かれるか、分からない改正。この条の施行日を附則で確かめること）:`, ...list(unknown, MAX_EXCERPTS));
  if (general.length) {
    out.push(`触れる条を特定できなかった経過措置 ${general.length} 件のうち、${asof} に近いもの（${label}に関係するとは限らない）:`,
      ...general.slice(0, MAX_GENERAL).map((c) => `- ${source(c)}: ${c.excerpt}`));
  }
  out.push(scope(t));
  return out;
}

/** compare_article 用: from の後、to までに施行された改正の附則 */
export function transitionBetween(t: Transitions, q: TransitionQuery, from: string, to: string): string[] {
  const own = dated(t.clauses(q.lawId), q.revisions, q.enactedOn).filter((c) => c.articles.includes(q.article))
    .filter((c) => !c.old && datesOf(c).some((d) => d > from && d <= to)).sort(newest);
  if (own.length === 0) return [];
  return [
    `⚠ 経過措置: この間の改正の附則に、${articleLabel(q.article)}に触れるものがあります。施行日より前の申請・処分などには旧の条文が適用されることがあります。`,
    ...list(own, MAX_EXCERPTS), scope(t),
  ];
}
