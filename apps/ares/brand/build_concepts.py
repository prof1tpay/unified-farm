"""ARES logo concepts generator: writes 5 concepts x 6 SVG variants + a comparison board.

Run:  python3 brand/build_concepts.py
Output: brand/concepts/<id>-<name>/ (renamed after the decision: rejected-*, winner-*){symbol,wordmark,lockup,compact,mono,light}.svg and brand/concepts/board.html
Geometry is plain SVG (paths/polygons/rects), no fonts, no filters, no gradients: every mark works flat.
"""
from pathlib import Path

ROOT = Path(__file__).resolve().parent / "concepts"

FOREST = "#04100b"      # panel background
GRAPHITE = "#141a17"
PEARL = "#f1f6f2"
EMERALD = "#3ccf91"     # primary mark colour on dark
EMERALD_DEEP = "#0a5c3f"  # primary mark colour on light
LIME = "#d6f26b"        # accent (dark backgrounds only)
INK = "#04140e"

# ---------------------------------------------------------------- custom wordmark
# Cap height 100, stroke 16. Letters are drawn, not typeset. The A is supplied per concept so the wordmark
# and the symbol share one construction.
W = 16


def letter_r(x):
    return (f'<path d="M{x} 0H{x+46}A30 30 0 0 1 {x+46} 60H{x+16}V100H{x}Z'
            f'M{x+16} 16V44H{x+46}A14 14 0 0 0 {x+46} 16Z" fill-rule="evenodd"/>'
            f'<polygon points="{x+36},58 {x+54},58 {x+74},100 {x+56},100"/>'), 76


def letter_e(x):
    return (f'<path d="M{x} 0H{x+62}V16H{x+16}V42H{x+52}V58H{x+16}V84H{x+62}V100H{x}Z"/>'), 62


def letter_s(x):
    # one continuous stroke, butt caps: top bar -> left bowl -> middle -> right bowl -> bottom bar
    return (f'<path d="M{x+68} 8H{x+29}A21 21 0 0 0 {x+29} 50H{x+41}A21 21 0 0 1 {x+41} 92H{x+2}" '
            f'fill="none" stroke="currentColor" stroke-width="{W}" stroke-linecap="butt"/>'), 72


def a_plain(x):
    # open lambda A (no crossbar)
    return f'<polygon points="{x},100 {x+34},0 {x+52},0 {x+86},100 {x+68},100 {x+43},27 {x+18},100"/>', 86


def wordmark(a_fn, gap=15):
    parts, x = [], 0
    for fn in (a_fn, letter_r, letter_e, letter_s):
        svg, w = fn(x)
        parts.append(svg)
        x += w + gap
    return "".join(parts), x - gap


# ---------------------------------------------------------------- concepts (symbol on a 64 grid)
CONCEPTS = []


def concept(cid, name, title, idea):
    def deco(fn):
        CONCEPTS.append(dict(id=cid, name=name, title=title, idea=idea, symbol=fn))
        return fn
    return deco


@concept("A", "horizon-monogram", "Horizon Monogram",
         "A heavy lambda A whose crossbar breaks out through the left leg: a horizon line / cursor. "
         "The A becomes a reading instrument — one line of precision crossing a solid form.")
def sym_a(c, accent):
    return (f'<polygon fill="{c}" points="5,60 28,4 36,4 59,60 47,60 32,22 17,60"/>'
            f'<rect fill="{accent}" x="1" y="41" width="40" height="8"/>')


def a_horizon(x):
    return (f'<polygon points="{x},100 {x+34},0 {x+52},0 {x+86},100 {x+68},100 {x+43},27 {x+18},100"/>'
            f'<rect x="{x-6}" y="62" width="64" height="15"/>'), 86


@concept("B", "signal-lattice", "Signal Lattice",
         "A 5x5 grid of signal points; the lit ones trace an A — a pattern found in noise. "
         "Literal expression of pattern detection.")
