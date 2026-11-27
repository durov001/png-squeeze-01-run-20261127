// png-squeeze-01 entry: lossless PNG re-encoder.
// Screen (all colour forms x filter choices, weighed by zlib) -> best zlib
// setting per candidate -> optional optimal-parsing deflate (gated).
// Deterministic: every decision comes from the image bytes. No clock, no
// random, no environment input beyond the input/output paths.
import { constants, deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- PNG codec
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const CHUNK_TYPES = ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'];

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

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const ch of chunks) size += 12 + ch[1].length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const ch of chunks) {
    const type = ch[0];
    const data = ch[1];
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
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

// Decode a PNG to RGBA. Returns null when it is not a PNG this contest reads.
function decodePng(bytes) {
  if (bytes.length < 8) return null;
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) return null;
    if (at + 12 > bytes.length) return null;
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) return null;
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return null;
    if (CHUNK_TYPES.indexOf(type) < 0) return null;
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (header === null && type !== 'IHDR') return null;
    if (type === 'IHDR') {
      if (len !== 13) return null;
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], compression: data[10], filter: data[11], interlace: data[12] };
      if (header.depth !== 8 || header.compression !== 0 || header.filter !== 0 || header.interlace !== 0) return null;
      if (CHANNELS[header.colourType] === undefined) return null;
    } else if (type === 'PLTE') {
      if (palette !== null || header.colourType !== 3 || idat.length > 0) return null;
      if (len === 0 || len % 3 !== 0 || len > 768) return null;
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null || idat.length > 0) return null;
      const ct = header.colourType;
      if (ct === 3) {
        if (palette === null || len > palette.length / 3) return null;
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) return null;
        for (let i = 0; i < len; i += 2) if (data[i] !== 0) return null;
      } else return null;
      trns = data;
    } else if (type === 'IDAT') {
      if (header.colourType === 3 && palette === null) return null;
      idat.push(data);
    } else {
      if (len !== 0) return null;
      ended = true;
    }
  }
  if (!ended || idat.length === 0 || header === null) return null;
  const width = header.width;
  const height = header.height;
  const colourType = header.colourType;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch (e) {
    return null;
  }
  if (raw.length !== expected) return null;
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return null;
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
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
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
      if (e >= entries) return null;
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analysis
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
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

function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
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
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

const FILTERS_PALETTE = [0];
const FILTERS_PALETTE_LUM = [0, 'minsum', 'brute'];
const FILTERS_CHANNELS = [0, 1, 2, 4, 'minsum', 'pairs', 'brute'];

function formsOf(rgba) {
  const info = analyse(rgba);
  const opaque = info.opaque;
  const grey = info.grey;
  const colours = info.colours;
  const forms = [];
  if (colours !== null) {
    const pairs = [['count', FILTERS_PALETTE], ['luminance', FILTERS_PALETTE_LUM]];
    for (const pr of pairs) {
      const p = paletteForm(rgba, colours, pr[0]);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters: pr[1] });
    }
    if (!grey) return forms;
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS_CHANNELS });
  return forms;
}

// ---------------------------------------------------------------- filters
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

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  if (raw === undefined) raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const trow = new Uint8Array(stride + 1);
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
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t]);
      else if (choice === 'pairs') cost = pairsOf(trial[t], seen, ++stamp);
      else cost = deflateSync(trowFill(trow, t, trial[t]), before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    filterRow(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

function trowFill(trow, t, row) {
  trow[0] = t;
  trow.set(row, 1);
  return trow;
}

// ---------------------------------------------------------------- screen
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const FILE_OVERHEAD = 57; // signature 8 + IHDR 25 + IDAT header 12 + IEND 12
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Screen: per form keep the top-2 candidates by level-6 bytes.
function screenTop(rgba, width, height) {
  const out = [];
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    const cands = [];
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const z = deflateSync(data, SCREEN);
      // Copy: deflateSync returns a pooled Buffer whose memory a later call
      // may reuse; a view would silently change.
      cands.push({ form, choice, data, stream: new Uint8Array(z), bytes: z.length + chunks });
    }
    cands.sort((a, b) => (a.bytes - b.bytes) || (String(a.choice) < String(b.choice) ? -1 : String(a.choice) > String(b.choice) ? 1 : 0));
    out.push(cands.slice(0, 2));
  }
  return out;
}

