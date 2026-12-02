# Basemap fonts and sprites

From [protomaps/basemaps-assets](https://github.com/protomaps/basemaps-assets)
at commit `028c18f713baecad011301ff7a69acc39bcc2ae7`, served by the app so
the map makes no third-party requests (docs/basemap-design.md).

- `fonts/`: Noto Sans Regular / Medium / Italic glyph ranges for Latin text
  only (0-1023, 7680-7935, 8192-8447). SIL Open Font License (`fonts/OFL.txt`).
  Labels in other scripts render without those glyphs; add ranges from the
  same commit if a territory needs them.
- `sprites/v4/dark*`: the dark flavor's icons. Derived from MIT-licensed
  [tangrams/icons](https://github.com/tangrams/icons/blob/master/LICENSE.md).
