"""ARES master logo — "Detached Apex" (winner of brand/concepts, refined).

Construction (64-unit grid): one isosceles triangle, tip (32,2), base y=60 from x=4 to x=60 (half-width slope 28/58).
A horizontal band (y 22..29) is removed and a counter is cut between the legs, so:
  - the apex is the true tip of the same triangle (its sides are collinear with the legs' outer edges),
  - the legs keep a constant horizontal weight of 10 units (inner edges parallel to the outer ones).
Flat by design: two shapes, two colours at most (legs + apex). No gradients, filters or strokes.

Run: python3 brand/build_final.py  ->  brand/ares-logo/*.svg  (+ prints the inline <symbol> markup used by the panel)
"""
from pathlib import Path

OUT = Path(__file__).resolve().parent / "ares-logo"

K = 28 / 58                      # half-width per unit of height
TIP_Y, BASE_Y, APEX_BASE_Y, LEGS_TOP_Y, LEG_W = 2, 60, 22, 29, 10


def xo(y):                       # left outer edge at height y
    return 32 - K * (y - TIP_Y)


def r(v):
    return f"{v:.2f}".rstrip("0").rstrip(".")


ax = xo(APEX_BASE_Y)
lx = xo(LEGS_TOP_Y)
APEX = f"32,{TIP_Y} {r(64 - ax)},{APEX_BASE_Y} {r(ax)},{APEX_BASE_Y}"
LEG_L = f"4,{BASE_Y} {r(lx)},{LEGS_TOP_Y} {r(lx + LEG_W)},{LEGS_TOP_Y} {4 + LEG_W},{BASE_Y}"
LEG_R = f"60,{BASE_Y} {r(64 - lx)},{LEGS_TOP_Y} {r(64 - lx - LEG_W)},{LEGS_TOP_Y} {60 - LEG_W},{BASE_Y}"


def symbol(legs, apex):
    return (f'<polygon fill="{legs}" points="{LEG_L}"/><polygon fill="{legs}" points="{LEG_R}"/>'
            f'<polygon fill="{apex}" points="{APEX}"/>')


# ---- wordmark: drawn letters, cap height 100; the A is the symbol itself rescaled (y 2..60 -> 0..100)
S_A = 100 / (BASE_Y - TIP_Y)
A_W = 56 * S_A                    # ~96.6


def fa(c):
    return f' fill="{c}"' if c else ''


def wm_letters(apex_fill=None, leg_fill=None):
    gap = 15
    x = 0
    out = []
    t = f'translate({r(-4 * S_A)} {r(-TIP_Y * S_A)}) scale({r(S_A)})'
    out.append(f'<g transform="translate({x} 0)"><g transform="{t}">'
               f'<polygon class="wm-leg" points="{LEG_L}"{fa(leg_fill)}/><polygon class="wm-leg" points="{LEG_R}"{fa(leg_fill)}/>'
               f'<polygon class="wm-apex" points="{APEX}"{fa(apex_fill)}/></g></g>')
    x += A_W + gap
    out.append(f'<path d="M{r(x)} 0H{r(x+46)}A30 30 0 0 1 {r(x+46)} 60H{r(x+16)}V100H{r(x)}Z'
               f'M{r(x+16)} 16V44H{r(x+46)}A14 14 0 0 0 {r(x+46)} 16Z" fill-rule="evenodd"/>'
               f'<polygon points="{r(x+36)},58 {r(x+54)},58 {r(x+74)},100 {r(x+56)},100"/>')
    x += 76 + gap
    out.append(f'<path d="M{r(x)} 0H{r(x+62)}V16H{r(x+16)}V42H{r(x+52)}V58H{r(x+16)}V84H{r(x+62)}V100H{r(x)}Z"/>')
    x += 62 + gap
    # S as a filled outline (outer radius 29, inner 13) so every letter is a fill
    out.append(f'<path d="M{r(x+68)} 0H{r(x+29)}A29 29 0 0 0 {r(x+29)} 58H{r(x+41)}A13 13 0 0 1 {r(x+41)} 84H{r(x+2)}V100H{r(x+41)}'
               f'A29 29 0 0 0 {r(x+41)} 42H{r(x+29)}A13 13 0 0 1 {r(x+29)} 16H{r(x+68)}Z"/>')
    x += 72
    return "".join(out), x


WM, WM_W = wm_letters()
WM_VIEW = f"-2 -2 {r(WM_W + 4)} 104"

FOREST, GRAPHITE, PEARL = "#04100b", "#141a17", "#f1f6f2"
EMERALD, LIME, EMERALD_DEEP, INK = "#6fe3b0", "#d6f26b", "#0a5c3f", "#04140e"


def svg(view, body, label="ARES"):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{view}" role="img" aria-label="{label}">'
            f'<title>{label}</title>{body}</svg>\n')


def lockup(legs, apex, word):
    # the symbol IS the A: the combined mark is the wordmark with the A in brand colours (no repeated A)
    return svg(WM_VIEW, f'<g fill="{word}">{wm_letters(apex, legs)[0]}</g>')


FILES = {
    "ares-symbol.master.svg": svg("0 0 64 64", symbol("currentColor", "currentColor").replace(
        f'fill="currentColor" points="{APEX}"', f'fill="currentColor" class="apex" points="{APEX}"')),   # source: geometry only
    "ares-symbol-dark.svg": svg("0 0 64 64", symbol(EMERALD, LIME)),
    "ares-symbol-light.svg": svg("0 0 64 64", symbol(EMERALD_DEEP, INK)),
    "ares-symbol-mono-black.svg": svg("0 0 64 64", symbol("#000", "#000")),
    "ares-symbol-mono-white.svg": svg("0 0 64 64", symbol("#fff", "#fff")),
    "ares-wordmark-dark.svg": svg(WM_VIEW, f'<g fill="{PEARL}">{WM}</g>'),
    "ares-wordmark-light.svg": svg(WM_VIEW, f'<g fill="{INK}">{WM}</g>'),
    "ares-lockup-dark.svg": lockup(EMERALD, LIME, PEARL),
    "ares-lockup-light.svg": lockup(EMERALD_DEEP, INK, INK),
    "ares-favicon.svg": svg("0 0 64 64", f'<rect width="64" height="64" rx="14" fill="#052a1e"/>'
                                          f'<g transform="translate(8 7) scale(.75)">{symbol(EMERALD, LIME)}</g>'),
}

# markup the panel inlines once (single source in the page); colours come from CSS custom properties
PANEL_SYMBOLS = (
    '<symbol id="ares-symbol" viewBox="0 0 64 64">'
    f'<polygon class="am-leg" points="{LEG_L}"/><polygon class="am-leg" points="{LEG_R}"/>'
    f'<polygon class="am-apex" points="{APEX}"/></symbol>'
    f'<symbol id="ares-wordmark" viewBox="{WM_VIEW}">{WM}</symbol>'
)

if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    for n, v in FILES.items():
        (OUT / n).write_text(v, encoding="utf-8")
    (OUT / "panel-symbols.svg.txt").write_text(PANEL_SYMBOLS + "\n", encoding="utf-8")
    print("apex", APEX, "| legs", LEG_L, "/", LEG_R, "| wordmark width", r(WM_W))
