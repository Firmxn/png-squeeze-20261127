import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== SIGNATURE[i]) throw new Error('bad PNG signature');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idats: Uint8Array[] = [];

  while (pos < bytes.length) {
    const len = view.getUint32(pos);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;

    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8 || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) {
        throw new Error('unsupported IHDR');
      }
      colourType = data[9];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idats.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }

  let totalIdat = 0;
  for (const c of idats) totalIdat += c.length;
  const compressed = new Uint8Array(totalIdat);
  let at = 0;
  for (const c of idats) {
    compressed.set(c, at);
    at += c.length;
  }
  const raw = new Uint8Array(inflateSync(compressed));
  const channels = colourType === 0 || colourType === 3 ? 1 : colourType === 2 ? 3 : colourType === 4 ? 2 : 4;
  const stride = width * channels;
  const recon = new Uint8Array(height * stride);

  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const prev = y > 0 ? (y - 1) * stride : -1;
    for (let i = 0; i < stride; i++) {
      const x = raw[src + i];
      const a = i >= channels ? recon[dst + i - channels] : 0;
      const b = prev >= 0 ? recon[prev + i] : 0;
      const c = prev >= 0 && i >= channels ? recon[prev + i - channels] : 0;
      let val = x;
      if (f === 1) val = (x + a) & 0xff;
      else if (f === 2) val = (x + b) & 0xff;
      else if (f === 3) val = (x + ((a + b) >>> 1)) & 0xff;
      else if (f === 4) val = (x + paeth(a, b, c)) & 0xff;
      recon[dst + i] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) {
    rgba.set(recon);
  } else if (colourType === 2) {
    const tr = trns && trns.length >= 6 ? trns[1] : -1;
    const tg = trns && trns.length >= 6 ? trns[3] : -1;
    const tb = trns && trns.length >= 6 ? trns[5] : -1;
    for (let i = 0, j = 0; i < recon.length; i += 3, j += 4) {
      const r = recon[i];
      const g = recon[i + 1];
      const b = recon[i + 2];
      rgba[j] = r;
      rgba[j + 1] = g;
      rgba[j + 2] = b;
      rgba[j + 3] = r === tr && g === tg && b === tb ? 0 : 255;
    }
  } else if (colourType === 0) {
    const tg = trns && trns.length >= 2 ? trns[1] : -1;
    for (let i = 0, j = 0; i < recon.length; i++, j += 4) {
      const v = recon[i];
      rgba[j] = v;
      rgba[j + 1] = v;
      rgba[j + 2] = v;
      rgba[j + 3] = v === tg ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, j = 0; i < recon.length; i += 2, j += 4) {
      const v = recon[i];
      rgba[j] = v;
      rgba[j + 1] = v;
      rgba[j + 2] = v;
      rgba[j + 3] = recon[i + 1];
    }
  } else if (colourType === 3 && plte) {
    for (let i = 0, j = 0; i < recon.length; i++, j += 4) {
      const idx = recon[i];
      rgba[j] = plte[idx * 3];
      rgba[j + 1] = plte[idx * 3 + 1];
      rgba[j + 2] = plte[idx * 3 + 2];
      rgba[j + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { width, height, rgba };
}

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function filterAdaptive(pixels: Uint8Array, width: number, height: number, bpp: number): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const cand = new Uint8Array(stride);
  const best = new Uint8Array(stride);

  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    const prevStart = (y - 1) * stride;
    let bestType = 0;
    let bestSad = Infinity;

    for (let f = 0; f < 5; f++) {
      let sad = 0;
      for (let i = 0; i < stride; i++) {
        const x = pixels[rowStart + i];
        let pred = 0;
        if (f === 1) {
          pred = i >= bpp ? pixels[rowStart + i - bpp] : 0;
        } else if (f === 2) {
          pred = y > 0 ? pixels[prevStart + i] : 0;
        } else if (f === 3) {
          const a = i >= bpp ? pixels[rowStart + i - bpp] : 0;
          const b = y > 0 ? pixels[prevStart + i] : 0;
          pred = (a + b) >>> 1;
        } else if (f === 4) {
          const a = i >= bpp ? pixels[rowStart + i - bpp] : 0;
          const b = y > 0 ? pixels[prevStart + i] : 0;
          const c = y > 0 && i >= bpp ? pixels[prevStart + i - bpp] : 0;
          pred = paeth(a, b, c);
        }
        const v = (x - pred) & 0xff;
        cand[i] = v;
        sad += v < 128 ? v : 256 - v;
      }
      if (sad < bestSad) {
        bestSad = sad;
        bestType = f;
        best.set(cand);
        if (sad === 0) break;
      }
    }

    const outAt = y * (stride + 1);
    raw[outAt] = bestType;
    raw.set(best, outAt + 1);
  }
  return raw;
}

