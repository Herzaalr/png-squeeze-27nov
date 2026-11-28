// png-squeeze-01 entry: deterministic PNG re-encoder.
// PNG codec + colour-type reduction + per-row filter screen + optimal-parse
// DEFLATE (zopfli-style, fixed work, no clock, no randomness, no network).
// Node 22, erasable TypeScript only, node built-ins only.
import { mkdirSync, readdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ================= PNG codec =================
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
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

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('bad signature');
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
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error('bad CRC ' + type);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
  }
  if (!ended || !header) throw new Error('no IEND/IHDR');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('bad inflate length');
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
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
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
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s2 = 0, d = 0; i < n; i++, s2 += 3, d += 4) {
      rgba[d] = samples[s2];
      rgba[d + 1] = samples[s2 + 1];
      rgba[d + 2] = samples[s2 + 2];
      rgba[d + 3] = ((samples[s2] << 16) | (samples[s2 + 1] << 8) | samples[s2 + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s2 = 0, d = 0; i < n; i++, s2 += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s2];
      rgba[d + 3] = samples[s2 + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ================= image analysis / forms =================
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
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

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
  // First-occurrence order: colours arrive in Map insertion order (first
  // occurrence); a stable sort with a 0 comparator keeps it. Transparent
  // entries sort first in every order so tRNS stays short.
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return 0;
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
  return { plte, trns, indices };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  // Palette only for non-grey images with <=256 colours: for grey images
  // the grey form always beats every palette ordering (measured on 6 grey
  // images across 3 drawn sets), so skip the palette screen there.
  if (colours !== null && !grey) {
    for (const order of ['count', 'luminance', 'first']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, order });
    }
    return forms;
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, order: '' });
  return forms;
}

// ================= filter screen =================
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });

function pairsOf(row, seen, stamp) {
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

// Filter `samples` by `choice` (0-4, 'minsum', 'pairs', 'brute') into raw.
function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

const FILTERS = {
  paletteCount: [0],
  paletteLuminance: [0, 'minsum', 'brute'],
  paletteFirst: [0, 1, 'minsum'],
  channels: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
};

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Screen all forms x filters by zlib level 6; return candidates sorted by
// size (smallest first), each {form, choice, data, bytes}.
function screen(rgba, width, height) {
  const out = [];
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    const key = form.colourType === 3 ? 'palette' + form.order[0].toUpperCase() + form.order.slice(1) : 'channels';
    const filters = FILTERS[key] || FILTERS.channels;
    for (const choice of filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, new Uint8Array(size));
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      out.push({ form, choice, data, bytes });
    }
  }
  out.sort((a, b) => a.bytes - b.bytes);
  return out;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// Optimal-parse DEFLATE (zopfli-style, lean) + zlib wrapper. Pure JS, no deps.
// Design: hash-chain longest match (cached), 2 DP passes (fixed costs, then
// Huffman costs), length-limited Huffman via frequency scaling, dynamic/fixed/
// stored block choice. Deterministic: fixed work, no clock, no randomness.

const MAX_MATCH = 258;
const MIN_MATCH = 3;
const WINDOW = 32768;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// length symbol + extra value for every length 3..258
const LEN_SYM = new Int16Array(259);
const LEN_EVAL = new Int16Array(259);
for (let s = 0; s < 29; s++) {
  const lo = LEN_BASE[s];
  const hi = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
  for (let l = lo; l <= hi; l++) { LEN_SYM[l] = s; LEN_EVAL[l] = l - lo; }
}
// distance symbol + extra value for every distance 1..32768
const DIST_SYM = new Int16Array(WINDOW + 1);
const DIST_EVAL = new Int16Array(WINDOW + 1);
for (let s = 0; s < 30; s++) {
  const lo = DIST_BASE[s];
  const hi = s === 29 ? WINDOW : DIST_BASE[s + 1] - 1;
  for (let d = lo; d <= hi; d++) { DIST_SYM[d] = s; DIST_EVAL[d] = d - lo; }
}

const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);


// ---- Huffman lengths (maxBits) from frequencies. Symbols with freq 0 get 0.
// Builds a Huffman tree by repeated two-smallest; if depth exceeds maxBits,
// halve frequencies (floor 1 for used symbols) and rebuild.
function huffLengths(freq, maxBits) {
  const n = freq.length;
  const used = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  const lengths = new Uint8Array(n);
  if (used.length === 0) return lengths;
  if (used.length === 1) { lengths[used[0]] = 1; return lengths; }
  const f = new Int32Array(n);
  for (let scale = 0; ; scale++) {
    for (const s of used) f[s] = Math.max(1, freq[s] >> scale);
    // two-queue-free tree build: node list, repeatedly merge two smallest.
    const nodes = []; // {freq, sym(-1 internal), left, right}
    for (const s of used) nodes.push({ f: f[s], sym: s, left: -1, right: -1 });
    const idx = nodes.map((_, i) => i);
    // simple selection: repeatedly find two smallest among active
    const active = idx.slice();
    const parent = new Int32Array(2 * used.length).fill(-1);
    let next = nodes.length;
    while (active.length > 1) {
      let a = -1, b = -1;
      for (const k of active) {
        if (a < 0 || nodes[k].f < nodes[a].f) { b = a; a = k; }
        else if (b < 0 || nodes[k].f < nodes[b].f) b = k;
      }
      const na = nodes.length;
      nodes.push({ f: nodes[a].f + nodes[b].f, sym: -1, left: a, right: b });
      parent[a] = na; parent[b] = na;
      active.splice(active.indexOf(a), 1);
      active.splice(active.indexOf(b), 1);
      active.push(na);
      next++;
    }
    const root = active[0];
    // depths
    let maxDepth = 0;
    const stack = [[root, 0]];
    while (stack.length) {
      const [nd, d] = stack.pop();
      const node = nodes[nd];
      if (node.sym >= 0) {
        lengths[node.sym] = Math.max(1, d);
        if (d > maxDepth) maxDepth = d;
      } else {
        stack.push([node.left, d + 1]);
        stack.push([node.right, d + 1]);
      }
    }
    if (maxDepth <= maxBits) return lengths;
    // otherwise halve again (lengths array overwritten next round)
  }
}