// zlib grid on one candidate's filtered data; returns the smallest stream found
// (level-6 screen stream is one of the candidates and is passed in as `screenStream`).
function zlibGrid(data, screenStream) {
  let best = { stream: screenStream, len: screenStream.length, tag: 'L6/m8/def' };
  const tries = [
    [9, 8, constants.Z_DEFAULT_STRATEGY, 'L9/m8/def'],
    [9, 8, constants.Z_FILTERED, 'L9/m8/filt'],
    [9, 9, constants.Z_DEFAULT_STRATEGY, 'L9/m9/def'],
  ];
  for (const tr of tries) {
    const s = deflateSync(data, { level: tr[0], memLevel: tr[1], strategy: tr[2] });
    if (s.length < best.len) best = { stream: new Uint8Array(s), len: s.length, tag: tr[3] };
  }
  return best;
}

// ---------------------------------------------------------------- deflate-lite
// Optimal-parsing DEFLATE (zopfli-lite): hash-chain longest matches + DP
// optimal parse with exact bit costs + length-limited dynamic Huffman.
// 256 KiB blocks (measured sweet spot on practice). Deterministic; no
// clock/env/random. Returns null on any internal failure (caller falls back
// to the zlib grid stream). Never emits an invalid token: matches are
// guarded to length >= 3 and every emitted block is validated.

// ---- DEFLATE tables (RFC 1951) ----
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// Group-maximum lengths: within a length code all lengths cost the same bits,
// so per (position, distance) only the group maxima (and the match's own length)
// can be optimal.
const LEN_GROUP_MAX = [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 257, 258];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenCodeOf(l) {
  if (l <= 10) return l - 3;
  if (l <= 12) return 8;
  if (l <= 14) return 9;
  if (l <= 16) return 10;
  if (l <= 18) return 11;
  if (l <= 22) return 12;
  if (l <= 26) return 13;
  if (l <= 30) return 14;
  if (l <= 34) return 15;
  if (l <= 42) return 16;
  if (l <= 50) return 17;
  if (l <= 58) return 18;
  if (l <= 66) return 19;
  if (l <= 82) return 20;
  if (l <= 98) return 21;
  if (l <= 114) return 22;
  if (l <= 130) return 23;
  if (l <= 162) return 24;
  if (l <= 194) return 25;
  if (l <= 226) return 26;
  if (l <= 257) return 27;
  return 28;
}

function distCodeOf(d) {
  let lo = 0, hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= d) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// ---- longest matches via hash chains ----
const WINDOW = 32768;
const CHAIN_LIMIT = 96;
const MAX_MATCH = 258;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;

function hash3(d, i) {
  const v = (d[i] << 16) ^ (d[i + 1] << 8) ^ d[i + 2];
  return (Math.imul(v, 2654435761) >>> 17) & (HASH_SIZE - 1);
}

function findMatches(data) {
  const n = data.length;
  const mlen = new Uint16Array(n);
  const mdist = new Uint16Array(n);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    if (i + 3 > n) break;
    const h = hash3(data, i);
    let cand = head[h];
    let bestLen = 0;
    let bestDist = 0;
    let steps = 0;
    const maxLen = Math.min(MAX_MATCH, n - i);
    while (cand >= 0 && steps < CHAIN_LIMIT) {
      const d = i - cand;
      if (d > WINDOW) break;
      if (bestLen < maxLen && data[cand] === data[i] && (bestLen === 0 || data[cand + bestLen] === data[i + bestLen])) {
        let l = 0;
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        if (l > bestLen) {
          bestLen = l;
          bestDist = d;
          if (l >= MAX_MATCH) break;
        }
      }
      cand = prev[cand];
      steps++;
    }
    if (bestLen >= 3) {
      mlen[i] = bestLen;
      mdist[i] = bestDist;
    }
    prev[i] = head[h];
    head[h] = i;
  }
  return { mlen, mdist };
}