function filterNone(pixels: Uint8Array, width: number, height: number, bpp: number): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw.set(pixels.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  return raw;
}

function compressBest(pixels: Uint8Array, width: number, height: number, bpp: number, tryNone: boolean): Uint8Array {
  const rawAdaptive = filterAdaptive(pixels, width, height, bpp);
  let best = deflateSync(rawAdaptive, { level: 9 });
  if (tryNone) {
    const rawNone = filterNone(pixels, width, height, bpp);
    const idatNone = deflateSync(rawNone, { level: 9 });
    if (idatNone.length < best.length) best = idatNone;
  }
  return new Uint8Array(best);
}

function encodeBestPng(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const n = width * height;
  let allGrey = true;
  let allOpaque = true;
  const paletteMap = new Map<number, number>();
  const paletteColors: number[] = [];
  let paletteOverflow = false;

  for (let i = 0; i < n; i++) {
    const p = i * 4;
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];
    const a = rgba[p + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    if (!paletteOverflow) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      if (!paletteMap.has(key)) {
        if (paletteColors.length >= 256) {
          paletteOverflow = true;
        } else {
          paletteMap.set(key, paletteColors.length);
          paletteColors.push(key);
        }
      }
    }
  }

  let bestPng: Uint8Array | null = null;
  const consider = (png: Uint8Array) => {
    if (bestPng === null || png.length < bestPng.length) bestPng = png;
  };

  if (allGrey && allOpaque) {
    const grey = new Uint8Array(n);
    for (let i = 0; i < n; i++) grey[i] = rgba[i * 4];
    consider(pngOf([['IHDR', ihdrOf(width, height, 0)], ['IDAT', compressBest(grey, width, height, 1, false)], ['IEND', new Uint8Array(0)]]));
  } else if (allGrey) {
    const ga = new Uint8Array(n * 2);
    for (let i = 0; i < n; i++) {
      ga[i * 2] = rgba[i * 4];
      ga[i * 2 + 1] = rgba[i * 4 + 3];
    }
    consider(pngOf([['IHDR', ihdrOf(width, height, 4)], ['IDAT', compressBest(ga, width, height, 2, false)], ['IEND', new Uint8Array(0)]]));
  } else if (allOpaque) {
    const rgb = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      rgb[i * 3] = rgba[i * 4];
      rgb[i * 3 + 1] = rgba[i * 4 + 1];
      rgb[i * 3 + 2] = rgba[i * 4 + 2];
    }
    consider(pngOf([['IHDR', ihdrOf(width, height, 2)], ['IDAT', compressBest(rgb, width, height, 3, false)], ['IEND', new Uint8Array(0)]]));
  } else {
    consider(pngOf([['IHDR', ihdrOf(width, height, 6)], ['IDAT', compressBest(rgba, width, height, 4, false)], ['IEND', new Uint8Array(0)]]));
  }

  if (!paletteOverflow && paletteColors.length > 0) {
    const idx = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const p = i * 4;
      const key = ((rgba[p] << 24) | (rgba[p + 1] << 16) | (rgba[p + 2] << 8) | rgba[p + 3]) >>> 0;
      idx[i] = paletteMap.get(key)!;
    }
    const plte = new Uint8Array(paletteColors.length * 3);
    const trnsFull = new Uint8Array(paletteColors.length);
    let lastAlphaIdx = -1;
    for (let k = 0; k < paletteColors.length; k++) {
      const c = paletteColors[k];
      plte[k * 3] = (c >>> 24) & 0xff;
      plte[k * 3 + 1] = (c >>> 16) & 0xff;
      plte[k * 3 + 2] = (c >>> 8) & 0xff;
      const a = c & 0xff;
      trnsFull[k] = a;
      if (a < 255) lastAlphaIdx = k;
    }
    const chunks: [string, Uint8Array][] = [
      ['IHDR', ihdrOf(width, height, 3)],
      ['PLTE', plte],
    ];
    if (lastAlphaIdx >= 0) chunks.push(['tRNS', trnsFull.subarray(0, lastAlphaIdx + 1)]);
    chunks.push(['IDAT', compressBest(idx, width, height, 1, true)]);
    chunks.push(['IEND', new Uint8Array(0)]);
    consider(pngOf(chunks));
  }

  return bestPng!;
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeBestPng(rgba, width, height));
}