function canonicalCodes(lengths) {
  const n = lengths.length;
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let b = 1; b < 16; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Int32Array(n);
  for (let i = 0; i < n; i++) { const l = lengths[i]; if (l) codes[i] = nextCode[l]++; }
  return codes;
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | ((code >> i) & 1); }
  return r;
}

class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.pos = 0;
    this.bitbuf = 0;
    this.bitcnt = 0;
  }
  ensure(n) {
    if (this.pos + n + 8 > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n + 8));
      nb.set(this.buf.subarray(0, this.pos));
      this.buf = nb;
    }
  }
  writeBits(value, len) {
    this.bitbuf |= (value << this.bitcnt);
    this.bitcnt += len;
    while (this.bitcnt >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  writeCode(revCode, len) { this.writeBits(revCode, len); }
  align() {
    if (this.bitcnt > 0) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf = 0; this.bitcnt = 0;
    }
  }
  finish() {
    this.align();
    return this.buf.subarray(0, this.pos);
  }
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// RLE-encode a code-length array -> list of [symbol, extraValue, extraBits]
function rleLengths(lengths) {
  const out = [];
  let i = 0;
  const n = lengths.length;
  while (i < n) {
    const v = lengths[i];
    if (v === 0) {
      let j = i;
      while (j < n && lengths[j] === 0) j++;
      let run = j - i;
      while (run >= 11) { const take = Math.min(run, 138); out.push([18, take - 11, 7]); run -= take; }
      if (run >= 3) { out.push([17, run - 3, 3]); run = 0; }
      while (run > 0) { out.push([0, 0, 0]); run--; }
      i = j;
    } else {
      let j = i + 1;
      while (j < n && lengths[j] === v) j++;
      out.push([v, 0, 0]);
      let run = j - i - 1;
      while (run >= 3) { const take = Math.min(run, 6); out.push([16, take - 3, 2]); run -= take; }
      while (run > 0) { out.push([v, 0, 0]); run--; }
      i = j;
    }
  }
  return out;
}

// Emit one dynamic-Huffman block (BFINAL=1). tokens: see tokensFromParse.
function emitDynamicBlock(w, litLen, distLen, tokens, start, end, distStart, isFinal) {
  tokens.idx = distStart;
  // A block with no matches still needs one (dummy) distance code of length 1.
  let allDistZero = true;
  for (let i = 0; i < 30; i++) if (distLen[i]) { allDistZero = false; break; }
  if (allDistZero) distLen[0] = 1;
  // trim HLIT/HDIST
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLen.subarray(0, hlit), 0);
  all.set(distLen.subarray(0, hdist), hlit);
  const rle = rleLengths(all);
  const clFreq = new Int32Array(19);
  for (const [s] of rle) clFreq[s]++;
  const clLen = huffLengths(clFreq, 7);
  // A Huffman code with a single symbol is only valid at length 1; make sure
  // the CL code has at least two symbols (add a dummy length-1 code).
  let clUsed = 0;
  for (let i = 0; i < 19; i++) if (clLen[i]) clUsed++;
  if (clUsed === 1) {
    for (let i = 0; i < 19; i++) {
      if (!clLen[i] && !clFreq[i]) { clLen[i] = 1; break; }
    }
  }
  const clCode = canonicalCodes(clLen);
  const clRev = new Int32Array(19);
  for (let i = 0; i < 19; i++) clRev[i] = reverseBits(clCode[i], clLen[i]);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  w.writeBits(isFinal ? 1 : 0, 1); // BFINAL
  w.writeBits(2, 2); // BTYPE dynamic
  w.writeBits(hlit - 257, 5);
  w.writeBits(hdist - 1, 5);
  w.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.writeBits(clLen[CL_ORDER[k]], 3);
  for (const [s, ev, eb] of rle) {
    w.writeCode(clRev[s], clLen[s]);
    if (eb) w.writeBits(ev, eb);
  }
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  const litRev = new Int32Array(288);
  const distRev = new Int32Array(30);
  for (let i = 0; i < 288; i++) litRev[i] = reverseBits(litCode[i], litLen[i]);
  for (let i = 0; i < 30; i++) distRev[i] = reverseBits(distCode[i], distLen[i]);
  for (let j = start; j < end; j++) {
    const t = tokens[j];
    if (t >= 0) {
      w.writeCode(litRev[t], litLen[t]);
    } else {
      const len = -t;
      const dist = tokens.dist[tokens.idx++];
      const ls = LEN_SYM[len];
      w.writeCode(litRev[257 + ls], litLen[257 + ls]);
      if (LEN_EXTRA[ls]) w.writeBits(LEN_EVAL[len], LEN_EXTRA[ls]);
      const ds = DIST_SYM[dist];
      w.writeCode(distRev[ds], distLen[ds]);
      if (DIST_EXTRA[ds]) w.writeBits(DIST_EVAL[dist], DIST_EXTRA[ds]);
    }
  }
  w.writeCode(litRev[256], litLen[256]);
  return w;
}

