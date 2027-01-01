# Self-hosted reading serif

`noto-serif-sc-regular-subset.woff2` (weight 400) and
`noto-serif-sc-medium-subset.woff2` (weight 500) are subsets of **Noto Serif SC**,
distributed under the SIL Open Font License 1.1 (`OFL.txt`).

- Upstream: `notofonts/noto-cjk` (https://github.com/notofonts/noto-cjk)
- Commit: `f8d157532fbfaeda587e826d4cd5b21a49186f7c`
- Source files: `Serif/SubsetOTF/SC/NotoSerifSC-Regular.otf` and
  `Serif/SubsetOTF/SC/NotoSerifSC-Medium.otf` (Version 2.003)
- License: `Serif/LICENSE` (copied as `OFL.txt`)

## Character set

4,369 characters: GB2312 level-1 hanzi (3,755), printable ASCII, Latin-1
symbols, common punctuation (general punctuation, CJK symbols & punctuation,
full-width forms) and a few UI symbols. Real user quotes containing any of the
3,755 common hanzi render in this serif instead of falling back mid-sentence.

## Regeneration (offline, one-time)

```bash
pyftsubset NotoSerifSC-Regular.otf \
  --text-file=chars.txt --flavor=woff2 \
  --output-file=noto-serif-sc-regular-subset.woff2 \
  --layout-features='*' --no-hinting --desubroutinize
pyftsubset NotoSerifSC-Medium.otf \
  --text-file=chars.txt --flavor=woff2 \
  --output-file=noto-serif-sc-medium-subset.woff2 \
  --layout-features='*' --no-hinting --desubroutinize
```

Requires Python `fonttools` and `brotli`. Normal builds only copy the committed
`.woff2` files via `scripts/build-ui.mjs`; no Python dependency at build time.
