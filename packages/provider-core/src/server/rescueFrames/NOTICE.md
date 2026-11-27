# Snapcompact renderer notices

## Layout and pagination

The fixed-cell bitmap layout and sequential pagination in `render.ts` are
adapted from Oh My Pi (OMP) at commit
`5430519b0512809d6486a9584e0d5923d325d7ab` (19.1.0). The fixed grid,
native-size bitmap placement and used-row height come from
`crates/natives/src/snapcompact.rs`. The `11on16-bw` geometry and ordered
pagination come from `packages/snapcompact/src/snapcompact.ts`.

The following MIT notice appears in both `crates/natives/LICENSE` and
`packages/snapcompact/LICENSE` at that commit.

```text
MIT License

Copyright (c) 2025-2026 Can Bölük
Copyright (c) 2026 Stencil Labs, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## X.Org Misc Fixed 8×13 glyphs

`glyphs.ts` holds the 13 bitmap row masks, most significant bit first,
for each glyph in U+0020–U+007E and U+00A0–U+00FF, in ascending order.
The source is `crates/natives/src/fonts/8x13.bdf` at the same OMP commit,
with SHA-256 `c39b53bd625f35e6681d5097d81e6bf81b44a9f6730068c4c8f4716d779fd40e`.
All 191 selected glyphs use the original `BBX 8 13 0 -2` and 11-pixel
ascent. The source identifies upstream revision 1.57 and lists Markus Kuhn
as the font's contact. Its original header notices read as follows.

```text
COMMENT "$ucs-fonts: 8x13.bdf,v 1.57 2006-01-05 20:24:11+00 mgk25 Rel $"
COMMENT "Send bug reports to Markus Kuhn <http://www.cl.cam.ac.uk/~mgk25/>"
COPYRIGHT "Public domain font.  Share and enjoy."
```