function emitDynamic(w, litLen, distLen, tokens) {
  return emitDynamicBlock(w, litLen, distLen, tokens, 0, tokens.length, 0, true);
}

function emitFixed(w, tokens) {
  const litCode = canonicalCodes(FIXED_LIT_LEN);
  const distCode = canonicalCodes(FIXED_DIST_LEN);
  const litRev = new Int32Array(288);
  const distRev = new Int32Array(30);
  for (let i = 0; i < 288; i++) litRev[i] = reverseBits(litCode[i], FIXED_LIT_LEN[i]);
  for (let i = 0; i < 30; i++) distRev[i] = reverseBits(distCode[i], 5);
  w.writeBits(1, 1);
  w.writeBits(1, 2); // BTYPE fixed
  tokens.idx = 0;
  for (const t of tokens) {
    if (t >= 0) {
      w.writeCode(litRev[t], FIXED_LIT_LEN[t]);
    } else {
      const len = -t;
      const dist = tokens.dist[tokens.idx++];
      const ls = LEN_SYM[len];
      w.writeCode(litRev[257 + ls], FIXED_LIT_LEN[257 + ls]);
      if (LEN_EXTRA[ls]) w.writeBits(LEN_EVAL[len], LEN_EXTRA[ls]);
      const ds = DIST_SYM[dist];
      w.writeCode(distRev[ds], 5);
      if (DIST_EXTRA[ds]) w.writeBits(DIST_EVAL[dist], DIST_EXTRA[ds]);
    }
  }
  w.writeCode(litRev[256], FIXED_LIT_LEN[256]);
  return w;
}

// tokens: array of ints; literal >= 0; match = -len; dists in tokens.dist (parallel queue)
function tokensFromParse(data, chLen, chDist) {
  const tokens = [];
  const dists = [];
  let i = data.length;
  const seq = [];
  while (i > 0) {
    const l = chLen[i];
    if (l === 0) { seq.push(data[i - 1]); i--; }
    else { seq.push(-l); dists.push(chDist[i]); i -= l; }
  }
  seq.reverse();
  dists.reverse();
  for (const s of seq) tokens.push(s);
  tokens.dist = dists;
  tokens.idx = 0;
  return tokens;
}

function dataBitsOf(tokens, litLen, distLen) {
  let bits = 0;
  tokens.idx = 0;
  for (const t of tokens) {
    if (t >= 0) bits += litLen[t];
    else {
      const len = -t;
      const dist = tokens.dist[tokens.idx++];
      bits += litLen[257 + LEN_SYM[len]] + LEN_EXTRA[LEN_SYM[len]] + distLen[DIST_SYM[dist]] + DIST_EXTRA[DIST_SYM[dist]];
    }
  }
  bits += litLen[256];
  return bits;
}

// Exact header bit count of the dynamic block emitDynamic would write.
function dynamicHeaderBits(litLen, distLen) {
  const dl = Uint8Array.from(distLen);
  let allZero = true;
  for (let i = 0; i < 30; i++) if (dl[i]) { allZero = false; break; }
  if (allZero) dl[0] = 1;
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && dl[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLen.subarray(0, hlit), 0);
  all.set(dl.subarray(0, hdist), hlit);
  const rle = rleLengths(all);
  const clFreq = new Int32Array(19);
  for (const [s] of rle) clFreq[s]++;
  const clLen = huffLengths(clFreq, 7);
  let clUsed = 0;
  for (let i = 0; i < 19; i++) if (clLen[i]) clUsed++;
  if (clUsed === 1) {
    for (let i = 0; i < 19; i++) {
      if (!clLen[i] && !clFreq[i]) { clLen[i] = 1; break; }
    }
  }
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 3 + 5 + 5 + 4 + 3 * hclen;
  for (const [s, , eb] of rle) bits += clLen[s] + eb;
  return bits;
}

// Split the token stream into K uniform blocks (by input-byte offset) and
// re-encode each with its own Huffman tree. Returns {bits, blocks} where
// blocks = [{start, end, distStart, litLen, distLen}], or null when K <= 1.
function splitBits(tokens, dataLen, K) {
  if (K <= 1) return null;
  const { bounds, distAt } = splitBounds(tokens, dataLen, K);
  const huffs = blockHuffmans(tokens, bounds, distAt, K);
  const blocks = [];
  let bits = 0;
  for (let b = 0; b < K; b++) {
    const { litLen, distLen } = huffs[b];
    let db = litLen[256];
    let di = distAt[b];
    for (let j = bounds[b]; j < bounds[b + 1]; j++) {
      const t = tokens[j];
      if (t >= 0) db += litLen[t];
      else {
        const len = -t;
        const dist = tokens.dist[di++];
        db += litLen[257 + LEN_SYM[len]] + LEN_EXTRA[LEN_SYM[len]] + distLen[DIST_SYM[dist]] + DIST_EXTRA[DIST_SYM[dist]];
      }
    }
    bits += db + dynamicHeaderBits(litLen, distLen);
    blocks.push({ start: bounds[b], end: bounds[b + 1], distStart: distAt[b], litLen, distLen });
  }
  return { bits, blocks };
}

