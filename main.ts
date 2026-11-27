// png-squeeze: lossless PNG re-encoder. Reads stored RGBA screenshots from
// /input/<id>/image.png and writes the smallest lossless PNG it can to
// /output/<id>/image.png. Deterministic: no clock, no randomness, no env
// variation (env only selects the input/output directories, as the starter).
// Method:
//  1. Decode from scratch (all 5 filters, colour types 0/2/3/4/6).
//  2. Reduce colour type: palette (<=256 colours, count and luminance
//     orders, transparent entries first) / grey / grey+alpha / RGB / RGBA,
//     plus a tRNS key when a single fully-transparent value fits.
//  3. Screen per-row filter strategies (fixed 0, fewest-distinct-pairs,
//     per-row brute force by real level-4 deflate cost) by real zlib
//     level 9 size; keep the winner.
//  4. Re-encode the winner with a stronger pure-JS deflate: hash-chain
//     LZ77 (gain-based match choice), optimal-parse dynamic programming
//     over code-boundary lengths, length-limited Huffman rebuilt per
//     block and once more from the parsed tokens (2 iterations); keep
//     whichever of it or zlib level 9 is smaller, per image.
// Pure Node built-ins, no installs, no network.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const IN = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---- CRC-32 (PNG) ----
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(b: Uint8Array, s: number, e: number): number {
  let c = -1;
  for (let i = s; i < e; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(buf: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < buf.length; ) {
    const e = Math.min(buf.length, i + 5552);
    for (; i < e; i++) {
      a += buf[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---- PNG decode (bit depth 8, colour types 0/2/3/4/6) ----
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
const CHAN: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let ct = 6;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      ct = data[9];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const bpp = CHAN[ct];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++)
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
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
    const pal = palette as Uint8Array;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i] * 3;
      rgba[d] = pal[e];
      rgba[d + 1] = pal[e + 1];
      rgba[d + 2] = pal[e + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { width, height, rgba };
}

// ---- PNG encode ----
function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width: number, height: number, ct: number): Uint8Array {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = ct;
  return d;
}

// ---- filters ----
function filterRow(t: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (t === 0) out.set(cur);
  else if (t === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (t === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (t === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}
// Filter `samples` by strategy: a fixed type, 'pairs' (fewest distinct
// neighbouring byte pairs per row), or 'brute' (each trial row scored by a
// real level-4 deflate over the 32 KiB of filtered data already written).
function filtered(samples: Uint8Array, width: number, height: number, bpp: number, mode: number | string): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof mode === 'number') {
      raw[at] = mode;
      filterRow(mode, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    if (mode === 'brute') {
      const before = raw.subarray(Math.max(0, at - 32768), at);
      let type = 0;
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        trial[t][0] = t;
        filterRow(t, cur, prev, bpp, trial[t].subarray(1));
        const c = deflateSync(
          trial[t],
          before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before },
        ).length;
        if (c < best) {
          best = c;
          type = t;
        }
      }
      raw.set(trial[type], at);
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const s = pairsOf(trial[t].subarray(1), seen, ++stamp);
      if (s < best) {
        best = s;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type].subarray(1), at + 1);
  }
  return raw;
}

// ---- colour analysis & forms ----
interface Form {
  ct: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
}
const lumOf = (w: number): number => 299 * (w & 255) + 587 * ((w >> 8) & 255) + 114 * ((w >> 16) & 255);
function paletteForm(rgba: Uint8Array, entries: [number, number][], order: string): Form {
  const key = (e: [number, number]): number => (order === 'luminance' ? lumOf(e[0]) : -e[1]);
  const sorted = [...entries].sort((a, b) => {
    const ta = (a[0] >>> 24) === 255 ? 1 : 0;
    const tb = (b[0] >>> 24) === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && (a[0] >>> 24) !== (b[0] >>> 24)) return (a[0] >>> 24) - (b[0] >>> 24);
    const ka = key(a);
    const kb = key(b);
    return ka !== kb ? ka - kb : a[0] - b[0];
  });
  const index = new Map<number, number>(sorted.map((e, i) => [e[0], i]));
  const plte = new Uint8Array(sorted.length * 3);
  let trn = 0;
  sorted.forEach((e, i) => {
    plte[i * 3] = e[0] & 255;
    plte[i * 3 + 1] = (e[0] >> 8) & 255;
    plte[i * 3 + 2] = (e[0] >> 16) & 255;
    if ((e[0] >>> 24) !== 255) trn = i + 1;
  });
  const trns = trn === 0 ? null : Uint8Array.from(sorted.slice(0, trn), (e) => e[0] >>> 24);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]) as number;
  return { ct: 3, bpp: 1, samples: indices, plte, trns };
}
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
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
function formsOf(rgba: Uint8Array): Form[] {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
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
  const forms: Form[] = [];
  if (!many) {
    const entries = [...counts.entries()];
    forms.push(paletteForm(rgba, entries, 'count'));
    forms.push(paletteForm(rgba, entries, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  if (grey) {
    if (opaque || key !== null) {
      const g = new Uint8Array(n);
      for (let i = 0; i < n; i++) g[i] = rgba[i * 4];
      forms.push({ ct: 0, bpp: 1, samples: g, plte: null, trns: key === null ? null : Uint8Array.of(0, key) });
    } else {
      const g = new Uint8Array(n * 2);
      for (let i = 0; i < n; i++) {
        g[i * 2] = rgba[i * 4];
        g[i * 2 + 1] = rgba[i * 4 + 3];
      }
      forms.push({ ct: 4, bpp: 2, samples: g, plte: null, trns: null });
    }
  } else if (opaque || key !== null) {
    const rgb = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      rgb[i * 3] = rgba[i * 4];
      rgb[i * 3 + 1] = rgba[i * 4 + 1];
      rgb[i * 3 + 2] = rgba[i * 4 + 2];
    }
    forms.push({
      ct: 2,
      bpp: 3,
      samples: rgb,
      plte: null,
      trns: key === null ? null : Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff),
    });
  } else {
    forms.push({ ct: 6, bpp: 4, samples: rgba, plte: null, trns: null });
  }
  return forms;
}

// ---- custom deflate: hash-chain LZ77 + optimal-parse DP + dynamic Huffman ----
// Deflate tables.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenSym(l: number): number {
  for (let s = 0; s < 29; s++) {
    const mx = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
    if (l >= LEN_BASE[s] && l <= mx) return 257 + s;
  }
  return 285;
}
function distSym(d: number): number {
  for (let s = 0; s < 30; s++) {
    const mx = s === 29 ? 32768 : DIST_BASE[s + 1] - 1;
    if (d >= DIST_BASE[s] && d <= mx) return s;
  }
  return 29;
}
// Lengths a match may end at without changing its code cost: the ends of
// the length-code segments, plus the longest length itself.
const BOUND = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const ISB = (() => {
  const t = new Uint8Array(259);
  for (const b of BOUND) t[b] = 1;
  return t;
})();
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Length-limited Huffman code lengths from symbol frequencies: build the
// Huffman tree, then fix any length over maxBits the zlib way (move the
// overflow down one level at a time) and reassign lengths by frequency.
function buildLengths(freq: Uint32Array, maxBits: number): Uint8Array {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lens;
  if (syms.length === 1) {
    lens[syms[0]] = 1;
    return lens;
  }
  const nodeF = new Float64Array(2 * n);
  const nodeD = new Int32Array(2 * n);
  const parent = new Int32Array(2 * n).fill(-1);
  for (let i = 0; i < n; i++) nodeF[i] = freq[i];
  const heap: number[] = [];
  const less = (a: number, b: number): boolean => nodeF[a] < nodeF[b] || (nodeF[a] === nodeF[b] && nodeD[a] < nodeD[b]);
  const push = (x: number): void => {
    heap.push(x);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (less(heap[i], heap[p])) {
        const t = heap[i];
        heap[i] = heap[p];
        heap[p] = t;
        i = p;
      } else break;
    }
  };
  const pop = (): number => {
    const top = heap[0];
    const last = heap.pop() as number;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === i) break;
        const t = heap[i];
        heap[i] = heap[m];
        heap[m] = t;
        i = m;
      }
    }
    return top;
  };
  for (const s of syms) push(s);
  let nn = n;
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    nodeF[nn] = nodeF[a] + nodeF[b];
    nodeD[nn] = Math.max(nodeD[a], nodeD[b]) + 1;
    parent[a] = nn;
    parent[b] = nn;
    push(nn);
    nn++;
  }
  const depth = new Int32Array(n);
  for (const s of syms) {
    let d = 0;
    let x = s;
    while (parent[x] !== -1) {
      d++;
      x = parent[x];
    }
    depth[s] = d;
  }
  const blCount = new Array(maxBits + 2).fill(0);
  let overflow = 0;
  for (const s of syms) {
    if (depth[s] > maxBits) overflow++;
    else blCount[depth[s]]++;
  }
  if (overflow > 0) {
    blCount[maxBits] += overflow;
    do {
      let bits = maxBits - 1;
      while (blCount[bits] === 0) bits--;
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxBits]--;
      overflow -= 2;
    } while (overflow > 0);
    const sorted = [...syms].sort((a, b) => freq[b] - freq[a] || a - b);
    let k = 0;
    for (let bits = 1; bits <= maxBits; bits++) for (let j = 0; j < blCount[bits]; j++) lens[sorted[k++]] = bits;
    return lens;
  }
  for (const s of syms) lens[s] = depth[s];
  return lens;
}
function canon(lens: Uint8Array): Int32Array {
  const n = lens.length;
  const codes = new Int32Array(n);
  const blCount = new Array(16).fill(0);
  for (let i = 0; i < n; i++) if (lens[i]) blCount[lens[i]]++;
  const nextCode = new Array(16).fill(0);
  let code = 0;
  for (let b = 1; b <= 15; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  for (let i = 0; i < n; i++) {
    const l = lens[i];
    if (l) {
      codes[i] = nextCode[l];
      nextCode[l]++;
    }
  }
  return codes;
}
class BitWriter {
  bytes: number[] = [];
  acc = 0;
  nbits = 0;
  put(v: number, len: number): void {
    this.acc |= (v & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 255);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  putRev(code: number, len: number): void {
    let r = 0;
    for (let i = 0; i < len; i++) r = (r << 1) | ((code >> i) & 1);
    this.put(r, len);
  }
  align(): void {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 255);
      this.acc = 0;
      this.nbits = 0;
    }
  }
  rawByte(b: number): void {
    this.bytes.push(b);
  }
}
// One deflate block's tokens, emitted as a dynamic Huffman block.
type Tok = [number, number, number]; // [0 literal byte] | [1 match length, dist]
function emitDynamic(bw: BitWriter, toks: Tok[], litLen: Uint8Array, distLen: Uint8Array): void {
  let hlit = 257;
  for (let i = 285; i >= 257; i--) if (litLen[i]) { hlit = i + 1; break; }
  let hdist = 1;
  for (let i = 29; i >= 0; i--) if (distLen[i]) { hdist = i + 1; break; }
  const lensArr: number[] = [];
  for (let i = 0; i < hlit; i++) lensArr.push(litLen[i]);
  for (let i = 0; i < hdist; i++) lensArr.push(distLen[i]);
  const clFreq = new Uint32Array(19);
  const seq: [number, number, number][] = [];
  let i = 0;
  while (i < lensArr.length) {
    const v = lensArr[i];
    let run = 1;
    while (i + run < lensArr.length && lensArr[i + run] === v) run++;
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
  const clLen = buildLengths(clFreq, 7);
  const clCode = canon(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.put(hlit - 257, 5);
  bw.put(hdist - 1, 5);
  bw.put(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.put(clLen[CL_ORDER[k]], 3);
  for (const [s, ev, eb] of seq) {
    bw.putRev(clCode[s], clLen[s]);
    if (eb) bw.put(ev, eb);
  }
  const litCode = canon(litLen);
  const distCode = canon(distLen);
  for (const t of toks) {
    if (t[0] === 0) {
      bw.putRev(litCode[t[1]], litLen[t[1]]);
    } else {
      const ls = lenSym(t[1]);
      bw.putRev(litCode[ls], litLen[ls]);
      const e = LEN_EXT[ls - 257];
      if (e) bw.put(t[1] - LEN_BASE[ls - 257], e);
      const ds = distSym(t[2]);
      bw.putRev(distCode[ds], distLen[ds]);
      const de = DIST_EXT[ds];
      if (de) bw.put(t[2] - DIST_BASE[ds], de);
    }
  }
  bw.putRev(litCode[256], litLen[256]);
}
// Longest match per position by hash chain, keeping the candidate with the
// best fixed-Huffman gain (a short near match often beats a long far one).
function phaseA(data: Uint8Array, maxChain: number): { bestLen: Int32Array; bestDist: Int32Array } {
  const n = data.length;
  const bestLen = new Int32Array(n);
  const bestDist = new Int32Array(n);
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const fixedLitLen = new Int32Array(286);
  for (let i = 0; i < 286; i++) fixedLitLen[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  const lenCostF = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const ss = lenSym(l);
    lenCostF[l] = fixedLitLen[ss] + LEN_EXT[ss - 257];
  }
  const distCostF = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const ss = distSym(d);
    distCostF[d] = 5 + DIST_EXT[ss];
  }
  for (let p = 0; p + 2 < n; p++) {
    const h = ((data[p] << 10) ^ (data[p + 1] << 5) ^ data[p + 2]) & 32767;
    let cand = head[h];
    let best = 0;
    let bd = 0;
    let bestGain = 0;
    let chain = 0;
    const maxL = Math.min(258, n - p);
    while (cand >= 0 && chain < maxChain) {
      const dist = p - cand;
      if (dist > 32768) break;
      let l = 0;
      if (!(best > 0 && data[cand + best] !== data[p + best])) {
        while (l < maxL && data[cand + l] === data[p + l]) l++;
        if (l >= 3) {
          const gain = 8 * l - (lenCostF[l] + distCostF[dist]);
          if (gain > bestGain || (gain === bestGain && l > best)) {
            best = l;
            bd = dist;
            bestGain = gain;
            if (l >= maxL) break;
          }
        }
      }
      cand = prev[cand];
      chain++;
    }
    if (best >= 3) {
      bestLen[p] = best;
      bestDist[p] = bd;
    }
    prev[p] = head[h];
    head[h] = p;
  }
  return { bestLen, bestDist };
}
function encodeWithLengths(
  data: Uint8Array,
  bestLen: Int32Array,
  bestDist: Int32Array,
  gLitLen: Uint8Array,
  gDistLen: Uint8Array,
  blockSize: number,
): { stream: Uint8Array; lf: Uint32Array; df: Uint32Array } {
  const n = data.length;
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const s = lenSym(l);
    lenCost[l] = gLitLen[s] + LEN_EXT[s - 257];
  }
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const s = distSym(d);
    distCost[d] = gDistLen[s] + DIST_EXT[s];
  }
  const bw = new BitWriter();
  bw.bytes.push(0x78, 0x9c);
  const nBlocks = Math.max(1, Math.ceil(n / blockSize));
  const totLf = new Uint32Array(286);
  const totDf = new Uint32Array(30);
  for (let bi = 0; bi < nBlocks; bi++) {
    const bs = bi * blockSize;
    const be = Math.min(n, bs + blockSize);
    const m = be - bs;
    const last = bi === nBlocks - 1;
    const cost = new Float64Array(m + 1).fill(Infinity);
    cost[0] = 0;
    const par = new Int32Array(m + 1);
    const plen = new Int32Array(m + 1);
    const pdist = new Int32Array(m + 1);
    for (let idx = 0; idx < m; idx++) {
      const ci = cost[idx];
      if (!isFinite(ci)) continue;
      const g = bs + idx;
      const litC = ci + gLitLen[data[g]];
      if (litC < cost[idx + 1]) {
        cost[idx + 1] = litC;
        par[idx + 1] = idx;
        plen[idx + 1] = 1;
        pdist[idx + 1] = 0;
      }
      const Lm = Math.min(bestLen[g], m - idx);
      if (Lm >= 3) {
        const dc = distCost[bestDist[g]];
        for (let k = 0; k < BOUND.length; k++) {
          const L = BOUND[k];
          if (L > Lm) break;
          const c = ci + lenCost[L] + dc;
          if (c < cost[idx + L]) {
            cost[idx + L] = c;
            par[idx + L] = idx;
            plen[idx + L] = L;
            pdist[idx + L] = bestDist[g];
          }
        }
        if (!ISB[Lm]) {
          const c = ci + lenCost[Lm] + dc;
          if (c < cost[idx + Lm]) {
            cost[idx + Lm] = c;
            par[idx + Lm] = idx;
            plen[idx + Lm] = Lm;
            pdist[idx + Lm] = bestDist[g];
          }
        }
      }
    }
    const rev: Tok[] = [];
    let idx = m;
    while (idx > 0) {
      const j = par[idx];
      const L = plen[idx];
      if (L === 1) rev.push([0, data[bs + j], 0]);
      else rev.push([1, L, pdist[idx]]);
      idx = j;
    }
    rev.reverse();
    for (const t of rev) {
      if (t[0] === 0) totLf[t[1]]++;
      else {
        totLf[lenSym(t[1])]++;
        totDf[distSym(t[2])]++;
      }
    }
    totLf[256] += 1;
    const hasMatch = rev.some((t) => t[0] === 1);
    bw.put(last ? 1 : 0, 1);
    if (!hasMatch) {
      bw.put(0, 2);
      bw.align();
      for (let s = 0; s < m; s += 65535) {
        const len = Math.min(65535, m - s);
        bw.rawByte(len & 255);
        bw.rawByte(len >>> 8);
        bw.rawByte(~len & 255);
        bw.rawByte((~len >>> 8) & 255);
        for (let k = 0; k < len; k++) bw.rawByte(data[bs + s + k]);
      }
    } else {
      const blf = new Uint32Array(286);
      const bdf = new Uint32Array(30);
      for (const t of rev) {
        if (t[0] === 0) blf[t[1]]++;
        else {
          blf[lenSym(t[1])]++;
          bdf[distSym(t[2])]++;
        }
      }
      blf[256] = 1;
      const blit = buildLengths(blf, 15);
      const bdist = buildLengths(bdf, 15);
      bw.put(2, 2);
      emitDynamic(bw, rev, blit, bdist);
    }
  }
  bw.align();
  const ad = adler32(data);
  bw.rawByte((ad >>> 24) & 255);
  bw.rawByte((ad >>> 16) & 255);
  bw.rawByte((ad >>> 8) & 255);
  bw.rawByte(ad & 255);
  return { stream: Uint8Array.from(bw.bytes), lf: totLf, df: totDf };
}
// The custom deflate: LZ77 + optimal parse, Huffman lengths iterated once
// from the parsed tokens. Returns a complete zlib stream.
function deflateCustom(data: Uint8Array): Uint8Array {
  const n = data.length;
  const { bestLen, bestDist } = phaseA(data, 128);
  const lf = new Uint32Array(286);
  const df = new Uint32Array(30);
  let p = 0;
  while (p < n) {
    const l = bestLen[p];
    if (l >= 3) {
      lf[lenSym(l)]++;
      df[distSym(bestDist[p])]++;
      p += l;
    } else {
      lf[data[p]]++;
      p++;
    }
  }
  lf[256] = 1;
  const litLen = buildLengths(lf, 15);
  const distLen = buildLengths(df, 15);
  let res = encodeWithLengths(data, bestLen, bestDist, litLen, distLen, 131072);
  const litLen2 = buildLengths(res.lf, 15);
  const distLen2 = buildLengths(res.df, 15);
  const res2 = encodeWithLengths(data, bestLen, bestDist, litLen2, distLen2, 131072);
  if (res2.stream.length < res.stream.length) res = res2;
  return res.stream;
}