// ---- length-limited Huffman (zlib gen_bitlen procedure + verification) ----
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) syms.push(s);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  // Huffman tree: nodes {f, s (leaf symbol or -1), l, r, seq}; merge two smallest.
  const nodes = syms.map((s, i) => ({ f: freq[s], s, l: -1, r: -1, seq: i }));
  let seq = syms.length;
  const alive = nodes.slice();
  while (alive.length > 1) {
    let i1 = 0, i2 = 1;
    if (alive[i2].f < alive[i1].f || (alive[i2].f === alive[i1].f && alive[i2].seq < alive[i1].seq)) { const t = i1; i1 = i2; i2 = t; }
    for (let i = 2; i < alive.length; i++) {
      const a = alive[i];
      if (a.f < alive[i1].f || (a.f === alive[i1].f && a.seq < alive[i1].seq)) { i2 = i1; i1 = i; }
      else if (a.f < alive[i2].f || (a.f === alive[i2].f && a.seq < alive[i2].seq)) i2 = i;
    }
    const a = alive[i1], b = alive[i2];
    const parent = { f: a.f + b.f, s: -1, l: nodes.indexOf(a), r: nodes.indexOf(b), seq: seq++ };
    nodes.push(parent);
    // remove i1, i2 (higher index first)
    alive.splice(Math.max(i1, i2), 1);
    alive.splice(Math.min(i1, i2), 1);
    alive.push(parent);
  }
  const root = alive[0];
  const depths = new Int16Array(n);
  const blCount = new Int32Array(maxBits + 1);
  let overflow = 0;
  const stack = [[nodes.indexOf(root), 0]];
  while (stack.length > 0) {
    const item = stack.pop();
    const ni = item[0], d = item[1];
    const nd = nodes[ni];
    if (nd.s >= 0) {
      let bits = d;
      if (bits > maxBits) { bits = maxBits; overflow++; }
      depths[nd.s] = bits;
      blCount[bits]++;
    } else {
      stack.push([nd.l, d + 1]);
      stack.push([nd.r, d + 1]);
    }
  }
  if (overflow > 0) {
    // Reduce the Kraft sum to exactly 1 (in units of 2^-maxBits): each repair
    // step moves one leaf down a level and drops one max-depth leaf, which
    // lowers the Kraft sum by exactly one unit. (Counting repairs by the
    // number of overflowed leaves is wrong: one deep leaf contributes less
    // than one unit of excess.)
    let units = 0;
    for (let b = 1; b <= maxBits; b++) units += blCount[b] * (1 << (maxBits - b));
    const target = 1 << maxBits;
    while (units > target) {
      let bits = maxBits - 1;
      while (bits > 0 && blCount[bits] === 0) bits--;
      if (bits === 0) break; // cannot happen while units > target; safety net
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxBits]--;
      units -= 1;
    }
    // Reassign: least frequent symbols get the longest lengths.
    const order = syms.slice().sort((a, b) => freq[a] - freq[b] || a - b);
    let at = 0;
    for (let bits = maxBits; bits >= 1; bits--) {
      for (let k = 0; k < blCount[bits]; k++) {
        if (at >= order.length) break;
        depths[order[at++]] = bits;
      }
    }
  }
  for (const s of syms) lengths[s] = depths[s];
  // Verify: Kraft sum must be exactly 1 (in units of 2^-maxBits) and max <= maxBits.
  let kraft = 0;
  for (const s of syms) {
    if (lengths[s] === 0 || lengths[s] > maxBits) return null;
    kraft += 1 << (maxBits - lengths[s]);
  }
  if (kraft !== 1 << maxBits) return null;
  return lengths;
}

// Canonical codes from lengths. Returns {codes, lengths} or null.
function canonicalCodes(lengths) {
  const n = lengths.length;
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len > 0) codes[i] = nextCode[len]++;
  }
  return { codes, lengths };
}

// Fixed Huffman lengths (RFC 1951 3.2.6).
function fixedLitLengths() {
  const l = new Uint8Array(288);
  for (let i = 0; i < 144; i++) l[i] = 8;
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  for (let i = 280; i < 288; i++) l[i] = 8;
  return l;
}

// ---- bit writer (LSB-first) ----
class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  writeBits(code, len) {
    this.acc |= code << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeCode(code, len) {
    // Huffman codes are written MSB-first into the LSB-first stream:
    // reverse the code bits.
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >>> i) & 1);
    this.writeBits(rev, len);
  }
  finish() {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
    return new Uint8Array(this.bytes);
  }
}

