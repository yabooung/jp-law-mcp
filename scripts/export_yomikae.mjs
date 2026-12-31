/**
 * 数字の変わる読替え規定の索引（data/yomikae.json.gz）を、全法令のスナップショットから作る。
 *
 *   node scripts/export_yomikae.mjs [work/main_texts.json.gz] [data/yomikae.json.gz]
 *
 * 「第N条中「A」とあるのは「B」とする／と読み替える」を本則から機械的に拾い、読み替えられる側の条から引けるようにする。
 * - 残すのは、期間・割合・人数・金額などの数値が A と B で違うものだけ（条・項・号の番号、法令番号、年月日の違いは数えない）
 * - 読み替えられる条の本文に A がそのままあるものだけ（条の取り違えを落とす）
 * - 表による読替え（「次の表の上欄に掲げる…」）はスナップショットに表がないので入らない
 * 入力は scripts/export_texts.py が検索DBから書き出す本則の本文。毎日の更新では scripts/refresh_data.py が続けて動かす。
 * 先に tsc で build/ を作っておく。同じ入力からは同じバイト列ができる。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

import { kanjiToNumber } from "../build/lib/article.js";
import { LawNames } from "../build/sources/names.js";

const SCOPE_MAX = 110; // これより長い前置きは中ほどを省く
const SCOPE_TAIL = 35;
const N = "[〇一二三四五六七八九十百千]+";
const squash = (s) => s.replace(/\s+/g, "");

// ---- 数値 ----
const NUM = "[0-9０-９〇一二三四五六七八九十百千万億兆][0-9０-９〇一二三四五六七八九十百千万億兆・．.，,]*";
const NOT_QUANTITY = new RegExp(
  `(?:明治|大正|昭和|平成|令和)(?:元|${NUM})年(?:度|(?:${NUM}月)?(?:${NUM}日)?)|第${NUM}(?:条|項|号|章|節|款|目|編|表|種|級|類|欄|区分|期|回|次)(?:の${NUM})*|前${NUM}(?:条|項|号)|別表第${NUM}(?:の${NUM})*|二人?以上(?:ある|の|が)`, "g");
const QUANTITY = new RegExp(
  `${NUM}分の${NUM}|${NUM}(?=年|月|日|週|箇月|か月|ヶ月|時間|分|秒|人|名|円|歳|倍|回|個|台|頭|株|口|割|％|%|パーセント|メートル|平方|立方|トン|キロ|グラム|リットル|センチ|ミリ|以上|以下|未満|を超え|を乗じ|を下)|過半数|半数`, "g");
const quantities = (s) => (s.replace(NOT_QUANTITY, "＃").match(QUANTITY) ?? []).sort().join("|");

// ---- 法令名 ----
const names = LawNames.load();
const oneId = (hits) => {
  for (const kinds of [["canonical", "abbrev"], ["old_name", "alias"]]) {
    const ids = [...new Set(hits.filter((h) => kinds.includes(h.kind)).map((h) => h.lawId))];
    if (ids.length === 1) return ids[0];
  }
  return undefined;
};

/** その法令の中の略称（「…法（昭和…号。以下「法」という。）」）。施行令・施行規則の「法」「令」は題名からも補う */
function aliases(title, body) {
  const out = new Map();
  const parent = /^(.+?)(施行令|施行規則)$/.exec(title);
  if (parent) {
    const act = oneId(names.lookup(parent[1]));
    const order = parent[2] === "施行規則" && oneId(names.lookup(`${parent[1]}施行令`));
    if (act) out.set("法", act);
    if (order) out.set("令", order);
  }
  for (const m of body.matchAll(/([^（）「」。、]{2,80})（([^（）「」]{0,60})以下(?:この[^「」（）]{1,15}において)?(?:単に)?「([^「」]{1,20})」という/g)) {
    if (/改正前|旧|廃止前/.test(m[1]) || /^旧/.test(m[3])) { out.set(m[3], null); continue; }
    const id = oneId(names.longestSuffix(m[1])?.hits ?? []);
    if (id) out.set(m[3], id);
  }
  return out;
}

// ---- 文の分解 ----
/** 括弧書きを除いた地の文と、いちばん外側の「」の中身の並び */
function tokens(s) {
  const out = [{ text: "" }];
  let paren = 0;
  let quote = 0;
  let buf = "";
  for (const c of s) {
    if (quote) {
      if (c === "「") quote++;
      if (c === "」" && --quote === 0) { if (!paren) out.push({ quote: buf }, { text: "" }); continue; }
      buf += c;
    } else if (c === "「") { quote = 1; buf = ""; }
    else if (c === "（") paren++;
    else if (c === "）") paren = Math.max(0, paren - 1);
    else if (!paren) out[out.length - 1].text += c;
  }
  return out;
}

