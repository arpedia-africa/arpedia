#!/usr/bin/env python3
"""The app's typeface: Google Sans Flex, as on the website, in the five weights the app uses.

Google Sans Flex has no naira sign, arrows, stars or tick, and lacks a few African letters. Those glyphs
are copied from Inter, scaled to the same capital height (owner decision, 29 Dec). React Native has no
per-letter fallback list, so they go into the files. Both fonts are under the SIL Open Font License; the
result is named "Arpedia Sans", so it is never taken for the original.

    pip install fonttools
    python tools/gen-ui-fonts.py && node tools/gen-font-metrics.mjs

Writes packages/ui/src/fonts/sans/*.ttf. Needs the network once.
"""
import re
import urllib.request
from pathlib import Path

from fontTools.pens.transformPen import TransformPen
from fontTools.pens.recordingPen import DecomposingRecordingPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / 'packages/ui/src/fonts/sans'
INTER = ROOT / 'node_modules/@expo-google-fonts/inter'
WEIGHTS = {400: '400Regular', 500: '500Medium', 600: '600SemiBold', 700: '700Bold', 800: '800ExtraBold'}
BORROW = '₦←↑→↓✓★☆' + 'ǸǹŊŋƐɛƆɔƎǝḌḍḤḥṬṭẒẓ'


def fetch(weight: int, to: Path) -> None:
    # An old user agent gets one TrueType file with every glyph (phones need ttf, not woff2 parts).
    req = urllib.request.Request(
        f'https://fonts.googleapis.com/css2?family=Google+Sans+Flex:wght@{weight}',
        headers={'User-Agent': 'Mozilla/4.0'},
    )
    css = urllib.request.urlopen(req, timeout=30).read().decode()
    url = re.search(r'url\((https:[^)]+\.ttf)\)', css).group(1)
    to.write_bytes(urllib.request.urlopen(url, timeout=30).read())


def borrow(font: TTFont, inter: TTFont) -> list[str]:
    have, theirs = font.getBestCmap(), inter.getBestCmap()
    glyphs = inter.getGlyphSet()
    scale = font['OS/2'].sCapHeight / inter['OS/2'].sCapHeight
    added = []
    for ch in BORROW:
        code = ord(ch)
        if code in have:
            continue
        if code not in theirs:
            raise SystemExit(f'Inter has no {ch}')
        outline = DecomposingRecordingPen(glyphs)
        glyphs[theirs[code]].draw(outline)
        pen = TTGlyphPen(None)
        outline.replay(TransformPen(pen, (scale, 0, 0, scale, 0, 0)))
        name = f'uni{code:04X}'
        glyph = pen.glyph()
        font.setGlyphOrder(font.getGlyphOrder() + [name])
        font['glyf'][name] = glyph
        glyph.recalcBounds(font['glyf'])
        advance = round(inter['hmtx'][theirs[code]][0] * scale)
        font['hmtx'][name] = (advance, getattr(glyph, 'xMin', 0))
        for table in font['cmap'].tables:
            if table.isUnicode():
                table.cmap[code] = name
        added.append(ch)
    return added


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    for weight, name in WEIGHTS.items():
        path = OUT / f'sans-{weight}.ttf'
        fetch(weight, path)
        font = TTFont(path)
        added = borrow(font, TTFont(next((INTER / name).glob('*.ttf'))))
        for record in font['name'].names:
            if record.nameID in (1, 3, 4, 6, 16):
                new = str(record).replace('Google Sans Flex', 'Arpedia Sans').replace('GoogleSansFlex', 'ArpediaSans')
                record.string = new
        font.save(path)
        print(f'{path.name}: {path.stat().st_size // 1024} KB, from Inter: {"".join(added)}')


if __name__ == '__main__':
    main()
