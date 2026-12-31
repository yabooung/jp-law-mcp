import { existsSync, readFileSync } from "node:fs";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { articleParagraphs } from "../src/lib/article.js";
import { yomikaeBrief, yomikaeNotes } from "../src/lib/yomikae.js";
import { createServer } from "../src/server.js";
import { EgovClient } from "../src/sources/egov.js";
import { Yomikae, defaultYomikae } from "../src/sources/yomikae.js";
import { collectArticles } from "../src/tools/search.js";

// 条文はすべて架空のもの
const A = "999AC0000000001";
const B = "999AC0000000002";
const C = "999CO0000000003";
const TITLES: Record<string, string> = { [A]: "見本市開催法", [B]: "巡回展示法", [C]: "見本市開催法施行令" };
const titleOf = (id: string) => TITLES[id];
const PARAS = ["主催者は、開催の日の七日前までに届け出なければならない。", "主催者は、会場に四人以上の係員を置かなければならない。一受付の係員"];
const Y = new Yomikae({
  snapshot: "2026-01-01",
  laws: { [A]: { "4": [
    [B, "9", 2, "巡回展示に準用", [[1, "七日", "三日"]]],
    [C, "2", 1, "屋外の見本市", [[2, "四人", "八人"]]],
    [A, "12", 1, "小規模見本市", [[1, "七日", "三日"], [2, "四人", "二人"]]],
    [A, "13", 1, "古い字句", [[1, "十四日", "三日"]]],
  ] } },
});