// 参照と参照のあいだがこれだけなら、ひと続きの列挙
const GAP = new RegExp(`^(?:[、・]|及び|並びに|又は|若しくは|から|まで|の規定|本文|ただし書|前段|後段|各号|第${N}号(?:の${N})*|[イロハニホヘトチリヌ])*$`);
const REF = new RegExp(`第(${N})条((?:の${N})*)|第(${N})項|同条|同項|前条|次条|前(${N})条|前項|次項|前(${N})項`, "g");

/** 文字列の末尾の法令名を法令IDに。決まらない名前・改正前の法令は null */
function lawAtEnd(before, own) {
  let name = "";
  let id;
  for (const [a, i] of own.aliases) {
    if (before.endsWith(a) && a.length > name.length && !(a.length === 1 && /[一-龥]$/.test(before.slice(0, -1)))) { name = a; id = i; }
  }
  const hit = names.longestSuffix(before);
  if (hit && hit.name.length > name.length) { name = hit.name; id = oneId(hit.hits); }
  return !id || /(?:改正前の?|改正後の?|旧|新|廃止前の?)$/.test(before.slice(0, before.length - name.length)) ? null : id;
}

/** 「同法」「同令」が指す、その前で最後に出た法令 */
function sameLaw(before, kind, own) {
  const re = kind === "法" ? /(?:法律|法)(?=第|の|に|を|は|又|及|、|中)/g : /(?:令|規則|規程)(?=第|の|に|を|は|又|及|、|中)/g;
  for (const m of [...before.matchAll(re)].reverse()) {
    const head = before.slice(0, m.index + m[0].length);
    if (/(?:同|この|当該)(?:法律|法|政令|令|省令|府令|規則|規程)$/.test(head)) continue;
    return lawAtEnd(head, own);
  }
  return null;
}

/** 地の文から条の参照を順に読む。st は文をまたいで持ち越す状態（これまでの地の文と、最後の参照） */
function parseRefs(t, st, own) {
  const refs = [];
  let end = 0;
  const lawAt = (at, enumerated) => {
    const before = st.text + t.slice(0, at);
    if (/附則$/.test(before)) return null;
    if (/この(?:法律|政令|省令|府令|規則|命令)$/.test(before)) return own.id;
    const same = /同(法|令|政令|省令|府令|規則|勅令|規程)$/.exec(before);
    if (same) return sameLaw(before.slice(0, same.index), same[1], own);
    if (/[法令則律程]$/.test(t.slice(0, at))) return lawAtEnd(before, own);
    return enumerated ? refs[refs.length - 1].law : own.id;
  };
  for (const m of t.matchAll(REF)) {
    const gap = t.slice(end, m.index);
    const chained = refs.length > 0 && GAP.test(gap);
    const last = st.last;
    let r;
    let more = [];
    if (m[1]) {
      const art = [m[1], ...m[2].split("の").filter(Boolean)].map(kanjiToNumber).join("_");
      r = { law: lawAt(m.index, chained), art };
    } else if (m[3]) {
      const para = kanjiToNumber(m[3]);
      if (refs.length && gap === "" && refs[refs.length - 1].para === undefined) {
        refs[refs.length - 1].para = para;
        end = m.index + m[0].length;
        continue;
      }
      r = chained ? { ...refs[refs.length - 1], para } : { law: own.id, art: own.art, para };
    } else if (m[0] === "同条") r = last ? { ...last, para: undefined } : { law: null };
    else if (m[0] === "同項") r = last ? { ...last } : { law: null };
    else if (/条$/.test(m[0])) {
      const i = own.order.indexOf(own.art);
      const k = m[4] ? kanjiToNumber(m[4]) : 1;
      const arts = m[0] === "次条" ? own.order.slice(i + 1, i + 2) : own.order.slice(Math.max(0, i - k), i);
      if (!arts.length) continue;
      [r, ...more] = arts.map((art) => ({ law: own.id, art }));
    } else {
      const k = m[5] ? kanjiToNumber(m[5]) : 1;
      const paras = m[0] === "次項" ? [own.para + 1] : Array.from({ length: k }, (_, i) => own.para - k + i).filter((p) => p > 0);
      if (!paras.length) continue;
      [r, ...more] = paras.map((para) => ({ law: own.id, art: own.art, para }));
    }
    // 「第三条から第五条まで」「第一項から第三項まで」の間を補う
    if (chained && /から$/.test(gap) && t.slice(m.index + m[0].length).match(new RegExp(`^(?:第${N}項)?(?:第${N}号)?まで`))) {
      const a = refs[refs.length - 1];
      if (a.art === r.art && a.para && r.para) for (let p = a.para + 1; p < r.para; p++) refs.push({ ...a, para: p, chain: true });
      else {
        const order = own.orderOf(r.law);
        for (const art of order.slice(order.indexOf(a.art) + 1, Math.max(0, order.indexOf(r.art)))) refs.push({ law: r.law, art, chain: true });
      }
    }
    r.chain = chained;
    r.at = m.index;
    refs.push(r, ...more.map((x) => ({ ...x, chain: true, at: m.index })));
    st.last = refs[refs.length - 1];
    end = m.index + m[0].length;
  }
  st.text += `${t}＃`; // ＃ は「」の跡
  return refs;
}