// ---- per-image encode: screen forms x filter strategies, keep the winner ----
function modesFor(form: Form): (number | string)[] {
  if (form.ct === 3) return [0, 'pairs'];
  if (form.ct === 0 || form.ct === 4) return [0, 'pairs', 'brute'];
  return [0, 'brute'];
}
function encodeOne(rgba: Uint8Array, width: number, height: number): Uint8Array {
  let bestRaw: Uint8Array | null = null;
  let bestForm: Form | null = null;
  let bestBytes = Infinity;
  for (const form of formsOf(rgba)) {
    const chunkBytes = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    for (const mode of modesFor(form)) {
      const raw = filtered(form.samples, width, height, form.bpp, mode);
      const z = deflateSync(raw, { level: 9 });
      const total = z.length + chunkBytes;
      if (total < bestBytes) {
        bestBytes = total;
        bestRaw = raw;
        bestForm = form;
      }
    }
  }
  const form = bestForm as Form;
  const raw = bestRaw as Uint8Array;
  let bestZ: Uint8Array = deflateSync(raw, { level: 9 });
  for (const opts of [
    { level: 9, strategy: constants.Z_FILTERED },
    { level: 9, memLevel: 9 },
  ]) {
    const z = deflateSync(raw, opts);
    if (z.length < bestZ.length) bestZ = z;
  }
  const cz = deflateCustom(raw);
  if (cz.length < bestZ.length) bestZ = cz;
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, form.ct)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', bestZ]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

for (const id of readdirSync(IN).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(IN, id, 'image.png'))));
  mkdirSync(join(OUT, id), { recursive: true });
  writeFileSync(join(OUT, id, 'image.png'), encodeOne(rgba, width, height));
}