def sym_b(c, accent):
    out = []
    lit = {(2, 0), (1, 1), (3, 1), (1, 2), (3, 2), (0, 3), (1, 3), (2, 3), (3, 3), (4, 3), (0, 4), (4, 4)}
    for gy in range(5):
        for gx in range(5):
            x, y = 8 + gx * 12, 8 + gy * 12
            if (gx, gy) in lit:
                out.append(f'<rect fill="{accent if (gx, gy) == (2, 0) else c}" x="{x-4.5}" y="{y-4.5}" width="9" height="9"/>')
            else:
                out.append(f'<rect fill="{c}" opacity=".28" x="{x-1.5}" y="{y-1.5}" width="3" height="3"/>')
    return "".join(out)


@concept("C", "decision-fork", "Decision Fork",
         "One input rises, meets a decision node, and forks: the chosen branch ends in a solid node, the rejected one "
         "in an open ring. Routing and choice as a single glyph.")
def sym_c(c, accent):
    return (f'<path d="M32 60V34L13 13M32 34L51 13" fill="none" stroke="{c}" stroke-width="7" stroke-linejoin="miter"/>'
            f'<rect fill="{c}" x="25" y="27" width="14" height="14" transform="rotate(45 32 34)"/>'
            f'<rect fill="{accent}" x="44" y="4" width="14" height="14"/>'
            f'<circle cx="11" cy="11" r="6.5" fill="none" stroke="{c}" stroke-width="4"/>')


@concept("D", "emerald-core", "Emerald Core",
         "An emerald-cut stone seen from above: step-cut octagon, table and facet lines. The intelligence core as a "
         "precious, precisely cut object — luxury emerald made literal.")
def sym_d(c, accent):
    return (f'<polygon fill="none" stroke="{c}" stroke-width="5" stroke-linejoin="miter" points="20,5 44,5 57,18 57,46 44,59 20,59 7,46 7,18"/>'
            f'<polygon fill="{accent}" points="25,19 39,19 43,23 43,41 39,45 25,45 21,41 21,23"/>'
            f'<path d="M20 5L25 19M44 5L39 19M57 18L43 23M57 46L43 41M44 59L39 45M20 59L25 45M7 46L21 41M7 18L21 23" stroke="{c}" stroke-width="2.4"/>')


@concept("E", "detached-apex", "Detached Apex",
         "The A is split: two legs carry the weight, the apex floats above them as a separate spearhead with a "
         "precise gap. The point of decision, lifted out of the structure — Ares' spear.")
def sym_e(c, accent):
    return (f'<polygon fill="{c}" points="4,60 19,24 30,24 15,60"/>'
            f'<polygon fill="{c}" points="45,24 34,24 49,60 60,60"/>'
            f'<polygon fill="{accent}" points="32,3 42,19 22,19"/>')


def a_detached(x):
    return (f'<polygon points="{x},100 {x+24},40 {x+42},40 {x+18},100"/>'
            f'<polygon points="{x+62},40 {x+44},40 {x+68},100 {x+86},100"/>'
            f'<polygon points="{x+43},0 {x+59},30 {x+27},30"/>'), 86


def a_fork(x):
    # decision-fork A: stem + two branches
    return (f'<path d="M{x+43} 100V52L{x+8} 8M{x+43} 52L{x+78} 8" fill="none" stroke="currentColor" stroke-width="{W}" stroke-linejoin="miter"/>'), 86


A_FOR = {"A": a_horizon, "B": a_plain, "C": a_fork, "D": a_plain, "E": a_detached}


# ---------------------------------------------------------------- writers
def svg(view, body, label="ARES", extra=""):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{view}" role="img" aria-label="{label}"{extra}>'
            f'<title>{label}</title>{body}</svg>\n')


