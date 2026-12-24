/**
 * 改正附則の経過措置（scripts/export_transition.py が e-Gov スナップショットから作る data/transition.json.gz）。
 *
 * 「なお従前の例による」などの附則があると、申請・処分などの日に施行されていた版と、その件に適用される版が違うことがある。
 * get_article・compare_article がその条に触れる附則を知らせるために使う。e-Gov API は呼ばない。
 */
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

export interface TransitionClause {
  /** 改正法令番号（公布日入り。「令和七年三月三一日法律第一三号」）。制定時の附則は "" */
  amendNum: string;
  /** 附則の条（"10"・"10_2"）。"0" は条のない附則 */
  supplArticle: string;
  paragraph: number;
  /** 触れている本則の条。条を挙げていないか、特定できなければ空 */
  articles: string[];
  excerpt: string;
}

type Raw = {
  snapshot: string; since: number;
  laws: Record<string, Array<[string, Array<[string, number, string, string]>]>>;
};

export class Transitions {
  readonly snapshot: string;
  /** この年より前に公布された改正の附則は入っていない */
  readonly since: number;
  private readonly laws: Raw["laws"];

  constructor(raw: Raw) {
    this.snapshot = raw.snapshot;
    this.since = raw.since;
    this.laws = raw.laws;
  }

  static load(url: URL): Transitions {
    return new Transitions(JSON.parse(gunzipSync(readFileSync(url)).toString("utf-8")) as Raw);
  }

  clauses(lawId: string): TransitionClause[] {
    return (this.laws[lawId] ?? []).flatMap(([amendNum, rows]) => rows.map(([supplArticle, paragraph, arts, excerpt]) => ({
      amendNum, supplArticle, paragraph, articles: arts ? arts.split(",") : [], excerpt,
    })));
  }
}

let cached: Transitions | undefined;
/** ファイルがなければ undefined（経過措置の知らせを付けないだけで、条文は返せる） */
export function defaultTransitions(): Transitions | undefined {
  const url = new URL("../../data/transition.json.gz", import.meta.url);
  if (!cached && existsSync(url)) cached = Transitions.load(url);
  return cached;
}
