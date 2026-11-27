// PNG Squeeze — smallest-lossless-PNG encoder (v3).
// Reads each 1280x720 RGBA screenshot from /input/<id>/image.png and writes the
// same pixels losslessly to /output/<id>/image.png in the smallest form it can find:
// palette (colour type 3) when the image holds at most 256 colours, grey (0) /
// grey+alpha (4) when every pixel is grey, RGB (2) when opaque, RGBA (6) otherwise,
// with a tRNS key when a single fully-transparent value can stand in for alpha.
// Filter search (the v1 lesson: no single heuristic wins everywhere — on
// transparent-background captures the unfiltered rows compress far better than
// any filtered row, while on rich screenshots Paeth or per-row brute force wins):
// every form is tried with each fixed filter (None/Sub/Up/Paeth) and with the
// minimum-sum per-row choice, screened by zlib level 6; the winning form then gets
// a per-row brute-force filter search (each row's five filters weighed by a real
// level-4 deflate against the 32 KiB written before it). The winner's filtered
// stream is then compressed twice — by Node's zlib at level 9 (default and
// filtered strategies) and by the optimal-parsing deflate below — and the smaller
// stream is kept. The optimal parser (the v2 lesson: zlib level 9 leaves 3-6% on
// rich and grey screenshots) finds LZ77 matches with hash chains, then runs a
// forward dynamic-programming parse that minimises the true Huffman-coded cost,
// iterates the Huffman lengths once, and emits one dynamic-Huffman block for the
// whole stream (a single block matters: splitting the stream resets the match
// dictionary at every boundary and cost several percent on transparent captures).
// Deterministic: fixed work per image, no clock, no environment, no randomness —
// two runs write identical bytes.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const IN = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---- CRC-32 (PNG's ISO 3309) ----
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---- PNG writing ----
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
function pngOf(chunks) {
  let size = SIG.length;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const [type, data] of chunks) {
    v.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    v.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, ct) {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  d[8] = 8;
  d[9] = ct;
  return d;
}

