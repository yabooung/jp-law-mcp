/**
 * 数値の変わる読替え規定の索引（scripts/export_yomikae.mjs が全法令のスナップショットから作る data/yomikae.json.gz）。
 *
 * 「第N条中「A」とあるのは「B」とする」と定める条は、読み替えられる側の条を読んでも分からない。
 * get_article が、読み替えられる側の条を返すときに知らせるために使う。e-Gov API は呼ばない。
 */
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

export interface Reading {
  /** 読替えを定めている法令・条・項 */
  lawId: string;
  article: string;
  paragraph: number;
  /** だれ・何についての読替えか（その規定の前置きの抜粋。取り出せなければ ""） */
  scope: string;
  /** 読み替えられる条の項（0 は項の指定なし）と、読替え前・後の字句 */
  changes: Array<{ paragraph: number; from: string; to: string }>;
}

type Raw = {
  snapshot: string;
  laws: Record<string, Record<string, Array<[string, string, number, string, Array<[number, string, string]>]>>>;
};

export class Yomikae {
  readonly snapshot: string;
  private readonly laws: Raw["laws"];

  constructor(raw: Raw) {
    this.snapshot = raw.snapshot;
    this.laws = raw.laws;
  }

  static load(url: URL): Yomikae {
    return new Yomikae(JSON.parse(gunzipSync(readFileSync(url)).toString("utf-8")) as Raw);
  }

  /** この条の数値を読み替える規定 */
  of(lawId: string, article: string): Reading[] {
    return (this.laws[lawId]?.[article] ?? []).map(([id, art, paragraph, scope, changes]) => ({
      lawId: id, article: art, paragraph, scope, changes: changes.map(([p, from, to]) => ({ paragraph: p, from, to })),
    }));
  }
}

let cached: Yomikae | undefined;
/** ファイルがなければ undefined（読替えの知らせを付けないだけで、条文は返せる） */
export function defaultYomikae(): Yomikae | undefined {
  const url = new URL("../../data/yomikae.json.gz", import.meta.url);
  if (!cached && existsSync(url)) cached = Yomikae.load(url);
  return cached;
}