// Per-block Huffman lengths for a token stream split at `bounds` (token
// indices, length K+1) with `distAt` (match counts at each boundary).
function blockHuffmans(tokens, bounds, distAt, K) {
  const litFreqs = [];
  const distFreqs = [];
  for (let b = 0; b < K; b++) { litFreqs.push(new Int32Array(288)); distFreqs.push(new Int32Array(30)); }
  let b = 0, di = 0;
  for (let j = 0; j < tokens.length; j++) {
    while (b < K - 1 && j >= bounds[b + 1]) b++;
    const t = tokens[j];
    if (t >= 0) litFreqs[b][t]++;
    else {
      const len = -t;
      const dist = tokens.dist[di++];
      litFreqs[b][257 + LEN_SYM[len]]++;
      distFreqs[b][DIST_SYM[dist]]++;
    }
  }
  for (let b = 0; b < K; b++) litFreqs[b][256]++;
  const out = [];
  for (let b = 0; b < K; b++) out.push({ litLen: huffLengths(litFreqs[b], 15), distLen: huffLengths(distFreqs[b], 15) });
  return out;
}

// Uniform byte-offset split boundaries for a token stream.
function splitBounds(tokens, dataLen, K) {
  const nTok = tokens.length;
  const bounds = new Int32Array(K + 1);
  const distAt = new Int32Array(K + 1);
  let off = 0, di = 0, bi = 1;
  for (let j = 0; j < nTok; j++) {
    const t = tokens[j];
    off += t >= 0 ? 1 : -t;
    if (t < 0) di++;
    while (bi < K && off >= (dataLen * bi) / K) { bounds[bi] = j + 1; distAt[bi] = di; bi++; }
  }
  bounds[K] = nTok; distAt[K] = di;
  return { bounds, distAt };
}

// DP with per-block Huffman costs. litCosts/lenCosts/distCosts are arrays
// (one Int32Array per block); blockOf[i] is the block of byte position i.
function dpPassBlocks(d, litCosts, lenCosts, distCosts, blockOf, head, prev, bpLen, bpDist, bpCount, maxChain, cache, fullLengths = false, stride = 0) {
  const n = d.length;
  if (!cache) wordViews(d);
  const INF = 0x7fffffff;
  const cost = new Int32Array(n + 1).fill(INF);
  const chLen = new Uint16Array(n + 1);
  const chDist = new Uint16Array(n + 1);
  cost[0] = 0;
  head.fill(-1);
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c === INF) continue;
    const blk = blockOf[i];
    const litCost = litCosts[blk];
    const lenCost = lenCosts[blk];
    const distCost = distCosts[blk];
    const nc = c + litCost[d[i]];
    if (nc < cost[i + 1]) { cost[i + 1] = nc; chLen[i + 1] = 0; }
    if (i + MIN_MATCH <= n) {
      let cnt;
      if (cache) cnt = bpCount[i];
      else { findMatches(d, i, n, head, prev, maxChain, bpLen, bpDist, bpCount, stride); cnt = bpCount[i]; }
      if (cnt > 0) {
        const base = i * BP;
        const topLen = bpLen[base + cnt - 1];
        if (fullLengths) {
          let seg = 0;
          for (let l = 3; l <= topLen; l++) {
            while (seg < cnt - 1 && l > bpLen[base + seg]) seg++;
            const v = c + lenCost[l] + distCost[bpDist[base + seg]];
            const e = i + l;
            if (v < cost[e]) { cost[e] = v; chLen[e] = l; chDist[e] = bpDist[base + seg]; }
          }
        } else {
          const cand = dpCand;
          let nc2 = 0;
          for (let k = 0; k < SPARSE_LEN.length; k++) {
            const l = SPARSE_LEN[k];
            if (l > topLen) break;
            cand[nc2++] = l;
          }
          for (let j = 0; j < cnt; j++) {
            const l = bpLen[base + j];
            if (l <= 8) continue;
            let dup = false;
            for (let k = 0; k < nc2; k++) if (cand[k] === l) { dup = true; break; }
            if (!dup) cand[nc2++] = l;
          }
          for (let a = 1; a < nc2; a++) {
            const v = cand[a];
            let b2 = a - 1;
            while (b2 >= 0 && cand[b2] > v) { cand[b2 + 1] = cand[b2]; b2--; }
            cand[b2 + 1] = v;
          }
          let seg = 0;
          for (let k = 0; k < nc2; k++) {
            const l = cand[k];
            while (seg < cnt - 1 && l > bpLen[base + seg]) seg++;
            const v = c + lenCost[l] + distCost[bpDist[base + seg]];
            const e = i + l;
            if (v < cost[e]) { cost[e] = v; chLen[e] = l; chDist[e] = bpDist[base + seg]; }
          }
        }
      }
    }
  }
  return { cost: cost[n], chLen, chDist };
}

function fixedBitsOf(tokens) {
  let bits = 0;
  tokens.idx = 0;
  for (const t of tokens) {
    if (t >= 0) bits += FIXED_LIT_LEN[t];
    else {
      const len = -t;
      const dist = tokens.dist[tokens.idx++];
      bits += FIXED_LIT_LEN[257 + LEN_SYM[len]] + LEN_EXTRA[LEN_SYM[len]] + 5 + DIST_EXTRA[DIST_SYM[dist]];
    }
  }
  bits += FIXED_LIT_LEN[256];
  return bits;
}