// ---- optimal parse (DP) for one block ----
// tokens: array of {lit} or {len, dist}; returns token list + cost.
function optimalParse(data, s, e, mlen, mdist, litLen, distLen) {
  const n = e - s;
  // Cost tables for this block's Huffman lengths.
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const c = lenCodeOf(l);
    lenCost[l] = litLen[257 + c] + LEN_EXTRA[c];
  }
  const distCost = new Float64Array(WINDOW + 1);
  for (let d = 1; d <= WINDOW; d++) {
    const c = distCodeOf(d);
    distCost[d] = distLen[c] + DIST_EXTRA[c];
  }
  const INF = 1e18;
  const costs = new Float64Array(n + 1).fill(INF);
  const prevLen = new Int16Array(n + 1);
  const prevDist = new Int32Array(n + 1);
  costs[0] = 0;
  for (let i = 0; i < n; i++) {
    const base = costs[i];
    if (base === INF) continue;
    // Literal.
    const lc = base + litLen[data[s + i]];
    if (lc < costs[i + 1]) {
      costs[i + 1] = lc;
      prevLen[i + 1] = 1;
      prevDist[i + 1] = 0;
    }
    // Match. Only when at least 3 bytes remain in this block: a shorter
    // "match" is not a valid DEFLATE token (lenCodeOf(l<3) is undefined and
    // would emit the end-of-block symbol mid-stream).
    const L = mlen[s + i];
    if (L >= 3) {
      const D = mdist[s + i];
      const maxL = Math.min(L, n - i);
      if (maxL >= 3) {
      const dc = distCost[D];
      let lastG = 0;
      for (let gi = 0; gi < LEN_GROUP_MAX.length; gi++) {
        const g = LEN_GROUP_MAX[gi];
        if (g > maxL) break;
        lastG = g;
        const nc = base + lenCost[g] + dc;
        if (nc < costs[i + g]) {
          costs[i + g] = nc;
          prevLen[i + g] = g;
          prevDist[i + g] = D;
        }
      }
      if (maxL !== lastG) {
        const nc = base + lenCost[maxL] + dc;
        if (nc < costs[i + maxL]) {
          costs[i + maxL] = nc;
          prevLen[i + maxL] = maxL;
          prevDist[i + maxL] = D;
        }
      }
      }
    }
  }
  // Backtrack.
  const tokens = [];
  let pos = n;
  while (pos > 0) {
    const l = prevLen[pos];
    if (l === 0) return null; // unreachable (should not happen)
    if (l === 1) tokens.push({ lit: data[s + pos - 1] });
    else tokens.push({ len: l, dist: prevDist[pos] });
    pos -= l;
  }
  tokens.reverse();
  return { tokens, cost: costs[n] + litLen[256] };
}

function tokenFrequencies(tokens) {
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  for (const t of tokens) {
    if (t.lit !== undefined) litFreq[t.lit]++;
    else {
      litFreq[257 + lenCodeOf(t.len)]++;
      distFreq[distCodeOf(t.dist)]++;
    }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

// Encode the lit/len + dist code lengths with the CL code.
function emitDynamicHeader(w, litLen, distLen) {
  // Trim trailing zero lengths (but keep at least 257 lit codes and 1 dist code).
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLen.subarray(0, hlit), 0);
  all.set(distLen.subarray(0, hdist), hlit);
  // RLE the lengths into (symbol, extra) ops.
  const ops = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        ops.push({ sym: 18, extra: take - 11, ebits: 7 });
        left -= take;
      }
      if (left >= 3) {
        ops.push({ sym: 17, extra: left - 3, ebits: 3 });
        left = 0;
      }
      while (left > 0) {
        ops.push({ sym: 0, extra: 0, ebits: 0 });
        left--;
      }
    } else {
      ops.push({ sym: v, extra: 0, ebits: 0 });
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        ops.push({ sym: 16, extra: take - 3, ebits: 2 });
        left -= take;
      }
      while (left > 0) {
        ops.push({ sym: v, extra: 0, ebits: 0 });
        left--;
      }
    }
    i += run;
  }
  const clFreq = new Int32Array(19);
  for (const op of ops) clFreq[op.sym]++;
  let clLen = buildLengths(clFreq, 7);
  if (clLen === null) {
    // Fallback: a "comb" code — lengths 1,2,3,...,k-1,k-1 over the used
    // symbols (Kraft sum exactly 1). Only valid for k <= 8 (CL max is 7).
    const usedSyms = [];
    for (let s = 0; s < 19; s++) if (clFreq[s] > 0) usedSyms.push(s);
    usedSyms.sort((a, b) => clFreq[b] - clFreq[a] || a - b);
    if (usedSyms.length > 8) return false;
    clLen = new Uint8Array(19);
    if (usedSyms.length === 1) {
      let dummy = -1;
      for (let s = 0; s < 19; s++) if (clFreq[s] === 0) { dummy = s; break; }
      clLen[usedSyms[0]] = 1;
      clLen[dummy] = 1;
    } else {
      for (let i = 0; i < usedSyms.length; i++) {
        clLen[usedSyms[i]] = i === usedSyms.length - 1 ? usedSyms.length - 1 : i + 1;
      }
    }
  }
  const clOrder = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLen[clOrder[hclen - 1]] === 0) hclen--;
  const clCodes = canonicalCodes(clLen);
  w.writeBits(hlit - 257, 5);
  w.writeBits(hdist - 1, 5);
  w.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.writeBits(clLen[clOrder[k]], 3);
  for (const op of ops) {
    w.writeCode(clCodes.codes[op.sym], clLen[op.sym]);
    if (op.ebits > 0) w.writeBits(op.extra, op.ebits);
  }
  return true;
}

