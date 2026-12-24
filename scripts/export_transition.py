"""jlawcite の検索DBから、改正附則の経過措置（なお従前の例による・なおその効力を有する・…以後に…適用する）を抜き出して
data/transition.json.gz を作る。

get_article・compare_article は、その条に触れる経過措置があることをこのファイルで知らせる。asof の版は「その日に施行されていた条文」
で、申請・処分などが改正の前後にまたがると、附則の経過措置で別の版が適用されることがあるため。e-Gov API は呼ばない。

形式: {"snapshot": "YYYY-MM-DD", "jlawcite": 版, "since": 年, "laws": {law_id: [[改正法令番号（公布日入り、制定時の附則は ""）,
        [[附則の条, 項, "触れている本則の条,…", 抜粋], …]], …]}}
  附則の条が "0" のものは条のない附則（附則第N項）。触れている条が空のものは、本則の条を挙げていないか、条を特定できなかった経過措置。
  条の結び付けは jlawcite の引用の抽出（「新法第N条」「旧法第N条」「同条」など）から、改正法の側の条などを除いたもの（touched）。

入れないもの: 罰則についての経過措置だけの文、「…とみなす」だけの規定、SINCE 年より前に公布された改正の附則、経過措置を定める別の政令。

    python scripts/export_transition.py --db <jlawcite の検索DB jp_search.sqlite> --jlawcite <版> --snapshot <日付>
"""
from __future__ import annotations

import argparse
import gzip
import json
import re
import sqlite3
import sys
from collections import defaultdict
from pathlib import Path

SINCE = 2015   # e-Gov の時点指定（2017-04-01 以降）で読める版に施行がかかる改正を、公布から施行までの間も見込んで拾う
HEAD, TAIL = 200, 100
ERA = {"平成": 1988, "令和": 2018}
DIGITS = "〇一二三四五六七八九"
DIGIT = {c: i for i, c in enumerate(DIGITS)}
NUM = re.compile("^(平成|令和)([元〇一二三四五六七八九十]+)年")
KEEP = re.compile("従前の例|その効力を有する|(?:以後|以降)[^。]*適用(?:する|し)|から適用(?:する|し)|前に[^。]*適用しない")
# 改正法の側の条: 「第四条の規定（…）による改正前の」「第一条中…の改正規定」
AMENDING = re.compile("(?<!附則)第[一二三四五六七八九十百千]+条(?:の[一二三四五六七八九十]+)*(?:第[一二三四五六七八九十]+[項号])*"
                      "(?:の規定(?:（[^（）]*）)?による改正|による改正|中|の改正規定)")
KNUM = "[一二三四五六七八九十百千]+"
ARTICLE = f"第({KNUM})条((?:の[一二三四五六七八九十]+)*)"
RANGE = re.compile(f"{ARTICLE}から{ARTICLE}まで")
SOURCE = re.compile(r"^(?P<law>[^_]+)_asup-(?P<tag>[^-]+)-(?P<art>[0-9-]+)_p(?P<p>\d+)")
TARGET = re.compile(r"^(?P<law>[^_]+)_a(?P<art>[0-9][0-9-]*)(?:_|$)")


def year(num: str) -> int | None:
    """「平成三一年三月二九日法律第六号」「平成二十九年法律第四号」→ 西暦。平成より前や読めないものは None"""
    m = NUM.match(num)
    if not m:
        return None
    s = m[2]
    if s == "元":
        n = 1
    elif "十" in s:
        a, b = s.split("十")
        n = (DIGIT[a] if a else 1) * 10 + (DIGIT[b] if b else 0)
    else:
        n = int("".join(str(DIGIT[c]) for c in s))
    return ERA[m[1]] + n


def clause_text(text: str) -> str:
    """経過措置を述べる文だけを残す。検索DBの本文は文ごとに改行されている"""
    return "".join(s for s in text.split("\n") if KEEP.search(s) and "罰則" not in s)


def kanji(n: int) -> str:
    out = ""
    for unit, ch in ((1000, "千"), (100, "百"), (10, "十")):
        d, n = divmod(n, unit)
        out += (("" if d == 1 else DIGITS[d]) + ch) if d else ""
    return out + (DIGITS[n] if n else "")


def mentions(art: str, text: str) -> bool:
    """text に本則の「第N条」（枝番があれば「第N条のM」）が書かれているか。「附則第N条」は数えない"""
    head, *rest = (int(x) for x in art.split("_"))
    name = f"第{kanji(head)}条" + "".join(f"の{kanji(r)}" for r in rest)
    return re.search(f"(?<!附則){name}(?!の[一二三四五六七八九十])", text) is not None


def touched(arts: set[str], full: str, clause: str) -> set[str]:
    """
    引用の抽出が結び付けた条のうち、経過措置の文が実際に触れているもの。除くのは、
    改正法の側の条（「第四条の規定による改正前の…法」の第四条）と、経過措置でない文にだけ出る条（施行期日の文など）。
    「第三条から第七条まで」の間の条や「同条」のように番号が書かれていないものは、結び付けをそのまま使う。
    """
    own = AMENDING.sub("", clause)
    return {x for x in arts if mentions(x, own) or not mentions(x, full)}


def path(head: str, branch: str) -> str:
    """("三十七", "の四") → "37_4" """
    def n(s: str) -> int:
        total = cur = 0
        for c in s:
            if c in DIGIT:
                cur = DIGIT[c]
            else:
                total, cur = total + (cur or 1) * {"十": 10, "百": 100, "千": 1000}[c], 0
        return total + cur
    return "_".join(str(n(x)) for x in [head, *branch.split("の")[1:]])