// ---- match finder ----
// Per-length cheapest distance ("sublen" breakpoints): for a position, the list
// of (maxLen, dist) pairs, lengths ascending, dists ascending: lengths
// (prevMax..maxLen] are cheapest at this dist. At most BP breakpoints.
const BP = 8;

function hash3(d, i) {
  const v = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2];
  return (Math.imul(v, 2654435761) >>> 17) & 0x7fff;
}

// Insert position i into the hash chains.
function insertPos(d, i, head, prev) {
  const h = hash3(d, i);
  prev[i] = head[h];
  head[h] = i;
  return prev[i];
}

// Word views of d for 4-byte-at-a-time extension compares (unaligned-safe:
// byte p is read from view[p & 3] at index p >> 2).
let _dv = null;
function wordViews(d) {
  _dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
}
function wAt(p) { return _dv.getUint32(p, true); }

// Walk the chain from `cur` (most recent prior occurrence) collecting
// breakpoints into outLen/outDist (arrays of length >= BP). Returns count.
// curMax0: lengths up to this are already covered (skip them); used by the
// short walk after a cache shift.
function walkChain(d, i, n, prev, cur, maxChain, outLen, outDist, curMax0 = 0) {
  const maxLen = Math.min(MAX_MATCH, n - i);
  if (maxLen < MIN_MATCH || cur < 0 || i - cur > WINDOW) return 0;
  let cnt = 0;
  let curMax = curMax0;
  let cand = cur;
  const limit = i - WINDOW;
  let walked = 0;
  while (cand > limit && cand >= 0 && walked < maxChain) {
    walked++;
    if (d[cand] === d[i] && d[cand + 1] === d[i + 1] &&
        d[cand + curMax] === d[i + curMax] &&
        (curMax + 1 >= maxLen || d[cand + curMax + 1] === d[i + curMax + 1])) {
      let l = 2;
      while (l + 4 <= maxLen && wAt(cand + l) === wAt(i + l)) l += 4;
      while (l < maxLen && d[cand + l] === d[i + l]) l++;
      if (l > curMax && l >= MIN_MATCH) {
        if (cnt < BP) { outLen[cnt] = l; outDist[cnt] = i - cand; cnt++; }
        else { outLen[BP - 1] = l; outDist[BP - 1] = i - cand; }
        curMax = l;
        if (l >= maxLen) break;
      }
    }
    cand = prev[cand];
  }
  return cnt;
}

// dist(l) for a breakpoint list: first segment with maxLen >= l.
function bpDistAt(lenArr, distArr, cnt, l) {
  for (let j = 0; j < cnt; j++) if (lenArr[j] >= l) return distArr[j];
  return 0x7fffffff;
}

// Merge shifted (S) and freshly walked (W) breakpoint lists into out.
// For each length, the dist is the min of the two lists' dists.
const _bnd = new Int32Array(2 * BP + 2);
function mergeBp(sLen, sDist, sCnt, wLen, wDist, wCnt, outLen, outDist) {
  let nb = 0;
  for (let j = 0; j < sCnt; j++) _bnd[nb++] = sLen[j];
  for (let j = 0; j < wCnt; j++) _bnd[nb++] = wLen[j];
  // sort + unique (insertion sort, tiny)
  for (let a = 1; a < nb; a++) {
    const v = _bnd[a];
    let b = a - 1;
    while (b >= 0 && _bnd[b] > v) { _bnd[b + 1] = _bnd[b]; b--; }
    _bnd[b + 1] = v;
  }
  let uniq = 0;
  for (let a = 0; a < nb; a++) {
    if (a === 0 || _bnd[a] !== _bnd[a - 1]) _bnd[uniq++] = _bnd[a];
  }
  // Sweep boundaries; consecutive boundaries with the same min-dist merge
  // into one breakpoint at the LAST boundary with that dist.
  let cnt = 0;
  let pendB = -1, pendD = -1;
  const flush = () => {
    if (pendB < 0) return;
    if (cnt < BP) { outLen[cnt] = pendB; outDist[cnt] = pendD; cnt++; }
    else { outLen[BP - 1] = pendB; outDist[BP - 1] = pendD; }
    pendB = -1;
  };
  for (let a = 0; a < uniq; a++) {
    const b = _bnd[a];
    const ds = bpDistAt(sLen, sDist, sCnt, b);
    const dw = bpDistAt(wLen, wDist, wCnt, b);
    const dd = ds < dw ? ds : dw;
    if (dd >= 0x7fffffff) { flush(); pendB = -1; pendD = -1; continue; }
    if (dd === pendD) { pendB = b; continue; }
    flush();
    pendB = b; pendD = dd;
  }
  flush();
  return cnt;
}

const _sLen = new Int32Array(BP);
const _sDist = new Int32Array(BP);
const _wLen = new Int32Array(BP);
const _wDist = new Int32Array(BP);