describe("yomikaeNotes", () => {
  it("shows who the reading is for, where it is written, and the sentence with the replaced words", () => {
    const text = yomikaeNotes(Y, A, "4", PARAS, titleOf).join("\n");
    expect(text).toContain("次の対象に当たるときだけ");
    expect(text).toContain("第1項「主催者は、開催の日の【七日→三日】前までに届け出なければならない。」｜対象: 巡回展示に準用（巡回展示法第9条第2項）");
    expect(text).toContain("第2項「主催者は、会場に【四人→八人】以上の係員を");
  });

  it("puts the same law first, then its orders, then other laws", () => {
    const text = yomikaeNotes(Y, A, "4", PARAS, titleOf).join("\n");
    const at = ["この法令の第12条第1項", "見本市開催法施行令第2条第1項", "巡回展示法第9条第2項"].map((s) => text.indexOf(s));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it("drops a reading whose original words are not in the text any more", () => {
    expect(yomikaeNotes(Y, A, "4", PARAS, titleOf).join("\n")).not.toContain("古い字句");
  });

  it("says nothing for an article without readings", () => {
    expect(yomikaeNotes(Y, A, "5", PARAS, titleOf)).toEqual([]);
    expect(yomikaeNotes(Y, B, "4", PARAS, titleOf)).toEqual([]);
  });

  it("notes that the provision may not have existed on asof", () => {
    expect(yomikaeNotes(Y, A, "4", PARAS, titleOf, "2019-04-01").join("\n")).toContain("2019-04-01 の時点にその規定があったとは限りません");
  });

  it("groups the same change and stays short for an article read by many provisions", () => {
    const many = new Yomikae({ snapshot: "2026-01-01", laws: { [A]: { "4": Array.from({ length: 60 }, (_, i) =>
      [B, String(i + 1), 1, `第${i}種の展示`.padEnd(100, "長"), [[1, "七日", i % 20 ? "三日" : `${i}日`]]] as [string, string, number, string, Array<[number, string, string]>]) } } });
    const lines = yomikaeNotes(many, A, "4", PARAS, titleOf);
    expect(lines.filter((l) => l.includes("【七日→三日】"))).toHaveLength(1);
    expect(lines.join("\n")).toContain("ほか 45 件");
    expect(lines.join("\n").length).toBeLessThan(2500);
  });
});

describe("long words in 【前→後】", () => {
  const long = "（前条第一項の承認を受けた場合を除き、小規模な主催者にあつては、三日（当該主催者が法人以外の者である場合において、これを下回る期間を規約で定めた場合にあつては、その期間）前。以下この条において同じ。）";
  const show = (from: string, to: string) => {
    const y = new Yomikae({ snapshot: "2026-01-01", laws: { [A]: { "4": [[B, "9", 1, "巡回展示", [[1, from, to]]]] } } });
    return /【.*】/.exec(yomikaeNotes(y, A, "4", [`開催の日の${from}前までに届け出る。`], titleOf).join("\n").split("\n").at(-2)!)![0];
  };

  it("does not stop in the middle of a parenthesis that the reading removes", () => {
    expect(show(`七日${long}`, "七日")).toBe("【七日（略）→七日】");
  });

  it("shortens a parenthesis that stays the same", () => {
    expect(show(`七日${long}`, `十日${long}`)).toBe("【七日（略）→十日（略）】");
  });

  it("keeps a parenthesis that only the new words have, because the new number can be in it", () => {
    const to = "七日（規約で定める者については、十日）";
    expect(show("七日", to)).toBe(`【七日→${to}】`);
    expect(show(`七日${long}`, to)).toContain(`→${to}】`);
    expect(show(`七日${long}`, to)).toContain("…（中略）…");
  });

  it("keeps the place of the new number when it leaves out the middle", () => {
    const word = "主催者が定める方法により届け出なければならない期間として規約で定めるもの".repeat(4);
    expect(show("七日", `${word}で十一日以内のもの${word}`)).toContain("十一日以内");
  });
});

describe("yomikaeBrief", () => {
  it("lists only readings of the numbers in the shown sentence", () => {
    const line = yomikaeBrief(Y, A, "4", "主催者は、会場に四人以上の係員を置かなければならない。", titleOf, 2)!;
    expect(line).toContain("次の対象に当たるときだけ");
    expect(line).toContain("【四人→二人】小規模見本市（この法令の第12条第1項）");
    expect(line).toContain("【四人→八人】屋外の見本市（見本市開催法施行令第2条第1項）");
    expect(line).not.toContain("七日");
  });

  it("says nothing when the shown sentence has no such number, or it is in another paragraph", () => {
    expect(yomikaeBrief(Y, A, "4", "この法律の目的", titleOf)).toBeUndefined();
    expect(yomikaeBrief(Y, A, "4", "開催の日の七日前", titleOf, 2)).toBeUndefined();
    expect(yomikaeBrief(Y, A, "5", "開催の日の七日前", titleOf)).toBeUndefined();
  });

  it("shows three and points to get_article for the rest", () => {
    const many = new Yomikae({ snapshot: "2026-01-01", laws: { [A]: { "4": Array.from({ length: 9 }, (_, i) =>
      [B, String(i + 1), 1, `第${i}種の展示`.padEnd(100, "長"), [[1, "七日", "三日"]]] as [string, string, number, string, Array<[number, string, string]>]) } } });
    const line = yomikaeBrief(many, A, "4", PARAS[0], titleOf, 1)!;
    expect(line).toContain("ほか 6 件（第4条を get_article で読むと一覧が出ます）");
    expect(line.length).toBeLessThan(400);
  });
});

describe("tools", () => {
  const fx = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf-8"));
  const LAW = "405AC0000000088";
  const sent: string[] = [];
  const added = new Yomikae({ snapshot: "2026-01-01", laws: { [LAW]: { "8": [[LAW, "99", 1, "架空の申請", [[1, "申請者に対し", "申請者に対し、七日以内に"]]]] } } });
  const call = async (yomikae: () => Yomikae | undefined, name = "get_article", args: Record<string, unknown> = { law: LAW, article: "8" }) => {
    const a8 = fx("gyotetsu_a8_2018.json");
    const sentence = "行政庁は、<span>申請</span>により求められた許認可等を拒否する処分をする場合は、申請者に対し、";
    const fetchImpl = (async (url: string | URL) => {
      const u = new URL(String(url));
      sent.push(u.pathname);
      return new Response(JSON.stringify(u.pathname.includes("/law_revisions/") ? fx("gyotetsu_revisions.json")
        : u.pathname.includes("/keyword") ? { total_count: 1, sentence_count: 1, items: [{ law_info: a8.law_info, revision_info: a8.revision_info, sentences: [{ position: "mainprovision", text: sentence }] }] }
        : u.searchParams.has("elm") ? a8 : { ...a8, law_full_text: { MainProvision: a8.law_full_text } }));
    }) as unknown as typeof fetch;
    const server = createServer({ egov: new EgovClient({ fetchImpl, minIntervalMs: 0 }), today: () => "2026-10-19", yomikae });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const r = await client.callTool({ name, arguments: args });
    return { isError: Boolean(r.isError), text: (r.content as Array<{ text: string }>)[0].text };
  };

  it("get_article adds the note after the text", async () => {
    const r = await call(() => added);
    expect(r.isError).toBe(false);
    expect(r.text).toContain("【申請者に対し→申請者に対し、七日以内に】");
    expect(r.text.indexOf("⚠ 読替え")).toBeGreaterThan(r.text.indexOf("第八条"));
  });

  it("search_law_text and verify_citations add one line, with no extra API calls", async () => {
    for (const [name, args] of [["search_law_text", { keyword: "申請" }], ["verify_citations", { text: "行政手続法第8条第1項" }]] as const) {
      sent.length = 0;
      const plain = await call(() => undefined, name, args);
      const calls = [...sent];
      sent.length = 0;
      const r = await call(() => added, name, args);
      expect(sent).toEqual(calls);
      expect(plain.text).not.toContain("⚠ 読替え");
      expect(r.text).toContain("⚠ 読替え（次の対象に当たるときだけ）: 【申請者に対し→申請者に対し、七日以内に】架空の申請（この法令の第99条第1項）");
    }
  });

  it("verify_citations says nothing for a paragraph the reading does not touch", async () => {
    expect((await call(() => added, "verify_citations", { text: "行政手続法第8条第2項" })).text).not.toContain("⚠ 読替え");
  });

  it("still returns the article when the data file is missing", async () => {
    const r = await call(() => undefined);
    expect(r.isError).toBe(false);
    expect(r.text).not.toContain("⚠ 読替え");
  });
});

// 古い法令の原文には項番号がない（刑事訴訟法など）
describe("an article whose paragraphs have no numbers", () => {
  const LAW = "323AC0000000999";
  const ARTICLE = { ArticleTitle: "第四条", Paragraph: PARAS.map((t) => ({ ParagraphNum: "", ParagraphSentence: t })) };
  const y = new Yomikae({ snapshot: "2026-01-01", laws: { [LAW]: { "4": [[LAW, "9", 1, "巡回展示", [[2, "四人", "八人"]]]] } } });

  it("still finds the second paragraph", () => {
    const paras = articleParagraphs({ Article: ARTICLE });
    expect(paras).toHaveLength(2);
    expect(yomikaeNotes(y, LAW, "4", paras, titleOf).join("\n")).toContain("第2項「主催者は、会場に【四人→八人】");
    expect(collectArticles({ MainProvision: { Article: ARTICLE } })[0].paras).toEqual(paras);
  });
});

// 索引を作るスクリプト（build/ を使うので、ビルド後だけ）
describe.runIf(existsSync(new URL("../build/lib/article.js", import.meta.url)))("export_yomikae", () => {
  const run = async (provision: string, para = 1) => {
    const { build } = await import(new URL("../scripts/export_yomikae.mjs", import.meta.url).href);
    const base = [
      ["3", [[1, "届出は、二週間以内にする。", []], [2, "係員は、四人以上とする。", []]]],
      ["4", [[1, "手数料は、八百円とする。", [["一", "期間は、二週間とする。"]]]]],
      ["5", [[1, "期間は、二週間とする。", []]]],
    ];
    const texts = { snapshot: "2026-01-01", laws: { [A]: ["見本市開催法", "", "act", "", "", [...base, ["9", [[para, provision, []]]]]] } };
    return build(texts).data.laws[A] ?? {};
  };

  it("resolves 同条・同項, lists, and several originals with one replacement", async () => {
    const r = await run("第三条及び第四条の規定は、巡回展示について準用する。この場合において、第三条第一項中「二週間」とあるのは「三週間」と、同条第二項中「四人」とあるのは「二人」と、第四条中「八百円」とあり、及び「二週間」とあるのは「別に定めるところ」と読み替えるものとする。");
    expect(r["3"]).toEqual([[A, "9", 1, "巡回展示に準用", [[1, "二週間", "三週間"], [2, "四人", "二人"]]]]);
    expect(r["4"][0][4].map((c: string[]) => c[1])).toEqual(["八百円", "二週間"]);
    expect(r["5"]).toBeUndefined();
  });

  it("expands ranges and これらの規定, and keeps the person the special rule is for", async () => {
    const r = await run("小規模主催者（政令で定める者を除く。）に対する第三条から第五条までの規定の適用については、これらの規定中「二週間」とあるのは、「三週間」とする。");
    expect(Object.keys(r)).toEqual(["3", "4", "5"]);
    expect(r["5"][0][3]).toBe("小規模主催者");
  });

  it("keeps only changes of quantities", async () => {
    expect(await run("第三条第一項の規定の適用については、同項中「届出」とあるのは「第八条第二項の届出」とする。")).toEqual({});
  });

  it("does not attach a reading to an article that lacks the original words", async () => {
    expect(await run("第五条の規定の適用については、同条中「四人」とあるのは「二人」とする。")).toEqual({});
  });
});

// 同梱データ: 知られている読替えが正しい条に結び付いているか
const bundled = defaultYomikae();
describe.runIf(bundled)("bundled data", () => {
  it("links Code of Criminal Procedure art. 423 to the Lay Judge Act provision that shortens its period", () => {
    const r = bundled!.of("323AC0000000131", "423").find((x) => x.article === "42" && x.paragraph === 3);
    expect(r?.changes).toEqual([{ paragraph: 2, from: "三日", to: "一日" }]);
  });
});