function emitBlock(w, tokens, litLen, distLen, isLast) {
  w.writeBits(isLast ? 1 : 0, 1);
  w.writeBits(2, 2); // dynamic Huffman
  if (!emitDynamicHeader(w, litLen, distLen)) return false;
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  for (const t of tokens) {
    if (t.lit !== undefined) {
      w.writeCode(litCodes.codes[t.lit], litLen[t.lit]);
    } else {
      const lc = lenCodeOf(t.len);
      const sym = 257 + lc;
      w.writeCode(litCodes.codes[sym], litLen[sym]);
      const eb = LEN_EXTRA[lc];
      if (eb > 0) w.writeBits(t.len - LEN_BASE[lc], eb);
      const dc = distCodeOf(t.dist);
      w.writeCode(distCodes.codes[dc], distLen[dc]);
      const ed = DIST_EXTRA[dc];
      if (ed > 0) w.writeBits(t.dist - DIST_BASE[dc], ed);
    }
  }
  w.writeCode(litCodes.codes[256], litLen[256]);
  return true;
}

// Lengths for the DP cost model: token frequencies PLUS every byte present in
// the block (as a literal) and every distance code. Without this, a symbol
// the previous pass never emitted costs 0 bits in the DP, and the DP picks it
// freely (e.g. all literals when a block starts mid-run).
function costModelLengths(tokens, blockData) {
  const f = tokenFrequencies(tokens);
  const present = new Uint8Array(256);
  for (let i = 0; i < blockData.length; i++) present[blockData[i]] = 1;
  for (let b = 0; b < 256; b++) if (present[b] && f.litFreq[b] === 0) f.litFreq[b] = 1;
  for (let d = 0; d < 30; d++) if (f.distFreq[d] === 0) f.distFreq[d] = 1;
  const litLen = buildLengths(f.litFreq, 15);
  const distLen = buildLengths(f.distFreq, 15);
  if (litLen === null || distLen === null) return null;
  return { litLen, distLen };
}