// Convert (len, dist) pairs (len asc, dist asc for equal len) into a
// breakpoint list: dist(l) = min dist among pairs with len >= l.
function pairsToBp(pLen, pDist, pCnt, outLen, outDist) {
  // sort by len asc, dist asc (insertion sort, tiny)
  for (let a = 1; a < pCnt; a++) {
    const l = pLen[a], dd = pDist[a];
    let b = a - 1;
    while (b >= 0 && (pLen[b] > l || (pLen[b] === l && pDist[b] > dd))) { pLen[b + 1] = pLen[b]; pDist[b + 1] = pDist[b]; b--; }
    pLen[b + 1] = l; pDist[b + 1] = dd;
  }
  // sweep from longest: keep a pair when its dist beats all longer pairs'
  let cnt = 0;
  let best = 0x7fffffff;
  const tmpL = new Int32Array(BP + 4);
  const tmpD = new Int32Array(BP + 4);
  for (let a = pCnt - 1; a >= 0; a--) {
    if (pDist[a] < best) {
      best = pDist[a];
      tmpL[cnt] = pLen[a]; tmpD[cnt] = pDist[a]; cnt++;
    }
  }
  // tmp is len-desc; reverse into out (len asc)
  let o = 0;
  for (let a = cnt - 1; a >= 0; a--) { outLen[o] = tmpL[a]; outDist[o] = tmpD[a]; o++; }
  return o;
}

const _strideLen = new Int32Array(16);
const _strideDist = new Int32Array(16);
const _wLen2 = new Int32Array(BP);
const _wDist2 = new Int32Array(BP);

// Find matches at i: insert into chains, try row-stride distances first
// (screenshots repeat rows: the same column in an earlier row is the most
// valuable match and sits too deep in a dense hash chain), then the chain
// walk. Merges both breakpoint lists. Writes bp arrays, returns nothing.
// Find matches at i: insert into chains, chain walk first; if its best is
// short, also try row-stride distances (screenshots repeat rows: the same
// column in an earlier row is valuable and sits too deep in a dense hash
// chain). Merges both breakpoint lists. Writes bp arrays.
function findMatches(d, i, n, head, prev, maxChain, bpLen, bpDist, bpCount, stride = 0) {
  const cur = insertPos(d, i, head, prev);
  const base = i * BP;
  const maxLen = Math.min(MAX_MATCH, n - i);
  const wCnt = walkChain(d, i, n, prev, cur, maxChain, bpLen.subarray(base, base + BP), bpDist.subarray(base, base + BP), 0);
  const wBest = wCnt > 0 ? bpLen[base + wCnt - 1] : 0;
  if (stride <= 0 || maxLen < MIN_MATCH || wBest >= maxLen) { bpCount[i] = wCnt; return; }
  // Stride candidates (previous rows), only when the walk found nothing long.
  let pCnt = 0;
  for (let k = 1; k <= 3; k++) {
    const sd = stride * k;
    if (sd > i || sd > WINDOW) break;
    const cand = i - sd;
    if (d[cand] !== d[i]) continue;
    if (d[cand + 1] !== d[i + 1] || d[cand + 2] !== d[i + 2]) continue;
    let l = 3;
    while (l + 4 <= maxLen && wAt(cand + l) === wAt(i + l)) l += 4;
    while (l < maxLen && d[cand + l] === d[i + l]) l++;
    if (l >= MIN_MATCH && l > wBest && pCnt < 16) { _strideLen[pCnt] = l; _strideDist[pCnt] = sd; pCnt++; }
  }
  if (pCnt === 0) { bpCount[i] = wCnt; return; }
  const sCnt = pairsToBp(_strideLen, _strideDist, pCnt, _wLen2, _wDist2);
  const tmpL = new Int32Array(BP);
  const tmpD = new Int32Array(BP);
  for (let j = 0; j < wCnt; j++) { tmpL[j] = bpLen[base + j]; tmpD[j] = bpDist[base + j]; }
  bpCount[i] = mergeBp(_wLen2, _wDist2, sCnt, tmpL, tmpD, wCnt, bpLen.subarray(base, base + BP), bpDist.subarray(base, base + BP));
}

// Length-code maxima (longest length of each length code) + short lengths.
const SPARSE_LEN = [3, 4, 5, 6, 7, 8, 11, 15, 19, 27, 35, 51, 67, 99, 131, 195, 258];
const dpCand = new Int32Array(32);

