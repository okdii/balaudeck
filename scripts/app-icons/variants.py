#!/usr/bin/env python3
"""Supporter app-icon variants: recolour src-tauri/icons/balaudeck.svg.

Writes src-tauri/icons/variants/<id>.svg. Run scripts/app-icons/build.sh to turn
them into the per-platform icon sets (it calls this first).
"""
import pathlib

ROOT = pathlib.Path(__file__).resolve().parents[2]
SRC = (ROOT / "src-tauri/icons/balaudeck.svg").read_text()

# Original colour -> per-variant colour. Every key must occur in the source SVG.
BASE = {
    "bg0": "#2d323a", "bg1": "#15181c",           # background gradient
    "frame": "#5d646e",                            # terminal window outline
    "red": "#ec6a5e", "amber": "#f3bf4f", "lime": "#61c655",  # window dots
    "chev": "#5fbf57", "cursor": "#4ba4e3", "line": "#889099",
    "w0": "#e2ab59", "w1": "#cf8d38", "w2": "#a6671f",        # deck gradient
    "whl": "#eebf73", "wg1": "#8a561d", "wg2": "#7d4f1b",     # deck highlight/grain
}

# Supporter crown, drawn inside the terminal window right of the prompt (kept
# inside Android's adaptive-icon safe zone so no launcher mask crops it).
CROWN = """
  <g>
    <path d="M615 568 L603 478 L650 518 L690 446 L730 518 L777 478 L765 568 Z"
          fill="{fill}" stroke="{band}" stroke-width="6" stroke-linejoin="round"/>
    <rect x="613" y="580" width="154" height="22" rx="11" fill="{band}"/>
    <circle cx="603" cy="478" r="12" fill="{gem}"/>
    <circle cx="690" cy="446" r="13" fill="{gem}"/>
    <circle cx="777" cy="478" r="12" fill="{gem}"/>
  </g>
"""
CROWN_COLOURS = {
    "gold": ("#f2c14e", "#d39a1c", "#fff3c2"),
    "midnight": ("#f2c14e", "#d39a1c", "#fff3c2"),
    "light": ("#e3a92a", "#b7830f", "#fff6d6"),
    "mono": ("#e6e6e6", "#a8a8a8", "#ffffff"),
}

VARIANTS = {
    "gold": {
        "bg0": "#24201a", "bg1": "#0d0c09", "frame": "#7a6436",
        "chev": "#f2c14e", "cursor": "#e0a526", "line": "#8f7f5c",
        "w0": "#fbe38f", "w1": "#e6b23c", "w2": "#a5761a",
        "whl": "#fff3c2", "wg1": "#7a5610", "wg2": "#6b4a0e",
    },
    "midnight": {
        "bg0": "#22305a", "bg1": "#0a1022", "frame": "#46598c",
        "chev": "#5ad1e8", "cursor": "#9a8cf5", "line": "#7184ae",
        "w0": "#8eaad9", "w1": "#6482b9", "w2": "#3e5a8e",
        "whl": "#b7cdf0", "wg1": "#2c3f66", "wg2": "#263759",
    },
    "light": {
        "bg0": "#f7f4ee", "bg1": "#dcd6ca", "frame": "#a59e93",
        "chev": "#2f9a49", "cursor": "#2f7fc4", "line": "#b5aea3",
    },
    "mono": {
        "bg0": "#2b2b2b", "bg1": "#0e0e0e", "frame": "#6a6a6a",
        "red": "#d0d0d0", "amber": "#a0a0a0", "lime": "#707070",
        "chev": "#f2f2f2", "cursor": "#bdbdbd", "line": "#7d7d7d",
        "w0": "#d9d9d9", "w1": "#b3b3b3", "w2": "#7f7f7f",
        "whl": "#f0f0f0", "wg1": "#555555", "wg2": "#4a4a4a",
    },
}

def main():
    out = ROOT / "src-tauri/icons/variants"
    out.mkdir(exist_ok=True)
    for k, v in BASE.items():
        assert v in SRC, f"{k} {v} not in balaudeck.svg"
    for name, over in VARIANTS.items():
        svg = SRC
        for k, new in over.items():
            svg = svg.replace(f'"{BASE[k]}"', f'"{new}"')
        fill, band, gem = CROWN_COLOURS[name]
        svg = svg.replace("</svg>", CROWN.format(fill=fill, band=band, gem=gem) + "</svg>")
        (out / f"{name}.svg").write_text(svg)
        print("wrote", out / f"{name}.svg")

if __name__ == "__main__":
    main()