/** 末尾のひと続きの列挙（「第三条及び第四条の規定」） */
function lastChain(refs) {
  let i = refs.length - 1;
  while (i > 0 && refs[i].chain) i--;
  return refs.slice(Math.max(0, i));
}

// 読み替える条の指定が始まる直前まで（ここまでが、どの対象に適用・準用するかを書いた前置き）
const LEAD = /^.*(?:。|場合において、?|ついては、?|関しては、?|場合には、?|においては、?|あつては、?|あっては、?|ときは、?|の規定は、?)/s;

/** 1 項（または 1 号）の文から [{ref, from, to}] と前置きを取り出す */
export function readings(text, own) {
  const st = { text: "", last: undefined };
  const toks = tokens(text);
  const out = [];
  let pending = [];
  let targets = [];
  let intro = [];
  let recent = [];
  let lead = "";
  for (let i = 0; i < toks.length; i += 2) {
    const t = toks[i].text;
    const refs = parseRefs(t, st, own);
    const q = toks[i + 1]?.quote;
    const next = toks[i + 2]?.text ?? "";
    const opened = pending.length > 0 && /^とあるのは/.test(t);
    if (opened && !t.includes("。") && q !== undefined && !/^とあ(?:るのは|り)/.test(next)) { // 読み替えた後の字句
      const qualifier = t.replace(/^とあるのは、?/, "");
      for (const p of pending) for (const ref of p.targets) out.push({ ref, from: p.from, to: (qualifier ? `（${qualifier}）` : "") + q, lead });
      recent = pending.flatMap((p) => p.targets);
      pending = [];
      continue;
    }
    if (opened) pending = [];
    if (q === undefined) break;
    const start = (LEAD.exec(t)?.[0] ?? "").length;
    if (start) {
      const sentences = t.slice(0, start).split("。").filter(Boolean);
      const tail = sentences.pop();
      lead = /^この場合において、?$/.test(tail) ? sentences.pop() ?? "" : tail;
      const before = refs.filter((r) => (r.at ?? 0) < start);
      if (before.length) intro = lastChain(before);
      targets = [];
    }
    if (!/^とあ(?:るのは|り)/.test(next)) continue;
    const locator = refs.filter((r) => (r.at ?? 0) >= start);
    if (/これらの規定中/.test(t.slice(start))) targets = start ? intro : recent;
    else if (!locator.length && !targets.length) targets = intro;
    else if (locator.length) targets = locator;
    pending.push({ from: q, targets });
  }
  return out;
}

/** 前置きから、だれ・何についての読替えかを短く。準用は、その条を含む「…の規定は、Xについて」の X */
function scopeOf(lead, ref, previous) {
  let s = lead.replace(/^(?:ただし|また|なお)、/, "");
  if (/準用/.test(s) && !/適用については、?$/.test(s)) {
    const parts = s.split(/の規定は、?|に関する規定は、?/);
    const k = parts.length > 2 ? parts.slice(0, -1).findIndex((p) => p.includes(`第${toKanji(ref.art)}`)) : 0;
    const object = parts[Math.max(0, k) + 1];
    if (object && !/の規定を/.test(object)) s = `${object.replace(/(?:について|に関し|につき|に)(?:、[^、]*第.*|、?(?:それぞれ)?準用する.*)$/s, "")}に準用`;
  } else {
    const who = new RegExp(`^(.+?)(?:における|についての|に対する)(?=[一-龥ァ-ヶー]{0,40}(?:第${N}条|前${N}?[条項]|同[条項]))`).exec(s);
    s = who ? who[1] : s.replace(/(?:の規定)?の適用については、?$/, "の適用").replace(/については、?$/, "について").replace(/(?:には|は)、?$/, "");
  }
  s = s.replace(/[、。]+$/, "");
  // 「前項の場合」だけでは分からないので、前項の書き出しを添える
  if (/^前項(?:の場合|の規定|に規定する場合)/.test(s) && s.length <= 20 && previous) s += `（前項: ${tokens(previous).map((x) => x.text ?? `「${x.quote}」`).join("").slice(0, 60)}…）`;
  return s.length > SCOPE_MAX ? `${s.slice(0, SCOPE_MAX - SCOPE_TAIL)}…${s.slice(-SCOPE_TAIL)}` : s;
}
function toKanji(art) {
  const digit = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
  const one = (n) => [[1000, "千"], [100, "百"], [10, "十"]].reduce((s, [u, c]) => {
    const d = Math.floor(n / u) % 10;
    return s + (d ? (d > 1 ? digit[d] : "") + c : "");
  }, "") + digit[n % 10];
  const [h, ...rest] = art.split("_").map(Number);
  return `${one(h)}条${rest.map((r) => `の${one(r)}`).join("")}`;
}