def build(cfg):
    d = ROOT / f'{cfg["id"]}-{cfg["name"]}'
    d.mkdir(parents=True, exist_ok=True)
    s = cfg["symbol"]
    wm, ww = wordmark(A_FOR[cfg["id"]])
    files = {
        "symbol.svg": svg("0 0 64 64", s(EMERALD, LIME)),
        "mono.svg": svg("0 0 64 64", s("currentColor", "currentColor")),
        "light.svg": svg("0 0 64 64", s(EMERALD_DEEP, INK)),
        "compact.svg": svg("0 0 64 64", f'<rect width="64" height="64" rx="14" fill="{FOREST}"/><g transform="translate(9 9) scale(.72)">{s(EMERALD, LIME)}</g>'),
        "wordmark.svg": svg(f"-8 -4 {ww + 16} 108", f'<g fill="{PEARL}" color="{PEARL}">{wm}</g>'),
        "lockup.svg": svg(f"0 0 {int(64 + 24 + ww * 0.44) + 4} 64",
                          f'{s(EMERALD, LIME)}<g transform="translate(86 10) scale(.44)" fill="{PEARL}" color="{PEARL}">{wm}</g>'),
    }
    for n, v in files.items():
        (d / n).write_text(v, encoding="utf-8")
    return d, wm, ww


def board(built):
    def panel(bg, inner, cap):
        return f'<figure style="background:{bg}"><div class="art">{inner}</div><figcaption>{cap}</figcaption></figure>'
    rows = []
    for cfg, (d, wm, ww) in zip(CONCEPTS, built):
        s = cfg["symbol"]
        big = lambda c, a: f'<svg viewBox="0 0 64 64" width="150" height="150">{s(c, a)}</svg>'
        small = "".join(f'<svg viewBox="0 0 64 64" width="{px}" height="{px}">{s(EMERALD, LIME)}</svg>' for px in (13, 16, 28, 44))
        lock = (f'<svg viewBox="0 0 {64 + 24 + int(ww * .44) + 4} 64" height="44">{s(EMERALD, LIME)}'
                f'<g transform="translate(86 10) scale(.44)" fill="{PEARL}" color="{PEARL}">{wm}</g></svg>')
        rows.append(f'''<section><h2>{cfg["id"]} — {cfg["title"]}</h2><p>{cfg["idea"]}</p><div class="grid">
          {panel(FOREST, big(EMERALD, LIME), "forest")}{panel(GRAPHITE, big(PEARL, LIME), "graphite")}
          {panel("#e9f3ed", big(EMERALD_DEEP, INK), "light")}{panel("#fff", f'<div style="color:#000">{big("currentColor", "currentColor")}</div>', "mono")}
          {panel(FOREST, f'<div class="small">{small}</div>', "13 · 16 · 28 · 44 px")}{panel(FOREST, lock, "lockup")}</div></section>''')
    html = f'''<!doctype html><html><head><meta charset="utf-8"><title>ARES logo concepts</title><style>
      body{{margin:0;background:#020806;color:#dfeee6;font:14px/1.5 system-ui,sans-serif;padding:32px}}
      h2{{margin:0 0 4px;font:600 18px system-ui}} p{{margin:0 0 14px;max-width:110ch;color:#9bb3a7}}
      section{{margin-bottom:34px}} .grid{{display:grid;grid-template-columns:repeat(6,1fr);gap:10px}}
      figure{{margin:0;border-radius:12px;height:210px;display:flex;flex-direction:column;overflow:hidden;border:1px solid #ffffff14}}
      .art{{flex:1;display:grid;place-items:center;padding:12px}} figcaption{{font:500 10px monospace;letter-spacing:.1em;text-transform:uppercase;padding:6px 10px;color:#7f9a8d;background:#0006}}
      .small{{display:flex;align-items:center;gap:18px}}</style></head><body>{"".join(rows)}</body></html>'''
    (ROOT / "board.html").write_text(html, encoding="utf-8")


if __name__ == "__main__":
    ROOT.mkdir(parents=True, exist_ok=True)
    built = [build(c) for c in CONCEPTS]
    board(built)
    print("\n".join(str(b[0]) for b in built))
