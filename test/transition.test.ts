import { readFileSync } from "node:fs";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { parseLawNum, transitionBetween, transitionNotes } from "../src/lib/transition.js";
import { createServer } from "../src/server.js";
import { EgovClient, type RevisionInfo } from "../src/sources/egov.js";
import { Transitions, defaultTransitions } from "../src/sources/transition.js";

const fx = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf-8"));
const LAW = "405AC0000000088";
const rev = (num: string, date: string) => ({ law_revision_id: "", law_type: "Act", law_title: "", amendment_law_num: num, amendment_enforcement_date: date }) as RevisionInfo;
const T = new Transitions({
  snapshot: "2026-12-14", since: 2015,
  laws: {
    [LAW]: [
      ["平成二七年三月三一日法律第九号", [["3", 1, "8", "古い改正の経過措置。なお従前の例による。"]]],
      ["平成三〇年六月一日法律第五一号", [["15", 1, "8", "施行日前にされた申請については、なお従前の例による。"], ["16", 2, "80", "別の条の経過措置。なお従前の例による。"]]],
      ["令和七年三月三一日法律第一三号", [["0", 2, "8,9_2", "施行日が分かれる改正。なお従前の例による。"], ["4", 1, "", "この法律の施行前にされた処分については、なお従前の例による。"]]],
    ],
  },
});
const REVS = [
  rev("平成三十年法律第五十一号", "2020-04-01"), rev("令和七年法律第十三号", "2025-04-01"), rev("令和七年法律第十三号", "2026-01-01"),
];
const q = { lawId: LAW, article: "8", revisions: REVS, enactedOn: "1993-11-12" };
const heading = (lines: string[], text: string) => {
  const i = lines.findIndex((l) => l.includes(text));
  return lines.slice(0, i).reverse().find((l) => l.endsWith(":"));
};

describe("law numbers", () => {
  it("matches the positional and the 十・百 writing of the same number", () => {
    expect(parseLawNum("令和七年三月三一日法律第一三号")).toEqual({ key: "2025|法律第13号", date: "2025-03-31" });
    expect(parseLawNum("令和七年法律第十三号")).toEqual({ key: "2025|法律第13号", date: undefined });
    expect(parseLawNum("平成一一年一二月八日法律第一五一号")!.key).toBe(parseLawNum("平成十一年法律第百五十一号")!.key);
    expect(parseLawNum("令和元年一〇月二〇日政令第一〇〇号")).toEqual({ key: "2019|政令第100号", date: "2019-10-20" });
    expect(parseLawNum("")).toBeNull();
  });
});

describe("transitionNotes", () => {
  it("puts each clause on the right side of asof, by enforcement date", () => {
    const mid = transitionNotes(T, q, "2021-01-01");
    expect(heading(mid, "附則第15条: 施行日前にされた申請")).toContain("2021-01-01 までに施行された改正");
    expect(heading(mid, "附則第3条: 古い改正")).toContain("2021-01-01 までに施行された改正");
    expect(heading(mid, "附則第2項: 施行日が分かれる")).toContain("2021-01-01 より後に施行された改正");

    // 公布ずみ・未施行の日を指定したら、改正はまだこの版に入っていない
    expect(heading(transitionNotes(T, q, "2019-01-01"), "附則第15条: 施行日前にされた申請")).toContain("2019-01-01 より後に施行された改正");
  });

  it("does not guess the side when one amending law has several enforcement dates around asof", () => {
    expect(heading(transitionNotes(T, q, "2025-06-01"), "附則第2項: 施行日が分かれる")).toContain("前後に分かれるか、分からない改正");
  });

  it("does not guess the side when the revision history could not be read", () => {
    const lines = transitionNotes(T, { ...q, revisions: [] }, "2021-01-01");
    expect(heading(lines, "附則第15条: 施行日前にされた申請")).toContain("分からない改正");
    expect(lines.join("\n")).toContain("2018-06-01 公布、施行日は附則で確認");
  });

  it("matches the whole article number and keeps clauses without an article apart", () => {
    const text = transitionNotes(T, q, "2021-01-01").join("\n");
    expect(text).not.toContain("別の条の経過措置");
    expect(text).toContain("触れる条を特定できなかった経過措置 1 件");
    expect(transitionNotes(T, { ...q, article: "9_2" }, "2021-01-01").join("\n")).toContain("第9条の2に触れる附則");
  });

  it("says it found none, not that there is none", () => {
    const text = transitionNotes(T, { ...q, lawId: "129AC0000000089" }, "2021-01-01").join("\n");
    expect(text).toContain("見つかりませんでした（ないとは限りません）");
    expect(text).toContain("適用される条文とは限りません");
  });

  it("is one line without asof, and nothing when no clause touches the article", () => {
    const lines = transitionNotes(T, q);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("3 件");
    expect(lines[0]).toContain("令和七年三月三一日法律第一三号（2025-04-01・2026-01-01 施行）附則第2項");
    expect(transitionNotes(T, { ...q, article: "1" })).toEqual([]);
  });
});