// ---- 全法令 ----
/** texts（形は src/sources/snapshot.ts の Texts）→ {snapshot, laws: {読み替えられる法令: {条: [[読み替える法令, 条, 項, 対象, [[項, A, B]…]]…]}}} */
export function build(texts) {
  const bodies = new Map(); // `${law}/${art}` → [[項, 本文]]
  const orders = new Map();
  for (const [id, law] of Object.entries(texts.laws)) {
    orders.set(id, law[5].map(([a]) => a));
    for (const [art, paras] of law[5]) bodies.set(`${id}/${art}`, paras.map(([n, t, items]) => [n, squash(t + items.map(([, b]) => b).join(""))]));
  }
  const holds = (ref, from) => ref.law && bodies.get(`${ref.law}/${ref.art}`)?.some(([n, b]) => (ref.para === undefined || n === ref.para) && b.includes(from));
  const laws = {};
  const stat = { numeric: 0, matched: 0 }; // 数値の変わる読替えと、そのうち条に結び付いたもの
  for (const [id, law] of Object.entries(texts.laws)) {
    const body = law[5].flatMap(([, ps]) => ps.flatMap(([, t, items]) => [t, ...items.map(([, b]) => b)]));
    if (!body.some((t) => t.includes("とあるのは"))) continue;
    const local = aliases(law[0], body.join("\n"));
    for (const [art, paras] of law[5]) {
      for (const [para, text, items] of paras) {
        const own = { id, art, para, aliases: local, order: orders.get(id), orderOf: (l) => orders.get(l) ?? [] };
        for (const unit of [text, ...items.map(([, b]) => b)]) {
          if (!unit.includes("とあるのは")) continue;
          const found = new Map();
          for (const { ref, from, to, lead } of readings(squash(unit), own)) {
            if (!from || quantities(from) === quantities(to)) continue;
            const ok = Boolean(holds(ref, from));
            const key = `${from}\n${to}`;
            found.set(key, found.get(key) || ok);
            if (!ok) continue;
            const row = ((laws[ref.law] ??= {})[ref.art] ??= []);
            let e = row.find((x) => x[0] === id && x[1] === art && x[2] === para);
            if (!e) row.push(e = [id, art, para, scopeOf(lead, ref, paras.find(([n]) => n === para - 1)?.[1]), []]);
            const p = ref.para ?? 0;
            if (!e[4].some((x) => x[0] === p && x[1] === from && x[2] === to)) e[4].push([p, from, to]);
          }
          stat.numeric += found.size;
          stat.matched += [...found.values()].filter(Boolean).length;
        }
      }
    }
  }
  // 両側に数値があるもの（「A日」→「B日」）を先に
  const both = ([, a, b]) => (quantities(a) && quantities(b) ? 0 : 1);
  for (const rows of Object.values(laws).flatMap((l) => Object.values(l))) for (const e of rows) e[4].sort((a, b) => both(a) - both(b));
  const sorted = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
  return { data: { snapshot: texts.snapshot, jlawcite: texts.jlawcite, laws: sorted(Object.fromEntries(Object.entries(laws).map(([k, v]) => [k, sorted(v)]))) }, stat };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [input = "work/main_texts.json.gz", output = "data/yomikae.json.gz"] = process.argv.slice(2);
  const { data, stat } = build(JSON.parse(gunzipSync(readFileSync(input)).toString("utf-8")));
  const gz = gzipSync(Buffer.from(JSON.stringify(data)), { level: 9 });
  gz.fill(0, 4, 8); // mtime
  gz[9] = 255; // 作った OS の種類も入れない
  writeFileSync(output, gz);
  const arts = Object.values(data.laws).flatMap((l) => Object.values(l));
  console.log({ ...stat, laws: Object.keys(data.laws).length, articles: arts.length, provisions: arts.reduce((n, a) => n + a.length, 0), bytes: gz.length });
}