// ---- PNG decoding ----
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes) {
  if (bytes.length < 8 || SIG.some((b, i) => bytes[i] !== b)) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), ct: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
  }
  const { width, height, ct } = header;
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct];
  const stride = width * ch;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= ch ? samples[o + i - ch] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++)
        samples[o + i] = raw[src + i] + (((i >= ch ? samples[o + i - ch] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= ch ? samples[o + i - ch] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= ch ? samples[p + i - ch] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (ct === 6) rgba.set(samples);
  else if (ct === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (ct === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (ct === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i] * 3;
      rgba[d] = palette[e];
      rgba[d + 1] = palette[e + 1];
      rgba[d + 2] = palette[e + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { width, height, rgba };
}

// ---- Filtering ----
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++)
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}
// Every row filtered by one fixed filter.
function filterFixed(samples, width, height, bpp, type, raw) {
  const stride = width * bpp;
  for (let y = 0; y < height; y++) {
    const at = y * (stride + 1);
    raw[at] = type;
    filterRow(type, samples.subarray(y * stride, (y + 1) * stride), y === 0 ? null : samples.subarray((y - 1) * stride, y * stride), bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}
// Every row filtered by the type with the least signed absolute sum.
function filterMinsum(samples, width, height, bpp, raw) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let best = Infinity;
    let type = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const s = signedSum(trial[t]);
      if (s < best) {
        best = s;
        type = t;
      }
    }
    const at = y * (stride + 1);
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}
// Brute force per row: each of the five filters weighed by a real level-4 deflate
// of the row against the 32 KiB written before it; the smallest kept.
function filterBrute(samples, width, height, bpp, raw) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---- Optimal-parsing deflate (zopfli-style, one dynamic-Huffman block) ----
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenSym(len) {
  for (let s = 28; s >= 0; s--) if (len >= LEN_BASE[s]) return s;
  return 0;
}
function distSym(dist) {
  for (let s = 29; s >= 0; s--) if (dist >= DIST_BASE[s]) return s;
  return 0;
}
// Huffman code lengths (at most maxLen) from symbol frequencies: a heap-built
// tree, clamped, then repaired so the Kraft sum is exactly 1 (a complete code —
// an incomplete or oversubscribed length set is rejected by inflate).
function heapLengths(freq, maxLen) {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const used = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  if (used.length === 0) return lens;
  if (used.length === 1) {
    lens[used[0]] = 1;
    return lens;
  }
  const heap = used.map((s) => ({ w: freq[s], sym: s, left: null, right: null }));
  while (heap.length > 1) {
    heap.sort((a, b) => a.w - b.w);
    const a = heap.shift();
    const b = heap.shift();
    heap.push({ w: a.w + b.w, sym: -1, left: a, right: b });
  }
  const walk = (node, d) => {
    if (node.sym >= 0) {
      lens[node.sym] = d;
      return;
    }
    walk(node.left, d + 1);
    walk(node.right, d + 1);
  };
  walk(heap[0], 0);
  for (let i = 0; i < n; i++) if (lens[i] > maxLen) lens[i] = maxLen;
  const total = 1 << maxLen;
  let K = 0;
  for (let i = 0; i < n; i++) if (lens[i] > 0) K += 1 << (maxLen - lens[i]);
  while (K > total) {
    // Lengthen the least frequent symbol at the longest length below the cap.
    let best = -1;
    for (let i = 0; i < n; i++) {
      if (freq[i] > 0 && lens[i] > 0 && lens[i] < maxLen) {
        if (best < 0 || lens[i] > lens[best] || (lens[i] === lens[best] && freq[i] < freq[best])) best = i;
      }
    }
    K -= 1 << (maxLen - lens[best] - 1);
    lens[best]++;
  }
  while (K < total) {
    // Shorten the most frequent symbol at the shortest length above 1.
    let best = -1;
    for (let i = 0; i < n; i++) {
      if (freq[i] > 0 && lens[i] > 1) {
        if (best < 0 || lens[i] < lens[best] || (lens[i] === lens[best] && freq[i] > freq[best])) best = i;
      }
    }
    K += 1 << (maxLen - lens[best]);
    lens[best]--;
  }
  return lens;
}
function codesFromLengths(lens) {
  const maxLen = Math.max(0, ...lens);
  const blCount = new Uint32Array(maxLen + 1);
  for (let i = 0; i < lens.length; i++) blCount[lens[i]]++;
  blCount[0] = 0;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint32Array(lens.length);
  for (let i = 0; i < lens.length; i++) {
    const l = lens[i];
    if (l !== 0) codes[i] = nextCode[l]++;
  }
  return { codes, maxLen };
}
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>= 1;
  }
  return r;
}
class BitWriter {
  constructor() {
    this.bytes = [];
    this.bitbuf = 0;
    this.bitlen = 0;
  }
  write(code, len) {
    this.bitbuf |= code << this.bitlen;
    this.bitlen += len;
    while (this.bitlen >= 8) {
      this.bytes.push(this.bitbuf & 0xff);
      this.bitbuf >>>= 8;
      this.bitlen -= 8;
    }
  }
  writeHuff(code, len) {
    this.write(reverseBits(code, len), len);
  }
  finish() {
    if (this.bitlen > 0) {
      this.bytes.push(this.bitbuf & 0xff);
      this.bitbuf = 0;
      this.bitlen = 0;
    }
    return Uint8Array.from(this.bytes);
  }
}
// Longest LZ77 match at every position: 3-byte multiplicative hash, chains of at
// most 128 candidates, stopping early once a match of 48 or more is found.
function findMatches(data, n) {
  const lens = new Uint16Array(n);
  const dists = new Int32Array(n);
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n);
  const lim = n - 3;
  for (let i = 0; i < n; i++) {
    if (i > lim) continue;
    const h = (Math.imul(((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]), 2654435761) >>> 17) & 32767;
    let cand = head[h];
    let bestLen = 0;
    let bestDist = 0;
    let tries = 0;
    const maxLen = Math.min(258, n - i);
    while (cand >= 0 && tries < 128) {
      const dist = i - cand;
      if (dist > 32768) break;
      let l = 0;
      if (bestLen === 0 || data[cand + bestLen] === data[i + bestLen]) {
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        if (l > bestLen) {
          bestLen = l;
          bestDist = dist;
          if (l >= maxLen || l >= 48) break;
        }
      }
      cand = prev[cand];
      tries++;
    }
    if (bestLen >= 3) {
      lens[i] = bestLen;
      dists[i] = bestDist;
    }
    prev[i] = head[h];
    head[h] = i;
  }
  return { lens, dists };
}
// Cheapest parse under the given per-symbol bit costs (forward DP). The match
// candidates at a position are its short lengths, the longest length of every
// length-symbol range, and its longest match — the DP's lazy choice of a literal
// now for a longer match next is what beats a greedy parse.
function optimalParse(data, n, lens, dists, litCost, distCost) {
  const cost = new Float64Array(n + 1).fill(Infinity);
  const bp = new Int32Array(n + 1);
  const bl = new Int16Array(n + 1);
  const bd = new Int32Array(n + 1);
  cost[0] = 0;
  const lenCost = new Float64Array(29);
  for (let s = 0; s < 29; s++) lenCost[s] = litCost[257 + s] + LEN_EXTRA[s];
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c === Infinity) continue;
    const nc = c + litCost[data[i]];
    if (nc < cost[i + 1]) {
      cost[i + 1] = nc;
      bp[i + 1] = i;
      bl[i + 1] = 0;
    }
    const ml = lens[i];
    if (ml >= 3) {
      const d = dists[i];
      const dc = distCost[distSym(d)];
      const maxTry = Math.min(ml, 16);
      for (let L = 3; L <= maxTry; L++) {
        const s = lenSym(L);
        const nc2 = c + lenCost[s] + dc;
        if (nc2 < cost[i + L]) {
          cost[i + L] = nc2;
          bp[i + L] = i;
          bl[i + L] = L;
          bd[i + L] = d;
        }
      }
      if (ml > 16) {
        const s = lenSym(ml);
        const nc2 = c + lenCost[s] + dc;
        if (nc2 < cost[i + ml]) {
          cost[i + ml] = nc2;
          bp[i + ml] = i;
          bl[i + ml] = ml;
          bd[i + ml] = d;
        }
      }
      for (let s2 = 1; s2 < 29; s2++) {
        const top = s2 === 28 ? 258 : LEN_BASE[s2 + 1] - 1;
        if (top <= 16 || top >= ml) continue;
        const nc2 = c + lenCost[s2] + dc;
        if (nc2 < cost[i + top]) {
          cost[i + top] = nc2;
          bp[i + top] = i;
          bl[i + top] = top;
          bd[i + top] = d;
        }
      }
    }
  }
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  let j = n;
  while (j > 0) {
    const p = bp[j];
    const L = bl[j];
    if (L === 0) litFreq[data[p]]++;
    else {
      litFreq[257 + lenSym(L)]++;
      distFreq[distSym(bd[j])]++;
    }
    j = p;
  }
  litFreq[256] = 1;
  return { litFreq, distFreq, bp, bl, bd };
}
// One zlib stream for `raw`: a single dynamic-Huffman deflate block holding the
// optimal parse (two cost iterations: fixed costs, then the lengths of the first
// parse), wrapped with the zlib header and Adler-32.
function optimalDeflate(raw) {
  const n = raw.length;
  let a = 1;
  let b = 0;
  for (let i = 0; i < n; ) {
    const end = Math.min(n, i + 5552);
    for (; i < end; i++) {
      a += raw[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  const adler = ((b << 16) | a) >>> 0;
  const { lens, dists } = findMatches(raw, n);
  const litCost = new Float64Array(288);
  for (let i = 0; i < 288; i++) litCost[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  const distCost = new Float64Array(30);
  for (let i = 0; i < 30; i++) distCost[i] = 5 + DIST_EXTRA[i];
  let parsed = null;
  let litLens;
  let distLens;
  for (let iter = 0; iter < 2; iter++) {
    parsed = optimalParse(raw, n, lens, dists, litCost, distCost);
    litLens = heapLengths(parsed.litFreq, 15);
    distLens = heapLengths(parsed.distFreq, 15);
    for (let i = 0; i < 288; i++) litCost[i] = litLens[i];
    for (let i = 0; i < 30; i++) distCost[i] = distLens[i] + DIST_EXTRA[i];
  }
  if (distLens.every((l) => l === 0)) distLens[0] = 1; // no matches: one dummy distance code
  const { bp, bl, bd } = parsed;
  let hlit = 29;
  while (hlit > 0 && litLens[256 + hlit] === 0) hlit--;
  const HLIT = 257 + hlit;
  let hdist = 30;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  const HDIST = hdist;
  const allLens = [];
  for (let i = 0; i < HLIT; i++) allLens.push(litLens[i]);
  for (let i = 0; i < HDIST; i++) allLens.push(distLens[i]);
  const clFreq = new Uint32Array(19);
  const seq = [];
  let i = 0;
  while (i < allLens.length) {
    const v = allLens[i];
    let run = 1;
    while (i + run < allLens.length && allLens[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        seq.push([18, take - 11, 7]);
        clFreq[18]++;
        r -= take;
      }
      if (r >= 3) {
        seq.push([17, r - 3, 3]);
        clFreq[17]++;
        r = 0;
      }
      while (r > 0) {
        seq.push([0, 0, 0]);
        clFreq[0]++;
        r--;
      }
    } else {
      seq.push([v, 0, 0]);
      clFreq[v]++;
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        seq.push([16, take - 3, 2]);
        clFreq[16]++;
        r -= take;
      }
      while (r > 0) {
        seq.push([v, 0, 0]);
        clFreq[v]++;
        r--;
      }
    }
    i += run;
  }
  const clLens = heapLengths(clFreq, 7);
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  const clCodes = codesFromLengths(clLens);
  const litCodes = codesFromLengths(litLens);
  const distCodes = codesFromLengths(distLens);
  const writer = new BitWriter();
  writer.write(1, 1); // BFINAL
  writer.write(2, 2); // dynamic Huffman
  writer.write(HLIT - 257, 5);
  writer.write(HDIST - 1, 5);
  writer.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) writer.write(clLens[CL_ORDER[k]], 3);
  for (const [sym, extra, ebits] of seq) {
    writer.writeHuff(clCodes.codes[sym], clLens[sym]);
    if (ebits > 0) writer.write(extra, ebits);
  }
  const steps = [];
  let j = n;
  while (j > 0) {
    const p = bp[j];
    steps.push([p, bl[j], bd[j]]);
    j = p;
  }
  steps.reverse();
  for (const [p, L, d] of steps) {
    if (L === 0) {
      const s = raw[p];
      writer.writeHuff(litCodes.codes[s], litLens[s]);
    } else {
      const ls = lenSym(L);
      const sym = 257 + ls;
      writer.writeHuff(litCodes.codes[sym], litLens[sym]);
      if (LEN_EXTRA[ls] > 0) writer.write(L - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = distSym(d);
      writer.writeHuff(distCodes.codes[ds], distLens[ds]);
      if (DIST_EXTRA[ds] > 0) writer.write(d - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  writer.writeHuff(litCodes.codes[256], litLens[256]);
  const body = writer.finish();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(body, 2);
  const dv = new DataView(out.buffer);
  dv.setUint32(2 + body.length, adler);
  return out;
}

// ---- Image analysis ----
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
  return { opaque, grey, colours };
}
// The one fully-transparent value usable as a tRNS key (or null).
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// ---- Encode one image ----
const SCREEN = { level: 6, memLevel: 8 };
function encode(rgba, width, height) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return finish(forms, width, height);
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return finish(forms, width, height);
}
function finish(forms, width, height) {
  // Screen every form's fixed-filter and minsum variants at level 6.
  let best = null;
  for (const form of forms) {
    const size = height * (width * form.bpp + 1);
    const chunks = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    const variants = [];
    for (const t of [0, 1, 2, 4]) variants.push(filterFixed(form.samples, width, height, form.bpp, t, new Uint8Array(size)));
    variants.push(filterMinsum(form.samples, width, height, form.bpp, new Uint8Array(size)));
    for (const raw of variants) {
      const z = deflateSync(raw, SCREEN).length + chunks;
      if (best === null || z < best.bytes) best = { form, raw, bytes: z };
    }
  }
  // Brute-force per-row filter search on the winning form; keep it if smaller.
  const size = height * (width * best.form.bpp + 1);
  const chunks = (best.form.plte === null ? 0 : 12 + best.form.plte.length) + (best.form.trns === null ? 0 : 12 + best.form.trns.length);
  const brute = filterBrute(best.form.samples, width, height, best.form.bpp, new Uint8Array(size));
  const bz = deflateSync(brute, SCREEN).length + chunks;
  if (bz < best.bytes) {
    best = { form: best.form, raw: brute, bytes: bz };
  }
  // Final compression: zlib level 9 (two strategies) and the optimal parser —
  // the smaller stream wins.
  let zlib = null;
  for (const strategy of [0, 1]) {
    const z = deflateSync(best.raw, { level: 9, memLevel: 9, strategy });
    if (zlib === null || z.length < zlib.length) zlib = z;
  }
  const optimal = optimalDeflate(best.raw);
  if (optimal.length < zlib.length) zlib = optimal;
  const { form } = best;
  const out = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) out.push(['PLTE', form.plte]);
  if (form.trns !== null) out.push(['tRNS', form.trns]);
  out.push(['IDAT', new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length)]);
  out.push(['IEND', new Uint8Array(0)]);
  return pngOf(out);
}

// ---- Main ----
for (const id of readdirSync(IN).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(IN, id, 'image.png'))));
  mkdirSync(join(OUT, id), { recursive: true });
  writeFileSync(join(OUT, id, 'image.png'), encode(image.rgba, image.width, image.height));
}