// One DP pass. costs: litCost[256], lenCost[259], distCost[32769].
// If cache, use bpLen/bpDist/bpCount; else compute + store.
// fullLengths: consider every match length 3..L; else sparse candidates.
function dpPass(d, litCost, lenCost, distCost, head, prev, bpLen, bpDist, bpCount, maxChain, maxChainShort, cache, fullLengths = false, stride = 0) {
  const n = d.length;
  if (!cache) wordViews(d);
  const INF = 0x7fffffff;
  const cost = new Int32Array(n + 1).fill(INF);
  const chLen = new Uint16Array(n + 1);
  const chDist = new Uint16Array(n + 1);
  cost[0] = 0;
  head.fill(-1);
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c === INF) continue;
    // literal
    const nc = c + litCost[d[i]];
    if (nc < cost[i + 1]) { cost[i + 1] = nc; chLen[i + 1] = 0; }
    // match
    if (i + MIN_MATCH <= n) {
      let cnt;
      if (cache) cnt = bpCount[i];
      else { findMatches(d, i, n, head, prev, maxChain, bpLen, bpDist, bpCount, stride); cnt = bpCount[i]; }
      if (cnt > 0) {
        const base = i * BP;
        const topLen = bpLen[base + cnt - 1];
        if (fullLengths) {
          let seg = 0;
          for (let l = 3; l <= topLen; l++) {
            while (seg < cnt - 1 && l > bpLen[base + seg]) seg++;
            const v = c + lenCost[l] + distCost[bpDist[base + seg]];
            const e = i + l;
            if (v < cost[e]) { cost[e] = v; chLen[e] = l; chDist[e] = bpDist[base + seg]; }
          }
        } else {
          // Sparse candidate lengths: short lengths, length-code maxima, and
          // each breakpoint's max length.
          const cand = dpCand;
          let nc = 0;
          for (let k = 0; k < SPARSE_LEN.length; k++) {
            const l = SPARSE_LEN[k];
            if (l > topLen) break;
            cand[nc++] = l;
          }
          for (let j = 0; j < cnt; j++) {
            const l = bpLen[base + j];
            if (l <= 8) continue;
            let dup = false;
            for (let k = 0; k < nc; k++) if (cand[k] === l) { dup = true; break; }
            if (!dup) cand[nc++] = l;
          }
          // insertion sort (nc <= ~24)
          for (let a = 1; a < nc; a++) {
            const v = cand[a];
            let b = a - 1;
            while (b >= 0 && cand[b] > v) { cand[b + 1] = cand[b]; b--; }
            cand[b + 1] = v;
          }
          let seg = 0;
          for (let k = 0; k < nc; k++) {
            const l = cand[k];
            while (seg < cnt - 1 && l > bpLen[base + seg]) seg++;
            const v = c + lenCost[l] + distCost[bpDist[base + seg]];
            const e = i + l;
            if (v < cost[e]) { cost[e] = v; chLen[e] = l; chDist[e] = bpDist[base + seg]; }
          }
        }
      }
    }
  }
  return { cost: cost[n], chLen, chDist };
}

function freqsOf(tokens, litFreq, distFreq) {
  litFreq.fill(0);
  distFreq.fill(0);
  tokens.idx = 0;
  for (const t of tokens) {
    if (t >= 0) litFreq[t]++;
    else {
      const len = -t;
      const dist = tokens.dist[tokens.idx++];
      litFreq[257 + LEN_SYM[len]]++;
      distFreq[DIST_SYM[dist]]++;
    }
  }
  litFreq[256]++;
}

// lenCost/distCost arrays from Huffman lengths
function costTables(litLen, distLen) {
  const lenCost = new Int32Array(259);
  for (let l = 3; l <= 258; l++) {
    const s = LEN_SYM[l];
    lenCost[l] = litLen[257 + s] + LEN_EXTRA[s];
  }
  const distCost = new Int32Array(WINDOW + 1);
  for (let d = 1; d <= WINDOW; d++) {
    const s = DIST_SYM[d];
    distCost[d] = distLen[s] + DIST_EXTRA[s];
  }
  const litCost = new Int32Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = litLen[i];
  return { litCost, lenCost, distCost };
}