def key(art: str) -> list[int]:
    return [int(x) for x in art.split("_")]


def named(title: str, block: str, clause: str) -> set[str]:
    """
    引用の抽出が拾わなかった、この法令の条。「改正後の<題名>第N条」「旧<題名>第N条」と、同じ附則の中の略称の定め
    （「改正後の<題名>（以下「新規則」という。）」）で書いた「新規則第N条」だけを足す。
    """
    t = re.escape(title)
    names = {f"改正{x}の{title}" for x in "前後"} | {f"新{title}", f"旧{title}"}
    names |= set(re.findall(f"改正[前後]の{t}（(?:[^（）]|（[^（）]*）)*?「([^「」]+)」という", block))
    return {path(m[1], m[2]) for name in names for m in re.finditer(re.escape(name) + ARTICLE, clause)}


def fill_ranges(arts: set[str], clause: str, main: list[str]) -> set[str]:
    """「第三十七条から第三十七条の四まで」の両端が結び付いていれば、間の条も足す"""
    out = set(arts)
    for m in RANGE.finditer(clause):
        a, b = path(m[1], m[2]), path(m[3], m[4])
        if a in arts and b in arts:
            out |= {x for x in main if key(a) < key(x) < key(b)}
    return out


def excerpt(s: str) -> str:
    """長い文は、結び（どちらの規定によるか）が残るよう中を省く"""
    return s if len(s) <= HEAD + TAIL + 20 else f"{s[:HEAD]}…（中略）…{s[-TAIL:]}"


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", type=Path, required=True, help="jlawcite の検索DB jp_search.sqlite")
    ap.add_argument("--jlawcite", required=True)
    ap.add_argument("--snapshot", required=True)
    ap.add_argument("--out", type=Path, default=Path("data/transition.json.gz"))
    a = ap.parse_args()
    con = sqlite3.connect(f"file:{a.db.as_posix()}?mode=ro", uri=True)
    laws = {law_id: (title or "", num or "") for law_id, title, num in con.execute("SELECT law_id, title, promulgation_no FROM laws")}
    main_arts: dict[str, list[str]] = defaultdict(list)
    for law_id, art in con.execute("SELECT law_id, article_path FROM nodes WHERE section = 'main' AND type = 'Article'"):
        if re.fullmatch(r"\d+(-\d+)*", art or "") and art != "0":
            main_arts[law_id].append(art.replace("-", "_"))

    cited: dict[tuple, set[str]] = defaultdict(set)   # (法令, 附則, 条, 項) → 触れている同じ法令の本則の条
    for s, t in con.execute(r"SELECT source, target FROM edges WHERE rel = 'CITES' AND source LIKE '%\_asup-%' ESCAPE '\'"):
        m, n = SOURCE.match(s), TARGET.match(t)
        if m and n and m["law"] == n["law"]:
            cited[(m["law"], m["tag"], m["art"], int(m["p"]))].add(n["art"].replace("-", "_"))

    # 項の本文と、その項の号の本文（表の形の経過措置で号に書かれることがある）
    body: dict[tuple, list] = {}
    q = ("SELECT type, law_id, suppl_tag, article_path, paragraph_num, text, suppl_amend_law_num FROM nodes "
         "WHERE section = 'suppl' AND type IN ('SupplParagraph', 'Item') ORDER BY rowid")
    for type_, law, tag, art, p, text, num in con.execute(q):
        k = (law, tag, art, p)
        if type_ == "SupplParagraph":
            body[k] = [num or "", text or ""]
        elif k in body and "から施行する" not in body[k][1]:   # 施行期日の一覧の号は経過措置ではない
            body[k][1] += "\n" + (text or "")

    blocks: dict[tuple, str] = defaultdict(str)   # (法令, 附則) → 附則の全文（略称の定めを探すため）
    for (law, tag, _, _), (_, text) in body.items():
        blocks[(law, tag)] += text

    out: dict[str, dict[str, list]] = defaultdict(dict)
    n_cited = n = 0
    for (law, tag, art, p), (num, text) in body.items():
        y = year(num or laws.get(law, ("", ""))[1])
        if y is None or y < SINCE:
            continue
        clause = clause_text(text)
        if not clause:
            continue
        arts = touched(cited.get((law, tag, art, p), set()), text, clause)
        arts |= named(laws[law][0], blocks[(law, tag)], clause)   # いまは削られた条も残す（asof で前の版を読むときに要る）
        arts = sorted(fill_ranges(arts, clause, main_arts[law]), key=key)
        out[law].setdefault(num, []).append([art.replace("-", "_"), p, ",".join(arts), excerpt(clause)])
        n += 1
        n_cited += bool(arts)
    data = {"snapshot": a.snapshot, "jlawcite": a.jlawcite, "since": SINCE, "counts": {"clauses": n, "with_article": n_cited, "laws": len(out)},
            "laws": {law: [[num, rows] for num, rows in by.items()] for law, by in out.items()}}
    a.out.parent.mkdir(parents=True, exist_ok=True)
    with gzip.open(a.out, "wt", encoding="utf-8") as g:
        json.dump(data, g, ensure_ascii=False, separators=(",", ":"))
    print(f"経過措置 {n}（条に触れるもの {n_cited}）, 法令 {len(out)} → {a.out} ({a.out.stat().st_size / 1e6:.1f} MB)")


if __name__ == "__main__":
    main()
