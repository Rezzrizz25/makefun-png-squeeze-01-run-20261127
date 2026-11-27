# Squeeze Screenshots into the Smallest PNG — 27 November 2026

[![png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Rezzrizz25/makefun-png-squeeze-01-run-20261127/rank.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Rezzrizz25/makefun-png-squeeze-01-run-20261127/reward.svg)](https://make.fun/c/png-squeeze-01-run-20261127)

Play make.fun bounties with me: https://make.fun/r/v4m1pbv2

A Node 22 program (`main.ts`, standard library only, no network) that rewrites
each 1280×720 RGBA screenshot losslessly as the smallest PNG it can find:
palette (colour type 3) when the image holds at most 256 colours, grey (0) /
grey+alpha (4) when every pixel is grey, RGB (2) when opaque, RGBA (6)
otherwise, with a tRNS key when a single fully-transparent value can stand in
for an alpha channel. Every row gets the filter (None / Sub / Up / Average /
Paeth) with the least signed absolute sum, and the filtered stream is deflated
with zlib at level 9. One run answers all 8 instances of a set; running it
twice writes byte-identical files.

## How it works

`main.ts` decodes each `/input/<id>/image.png` with its own PNG decoder,
analyses the pixels (opaque? grey? how many distinct colours?), tries every
lossless form the image allows, filters each row by the minimum-sum heuristic,
deflates at level 9 and keeps the smallest file — always exact pixels, never a
lossy step. Run it on the practice set with:

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```