describe("transitionBetween", () => {
  it("keeps only amendments enforced after from and up to to", () => {
    const text = transitionBetween(T, q, "2019-01-01", "2021-01-01").join("\n");
    expect(text).toContain("附則第15条");
    expect(text).not.toContain("附則第2項");
    expect(text).not.toContain("附則第3条");
    expect(transitionBetween(T, q, "2020-04-01", "2025-03-31")).toEqual([]);
  });
});

describe("tools", () => {
  const connect = async (transitions: () => Transitions | undefined) => {
    const fetchImpl = (async (url: string | URL) => {
      const u = new URL(String(url));
      return new Response(JSON.stringify(u.pathname.includes("/law_revisions/") ? fx("gyotetsu_revisions.json") : fx("gyotetsu_a8_2018.json")));
    }) as unknown as typeof fetch;
    const server = createServer({ egov: new EgovClient({ fetchImpl, minIntervalMs: 0 }), today: () => "2026-10-19", transitions });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    return async (name: string, args: Record<string, unknown>) => {
      const r = await client.callTool({ name, arguments: args });
      return { isError: Boolean(r.isError), text: (r.content as Array<{ text: string }>)[0].text };
    };
  };

  it("get_article with asof adds the clauses", async () => {
    const r = await (await connect(() => T))("get_article", { law: LAW, article: "8", asof: "2018-01-01" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("第八条（理由の提示）");
    expect(r.text).toContain("附則第15条: 施行日前にされた申請については、なお従前の例による。");
    expect(r.text).toContain("e-Gov スナップショット 2026-12-14");
  });

  it("compare_article adds clauses of amendments in between", async () => {
    const r = await (await connect(() => T))("compare_article", { law: LAW, article: "8", from: "2018-01-01", to: "2026-01-01" });
    expect(r.text).toContain("⚠ 経過措置: この間の改正の附則に、第8条に触れるものがあります");
  });

  it("still returns the article when the data file is missing", async () => {
    const r = await (await connect(() => undefined))("get_article", { law: LAW, article: "8", asof: "2018-01-01" });
    expect(r.isError).toBe(false);
    expect(r.text).not.toContain("経過措置");
  });
});

// 同梱データ（毎日の更新で作り直される）: 知られている経過措置が正しい条に結び付いているか
const bundled = defaultTransitions();
describe.runIf(bundled)("bundled data", () => {
  it("links Civil Code art. 404 (statutory interest rate) to art. 15 of the 2017 amendment's supplementary provisions", () => {
    const c = bundled!.clauses("129AC0000000089").find((x) => x.amendNum === "平成二九年六月二日法律第四四号" && x.supplArticle === "15" && x.paragraph === 1);
    expect(c?.articles).toContain("404");
    expect(c?.excerpt).toContain("なお従前の例による");
  });

  it("has no clause that is only about penalties", () => {
    expect(bundled!.clauses("340AC0000000033").every((c) => c.excerpt && !c.excerpt.includes("罰則"))).toBe(true);
  });
});