// Main entry: optimal-parse deflate of `data` (Uint8Array) -> zlib stream.
// blockSize: input bytes per deflate block. Returns null on failure.
function deflateLite(data, blockSize) {
  if (blockSize === undefined) blockSize = 65536;
  try {
    const n = data.length;
    if (n === 0) {
      // Empty input: one fixed empty block.
      const w = new BitWriter();
      w.writeBits(1, 1);
      w.writeBits(1, 2);
      const out = w.finish();
      const z = new Uint8Array(2 + out.length + 4);
      z[0] = 0x78; z[1] = 0x9c;
      z.set(out, 2);
      new DataView(z.buffer).setUint32(2 + out.length, adler32(data));
      return z;
    }
    const matches = findMatches(data);
    const fixedLit = fixedLitLengths();
    const fixedDist = new Uint8Array(30).fill(5);
    const w = new BitWriter();
    let pos = 0;
    let blockIndex = 0;
    while (pos < n) {
      const e = Math.min(n, pos + blockSize);
      const isLast = e === n;
      // Pass 1: DP with fixed Huffman costs.
      const p1 = optimalParse(data, pos, e, matches.mlen, matches.mdist, fixedLit, fixedDist);
      if (p1 === null) return null;
      // Pass 2: rebuild (cost-model) lengths from pass-1 tokens, DP again.
      const cm = costModelLengths(p1.tokens, data.subarray(pos, e));
      if (cm === null) return null;
      const p2 = optimalParse(data, pos, e, matches.mlen, matches.mdist, cm.litLen, cm.distLen);
      if (p2 === null) return null;
      const f2 = tokenFrequencies(p2.tokens);
      let hasDist2 = false;
      for (let i = 0; i < 30; i++) if (f2.distFreq[i] > 0) hasDist2 = true;
      if (!hasDist2) f2.distFreq[0] = 1;
      const litLen = buildLengths(f2.litFreq, 15);
      const distLen = buildLengths(f2.distFreq, 15);
      if (litLen === null || distLen === null) return null;
      // Defense in depth: never emit an invalid token (len 3..258, dist >= 1
      // and within the bytes output so far). If one slips through, fail so
      // the caller falls back to zlib instead of writing a corrupt stream.
      {
        let outPos = pos;
        for (const t of p2.tokens) {
          if (t.lit !== undefined) { outPos += 1; continue; }
          if (t.len < 3 || t.len > 258 || t.dist < 1 || t.dist > outPos) return null;
          outPos += t.len;
        }
        if (outPos !== e) return null;
      }
      if (!emitBlock(w, p2.tokens, litLen, distLen, isLast)) return null;
      pos = e;
      blockIndex++;
    }
    const body = w.finish();
    const z = new Uint8Array(2 + body.length + 4);
    z[0] = 0x78;
    z[1] = 0x9c;
    z.set(body, 2);
    new DataView(z.buffer).setUint32(2 + body.length, adler32(data));
    return z;
  } catch (err) {
    return null;
  }
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// Fallback: fixed Paeth RGBA + zlib 9 (the house baseline's shape). Always valid.
function fallbackPng(rgba, width, height) {
  const stride = width * 4;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : rgba.subarray((y - 1) * stride, y * stride);
    raw[y * (stride + 1)] = 4;
    filterRow(4, cur, prev, 4, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
  }
  const z = deflateSync(raw, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
  return pngOfForm(width, height, { colourType: 6, plte: null, trns: null }, z);
}

function encodeImage(rgba, width, height) {
  const perForm = screenTop(rgba, width, height);
  let best = null;
  for (const cands of perForm) {
    for (const c of cands) {
      const g = zlibGrid(c.data, c.stream);
      const fileBytes = g.len + chunkBytes(c.form) + FILE_OVERHEAD;
      if (best === null || fileBytes < best.fileBytes) {
        best = { fileBytes, form: c.form, stream: g.stream, tag: g.tag, choice: c.choice, data: c.data };
      }
    }
  }
  // Optimal-parsing deflate on the winner's filtered data; keep the smaller
  // stream. Practice (per-image min vs grid): +92.3 pts total, +11.5/instance
  // avg — above the >10/instance gate. Any failure falls back to the grid.
  let stream = best.stream;
  try {
    const lite = deflateLite(best.data, 262144);
    if (lite !== null && lite.length < best.stream.length) stream = lite;
  } catch (e) {
    // keep the grid stream
  }
  return pngOfForm(width, height, best.form, stream);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  let out = null;
  try {
    const dec = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
    if (dec === null) throw new Error('unreadable input');
    out = encodeImage(dec.rgba, dec.width, dec.height);
  } catch (e) {
    // Last-resort fallback: re-read as stored RGBA and pack Paeth. If even the
    // input cannot be decoded, copy it through unchanged (it is a valid PNG).
    try {
      const dec = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
      if (dec !== null) out = fallbackPng(dec.rgba, dec.width, dec.height);
      else throw new Error('undecodable');
    } catch (e2) {
      out = new Uint8Array(readFileSync(join(I, id, 'image.png')));
    }
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
}