// Main: raw DEFLATE stream (no zlib wrapper) of data.
function deflateRaw(data, maxChain = 64, fullLengths = false, maxChainShort = 48, passes = 3, stride = 0, blockPasses = 2) {
  const n = data.length;
  if (n === 0) {
    const w = new BitWriter(8);
    w.writeBits(1, 1); w.writeBits(0, 2); // final stored empty
    w.align();
    return w.finish();
  }
  const head = new Int32Array(HASH_SIZE);
  const prev = new Int32Array(n);
  const bpLen = new Uint16Array(n * BP);
  const bpDist = new Uint16Array(n * BP);
  const bpCount = new Uint8Array(n);
  // pass 1: fixed-Huffman costs
  const t1 = costTables(FIXED_LIT_LEN, FIXED_DIST_LEN);
  const p1 = dpPass(data, t1.litCost, t1.lenCost, t1.distCost, head, prev, bpLen, bpDist, bpCount, maxChain, maxChainShort, false, fullLengths, stride);
  const tok1 = tokensFromParse(data, p1.chLen, p1.chDist);
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  freqsOf(tok1, litFreq, distFreq);
  const litLen = huffLengths(litFreq, 15);
  const distLen = huffLengths(distFreq, 15);
  // passes 2..N: refine with Huffman costs from the previous parse
  // (cached matches, DP only). Keep the best parse by exact data bits.
  const b1 = dataBitsOf(tok1, litLen, distLen);
  let tokens = tok1, ll = litLen, dl = distLen, bb = b1;
  {
    let curTok = tok1, curLitLen = litLen, curDistLen = distLen;
    for (let pass = 2; pass <= passes; pass++) {
      const tc = costTables(curLitLen, curDistLen);
      const pc = dpPass(data, tc.litCost, tc.lenCost, tc.distCost, head, prev, bpLen, bpDist, bpCount, maxChain, maxChainShort, true, fullLengths, stride);
      const tokc = tokensFromParse(data, pc.chLen, pc.chDist);
      const lf = new Int32Array(288);
      const df = new Int32Array(30);
      freqsOf(tokc, lf, df);
      const llc = huffLengths(lf, 15);
      const dlc = huffLengths(df, 15);
      const bc = dataBitsOf(tokc, llc, dlc);
      if (bc < bb) { tokens = tokc; ll = llc; dl = dlc; bb = bc; }
      curTok = tokc; curLitLen = llc; curDistLen = dlc;
    }
  }
  const dynBits = bb + dynamicHeaderBits(ll, dl);
  const fixBits = fixedBitsOf(tokens) + 3;
  // Block splitting + re-parse: try uniform splits, then re-run the DP with
  // per-block Huffman costs (zopfli-style iteration), keeping the best by
  // exact bits. Split boundaries are uniform by byte offset, so the block
  // of a byte position is floor(pos*K/n).
  let split = null;
  let bestBits = Math.min(fixBits, dynBits);
  let bestK = 0;
  for (const K of [2, 4, 8, 16]) {
    const s = splitBits(tokens, n, K);
    if (s !== null && s.bits < bestBits) { bestBits = s.bits; split = s; bestK = K; }
  }
  if (split !== null) {
    const K = bestK;
    const blockOf = new Uint8Array(n);
    for (let i = 0; i < n; i++) blockOf[i] = Math.min(K - 1, (i * K / n) | 0);
    let curTok = tokens;
    for (let bp = 0; bp < blockPasses; bp++) {
      const { bounds, distAt } = splitBounds(curTok, n, K);
      const huffs = blockHuffmans(curTok, bounds, distAt, K);
      const litCosts = [];
      const lenCosts = [];
      const distCosts = [];
      for (let b = 0; b < K; b++) {
        const tc = costTables(huffs[b].litLen, huffs[b].distLen);
        litCosts.push(tc.litCost); lenCosts.push(tc.lenCost); distCosts.push(tc.distCost);
      }
      const pc = dpPassBlocks(data, litCosts, lenCosts, distCosts, blockOf, head, prev, bpLen, bpDist, bpCount, maxChain, true, fullLengths, stride);
      const tokc = tokensFromParse(data, pc.chLen, pc.chDist);
      const sc = splitBits(tokc, n, K);
      if (sc !== null && sc.bits < bestBits) { bestBits = sc.bits; split = sc; tokens = tokc; }
      curTok = tokc;
    }
    // The optimal split count may have shifted after re-parsing; re-try all.
    for (const K of [2, 4, 8, 16]) {
      if (K === bestK) continue;
      const s = splitBits(tokens, n, K);
      if (s !== null && s.bits < bestBits) { bestBits = s.bits; split = s; }
    }
  }
  const cap = n + Math.floor(n / 8) + 4096;
  let best = null;
  if (split !== null) {
    const w = new BitWriter(cap);
    for (let b = 0; b < split.blocks.length; b++) {
      const bl = split.blocks[b];
      emitDynamicBlock(w, bl.litLen, bl.distLen, tokens, bl.start, bl.end, bl.distStart, b === split.blocks.length - 1);
    }
    best = w.finish();
  } else if (fixBits < dynBits) {
    const w = new BitWriter(cap);
    emitFixed(w, tokens);
    best = w.finish();
  } else {
    const w = new BitWriter(cap);
    emitDynamic(w, ll, dl, tokens);
    best = w.finish();
  }
  // stored fallback
  const storedLen = 5 + n;
  if (storedLen < best.length) {
    const w = new BitWriter(storedLen + 8);
    w.writeBits(1, 1); w.writeBits(0, 2);
    w.align();
    w.ensure(storedLen);
    const view = new DataView(w.buf.buffer);
    view.setUint16(w.pos, n, true);
    view.setUint16(w.pos + 2, (~n) & 0xffff, true);
    w.pos += 4;
    w.buf.set(data, w.pos);
    w.pos += n;
    best = w.finish();
  }
  return best;
}

function deflateZlib(data, maxChain = 64, fullLengths = false, maxChainShort = 48, passes = 3, stride = 0, blockPasses = 2) {
  const raw = deflateRaw(data, maxChain, fullLengths, maxChainShort, passes, stride, blockPasses);
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(raw, 2);
  new DataView(out.buffer).setUint32(raw.length + 2, adler32(data));
  return out;
}

// ================= driver =================
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const inPath = join(I, id, 'image.png');
  const outDir = join(O, id);
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, 'image.png');
  try {
    const img = decodePng(new Uint8Array(readFileSync(inPath)));
    const cands = screen(img.rgba, img.width, img.height);
    const best = cands[0];
    // One optimal-parse run, on the level-6 screen winner only: the screen
    // ranking is reliable, and a second run costs more time than it saves.
    for (const c of cands) if (c !== best) c.data = null;
    let bestFile = null;
    {
      const cand = best;
      const stride = img.width * cand.form.bpp + 1;
      // mc=128: ~20% faster than 256 for +0.4% bytes (measured on practice).
      // Time budget tiers by filtered-data size (60 s wall for the set):
      // small: mc=256, 2 block re-parse passes; medium: mc=128, 1 pass;
      // large (>3 MB, RGBA): mc=96, no re-parse (the split re-encode gain
      // is kept; only the re-parse refinement is skipped).
      const len = cand.data.length;
      const mc = len <= 1500000 ? 256 : len <= 3000000 ? 128 : 96;
      const bp = len <= 1500000 ? 2 : len <= 3000000 ? 1 : 0;
      const stream = deflateZlib(cand.data, mc, false, 48, 2, stride, bp);
      const file = pngOfForm(img.width, img.height, cand.form, stream);
      if (bestFile === null || file.length < bestFile.length) bestFile = file;
      const z9 = deflateSync(cand.data, { level: 9, memLevel: 9 });
      const file9 = pngOfForm(img.width, img.height, cand.form, new Uint8Array(z9));
      if (file9.length < bestFile.length) bestFile = file9;
    }
    writeFileSync(outPath, bestFile);
  } catch (err) {
    // Never leave an instance unanswered: fall back to the input copy.
    copyFileSync(inPath, outPath);
  }
}
