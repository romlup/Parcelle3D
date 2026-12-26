/**
 * Encodeur PNG pur TS (8/16 bits gris + RGB via pako), harmonisation ortho YCbCr,
 * normal map résiduelle 50 cm, masques Twinmotion, détection d'arbres MNH et
 * textures procédurales alpines (port de textures.py).
 */

import { deflate } from 'pako';
import { type BBox, type MultiPoly2, SeededRng } from './geo2d';
import { computeSmoothNormals, makeMeshData, type MeshData } from './glbWriter';

export const FACADE_TILE_W_M = 12.0;
export const FACADE_TILE_H_M = 11.2;

// Table CRC32 précalculée pour l'encodeur PNG
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array, off: number, len: number): number {
  let c = 0xffffffff;
  for (let i = 0; i < len; i++) c = CRC_TABLE[(c ^ buf[off + i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.byteLength, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.byteLength, crc32(out, 4, 4 + data.byteLength), false);
  return out;
}

/** Encode un PNG valide (colorType: 0 = gris, 2 = RGB ; bitDepth: 8 ou 16). */
export function encodePng(
  width: number,
  height: number,
  colorType: 0 | 2,
  bitDepth: 8 | 16,
  rawPixels: Uint8Array
): Uint8Array {
  const bpp = colorType === 2 ? 3 * (bitDepth / 8) : bitDepth / 8;
  const rowBytes = width * bpp;
  const scanlines = new Uint8Array(height * (1 + rowBytes));
  for (let r = 0; r < height; r++) {
    const dst = r * (1 + rowBytes);
    scanlines[dst] = 0; // filtre None
    scanlines.set(rawPixels.subarray(r * rowBytes, (r + 1) * rowBytes), dst + 1);
  }
  const ihdr = new Uint8Array(13);
  const idv = new DataView(ihdr.buffer);
  idv.setUint32(0, width, false);
  idv.setUint32(4, height, false);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;

  const compressed = deflate(scanlines, { level: 4 });
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = pngChunk('IHDR', ihdr);
  const c2 = pngChunk('IDAT', compressed);
  const c3 = pngChunk('IEND', new Uint8Array(0));
  const out = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  let p = 0;
  for (const part of [sig, c1, c2, c3]) { out.set(part, p); p += part.length; }
  return out;
}

export async function canvasToJpegBytes(canvas: OffscreenCanvas, quality = 0.88): Promise<Uint8Array> {
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
  return new Uint8Array(await blob.arrayBuffer());
}

function rgbToYcc(r: number, g: number, b: number): [number, number, number] {
  const y = 0.299 * r + 0.587 * g + 0.114 * b;
  const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
  const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
  return [y, cb, cr];
}

function clamp255(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

/** Aligne en douceur la colorimétrie de l'ortho externe sur le cœur HD (en place). */
export function harmonizeOuterOrtho(
  innerCanvas: OffscreenCanvas,
  outerCanvas: OffscreenCanvas,
  innerBbox: BBox,
  outerBbox: BBox,
  strength = 0.85
): void {
  const [ie0, in0, ie1, in1] = innerBbox;
  const [oe0, on0, oe1, on1] = outerBbox;
  const owM = oe1 - oe0, ohM = on1 - on0;
  if (owM <= 1 || ohM <= 1) return;

  const ow = outerCanvas.width, oh = outerCanvas.height;
  const x0 = Math.max(0, Math.round(((ie0 - oe0) / owM) * ow));
  const x1 = Math.min(ow, Math.round(((ie1 - oe0) / owM) * ow));
  const y0 = Math.max(0, Math.round(((on1 - in1) / ohM) * oh));
  const y1 = Math.min(oh, Math.round(((on1 - in0) / ohM) * oh));
  if (x1 - x0 < 8 || y1 - y0 < 8) return;

  const S = 192;
  const cRef = new OffscreenCanvas(S, S);
  cRef.getContext('2d')!.drawImage(innerCanvas, 0, 0, S, S);
  const dRef = cRef.getContext('2d')!.getImageData(0, 0, S, S).data;

  const cSrc = new OffscreenCanvas(S, S);
  cSrc.getContext('2d')!.drawImage(outerCanvas, x0, y0, x1 - x0, y1 - y0, 0, 0, S, S);
  const dSrc = cSrc.getContext('2d')!.getImageData(0, 0, S, S).data;

  const rSum = [0, 0, 0], sSum = [0, 0, 0], rSq = [0, 0, 0], sSq = [0, 0, 0];
  let cnt = 0;
  const collect = (strict: boolean) => {
    rSum.fill(0); sSum.fill(0); rSq.fill(0); sSq.fill(0); cnt = 0;
    for (let i = 0; i < S * S * 4; i += 4) {
      const ry = rgbToYcc(dRef[i], dRef[i + 1], dRef[i + 2]);
      const sy = rgbToYcc(dSrc[i], dSrc[i + 1], dSrc[i + 2]);
      if (strict && (ry[0] <= 18 || ry[0] >= 240 || sy[0] <= 18 || sy[0] >= 240)) continue;
      for (let c = 0; c < 3; c++) {
        rSum[c] += ry[c]; rSq[c] += ry[c] * ry[c];
        sSum[c] += sy[c]; sSq[c] += sy[c] * sy[c];
      }
      cnt++;
    }
  };
  collect(true);
  if (cnt < S * S * 0.15) collect(false);
  if (cnt === 0) return;

  const maxShifts = [36, 22, 22];
  const gainBounds: [number, number][] = [[0.72, 1.38], [0.78, 1.28], [0.78, 1.28]];
  const sMean = [0, 0, 0], gain = [1, 1, 1], targetMean = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const rm = rSum[c] / cnt;
    const sm = sSum[c] / cnt;
    const rStd = Math.max(4, Math.sqrt(Math.max(0, rSq[c] / cnt - rm * rm)));
    const sStd = Math.max(4, Math.sqrt(Math.max(0, sSq[c] / cnt - sm * sm)));
    sMean[c] = sm;
    gain[c] = Math.max(gainBounds[c][0], Math.min(gainBounds[c][1], rStd / sStd));
    const shift = Math.max(-maxShifts[c], Math.min(maxShifts[c], rm - sm));
    targetMean[c] = sm + shift;
  }

  const octx = outerCanvas.getContext('2d')!;
  const img = octx.getImageData(0, 0, ow, oh);
  const px = img.data;
  const maxD = Math.max(1, 0.5 * Math.max(ow - (x1 - x0), oh - (y1 - y0)));

  for (let y = 0; y < oh; y++) {
    const dy = y < y0 ? y0 - y : y > y1 ? y - y1 : 0;
    for (let x = 0; x < ow; x++) {
      const dx = x < x0 ? x0 - x : x > x1 ? x - x1 : 0;
      const t = Math.min(1, Math.hypot(dx, dy) / maxD);
      const w = strength * (1 - 0.62 * t);
      const k = (y * ow + x) * 4;
      const r = px[k], g = px[k + 1], b = px[k + 2];
      const [yy, cb, cr] = rgbToYcc(r, g, b);
      const by = yy * (1 - w) + ((yy - sMean[0]) * gain[0] + targetMean[0]) * w;
      const bcb = cb * (1 - w) + ((cb - sMean[1]) * gain[1] + targetMean[1]) * w - 128;
      const bcr = cr * (1 - w) + ((cr - sMean[2]) * gain[2] + targetMean[2]) * w - 128;
      px[k] = clamp255(by + 1.402 * bcr);
      px[k + 1] = clamp255(by - 0.344136 * bcb - 0.714136 * bcr);
      px[k + 2] = clamp255(by + 1.772 * bcb);
    }
  }
  octx.putImageData(img, 0, 0);
}

function surfaceNormals(elev: Float32Array, w: number, h: number, step: number, exag: number): Float32Array {
  const out = new Float32Array(w * h * 3);
  for (let r = 0; r < h; r++) {
    const r0 = r > 0 ? r - 1 : 0;
    const r1 = r + 1 < h ? r + 1 : h - 1;
    const dr = (r1 - r0) * step;
    for (let c = 0; c < w; c++) {
      const c0 = c > 0 ? c - 1 : 0;
      const c1 = c + 1 < w ? c + 1 : w - 1;
      const dc = (c1 - c0) * step;
      const dzdx = ((elev[r * w + c1] - elev[r * w + c0]) * exag) / dc;
      const dzdz = ((elev[r1 * w + c] - elev[r0 * w + c]) * exag) / dr;
      const nx = -dzdx, ny = 1, nz = -dzdz;
      const inv = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz + 1e-12);
      const k = (r * w + c) * 3;
      out[k] = nx * inv; out[k + 1] = ny * inv; out[k + 2] = nz * inv;
    }
  }
  return out;
}

function sampleVec3Bilinear(arr: Float32Array, w: number, h: number, fx: number, fy: number): [number, number, number] {
  const cx = Math.max(0, Math.min(w - 1.000001, fx));
  const cy = Math.max(0, Math.min(h - 1.000001, fy));
  const x0 = Math.floor(cx), y0 = Math.floor(cy);
  const x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, h - 1);
  const dx = cx - x0, dy = cy - y0;
  const res: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const v00 = arr[(y0 * w + x0) * 3 + c];
    const v01 = arr[(y0 * w + x1) * 3 + c];
    const v10 = arr[(y1 * w + x0) * 3 + c];
    const v11 = arr[(y1 * w + x1) * 3 + c];
    res[c] = (v00 * (1 - dx) + v01 * dx) * (1 - dy) + (v10 * (1 - dx) + v11 * dx) * dy;
  }
  return res;
}

export function buildResidualNormalMapPng(
  mntHi: Float32Array,
  wHi: number,
  hHi: number,
  mntLo: Float32Array,
  wLo: number,
  hLo: number,
  stepHi: number,
  exag: number,
  maxPx = 1024
): Uint8Array {
  const nHi = surfaceNormals(mntHi, wHi, hHi, stepHi, exag);
  const stepLo = (stepHi * wHi) / Math.max(1, wLo - 1);
  const nLo = surfaceNormals(mntLo, wLo, hLo, stepLo, exag);

  const outW = Math.min(wHi, maxPx);
  const outH = Math.min(hHi, maxPx);
  const rgb = new Uint8Array(outW * outH * 3);
  const pad = Math.max(4, Math.min(18, Math.round(Math.min(outW, outH) * 0.025)));

  for (let r = 0; r < outH; r++) {
    const hr = ((r + 0.5) * hHi) / outH - 0.5;
    const lr = (r / Math.max(1, outH - 1)) * (hLo - 1);
    const dyEdge = Math.min(r, outH - 1 - r);
    for (let c = 0; c < outW; c++) {
      const hc = ((c + 0.5) * wHi) / outW - 0.5;
      const lc = (c / Math.max(1, outW - 1)) * (wLo - 1);
      const [hx, hy, hz] = sampleVec3Bilinear(nHi, wHi, hHi, hc, hr);
      let [lx, ly, lz] = sampleVec3Bilinear(nLo, wLo, hLo, lc, lr);
      const ll = Math.max(1e-8, Math.hypot(lx, ly, lz));
      lx /= ll; ly /= ll; lz /= ll;

      let tx = 1 - lx * lx, ty = -lx * ly, tz = -lx * lz;
      const tl = Math.max(1e-8, Math.hypot(tx, ty, tz));
      tx /= tl; ty /= tl; tz /= tl;
      const bx = ly * tz - lz * ty;
      const by = lz * tx - lx * tz;
      const bz = lx * ty - ly * tx;

      let rx = hx * tx + hy * ty + hz * tz;
      let ry = hx * bx + hy * by + hz * bz;
      let rz = Math.max(0.1, Math.min(1, hx * lx + hy * ly + hz * lz));
      const rl = Math.max(1e-8, Math.hypot(rx, ry, rz));
      rx /= rl; ry /= rl; rz /= rl;

      const fade = Math.min(1, Math.min(dyEdge, Math.min(c, outW - 1 - c)) / pad);
      const k = (r * outW + c) * 3;
      rgb[k] = clamp255(128 * (1 - fade) + (rx * 0.5 + 0.5) * 255 * fade);
      rgb[k + 1] = clamp255(128 * (1 - fade) + (ry * 0.5 + 0.5) * 255 * fade);
      rgb[k + 2] = clamp255(255 * (1 - fade) + (rz * 0.5 + 0.5) * 255 * fade);
    }
  }
  return encodePng(outW, outH, 2, 8, rgb);
}

export function buildHeightmap16BitPng(
  elev: Float32Array,
  w: number,
  h: number,
  targetSize = 1009
): { bytes: Uint8Array; zMin: number; zMax: number } {
  let zMin = Infinity, zMax = -Infinity;
  for (let i = 0; i < elev.length; i++) {
    if (elev[i] < zMin) zMin = elev[i];
    if (elev[i] > zMax) zMax = elev[i];
  }
  const span = Math.max(zMax - zMin, 0.01);
  const raw = new Uint8Array(targetSize * targetSize * 2);
  const dv = new DataView(raw.buffer);
  for (let r = 0; r < targetSize; r++) {
    const fy = Math.max(0, Math.min(h - 1.000001, (r / (targetSize - 1)) * (h - 1)));
    const y0 = Math.floor(fy), y1 = Math.min(y0 + 1, h - 1), dy = fy - y0;
    for (let c = 0; c < targetSize; c++) {
      const fx = Math.max(0, Math.min(w - 1.000001, (c / (targetSize - 1)) * (w - 1)));
      const x0 = Math.floor(fx), x1 = Math.min(x0 + 1, w - 1), dx = fx - x0;
      const v0 = elev[y0 * w + x0] * (1 - dx) + elev[y0 * w + x1] * dx;
      const v1 = elev[y1 * w + x0] * (1 - dx) + elev[y1 * w + x1] * dx;
      const v = v0 * (1 - dy) + v1 * dy;
      const u16 = Math.max(0, Math.min(65535, Math.round(((v - zMin) / span) * 65535)));
      dv.setUint16((r * targetSize + c) * 2, u16, false); // big-endian PNG spec
    }
  }
  return {
    bytes: encodePng(targetSize, targetSize, 0, 16, raw),
    zMin: Math.round(zMin * 1000) / 1000,
    zMax: Math.round(zMax * 1000) / 1000,
  };
}

function drawMultiPoly(ctx: OffscreenCanvasRenderingContext2D, mp: MultiPoly2, bbox: BBox, w: number, h: number): void {
  const [e0, n0, e1, n1] = bbox;
  const sx = w / (e1 - e0), sy = h / (n1 - n0);
  for (const poly of mp) {
    if (poly.length === 0) continue;
    ctx.beginPath();
    for (const ring of poly) {
      for (let i = 0; i < ring.length; i++) {
        const x = (ring[i][0] - e0) * sx;
        const y = (n1 - ring[i][1]) * sy;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
    }
    ctx.fill('evenodd');
  }
}

export function rasterizeBuildingMask(
  buildingPolys: MultiPoly2[],
  bbox: BBox,
  w: number,
  h: number,
  bufferM = 2.0
): Uint8Array {
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#fff';
  ctx.strokeStyle = '#fff';
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  const [e0, n0, e1, n1] = bbox;
  const pxPerM = w / Math.max(1, e1 - e0);
  const lw = bufferM > 0 ? bufferM * 2 * pxPerM : 0;
  ctx.lineWidth = lw;
  const sy = h / (n1 - n0);

  for (const mp of buildingPolys) {
    drawMultiPoly(ctx, mp, bbox, w, h);
    if (lw >= 0.5) {
      for (const poly of mp) {
        if (poly.length === 0) continue;
        ctx.beginPath();
        const ext = poly[0];
        for (let i = 0; i < ext.length; i++) {
          const x = (ext[i][0] - e0) * pxPerM;
          const y = (n1 - ext[i][1]) * sy;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.closePath();
        ctx.stroke();
      }
    }
  }
  const rgba = ctx.getImageData(0, 0, w, h).data;
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) mask[i] = rgba[i * 4] > 127 ? 1 : 0;
  return mask;
}

function roadWidthM(props: Record<string, unknown>): number {
  const w = Number(props.largeur_de_chaussee);
  if (Number.isFinite(w) && w >= 0.8 && w <= 30) return w;
  const nat = String(props.nature || '').toLowerCase();
  if (nat.includes('autoroute') || nat.includes('2 chauss')) return 11;
  if (nat.includes('1 chauss') || nat.includes('rond-point') || nat.includes('bretelle')) return 5.8;
  if (nat.includes('empierr')) return 3.4;
  if (nat.includes('chemin') || nat.includes('cyclable')) return 2.4;
  if (nat.includes('sentier') || nat.includes('escalier')) return 1.3;
  return 4;
}

function canvasGrayPng(canvas: OffscreenCanvas): Uint8Array {
  const w = canvas.width, h = canvas.height;
  const rgba = canvas.getContext('2d')!.getImageData(0, 0, w, h).data;
  const gray = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) gray[i] = rgba[i * 4];
  return encodePng(w, h, 0, 8, gray);
}

function drawLines(
  ctx: OffscreenCanvasRenderingContext2D,
  geom: GeoJSON.Geometry | null | undefined,
  bbox: BBox,
  w: number,
  h: number
): void {
  if (!geom) return;
  const [e0, n0, e1, n1] = bbox;
  const sx = w / (e1 - e0), sy = h / (n1 - n0);
  const drawOne = (coords: GeoJSON.Position[]) => {
    if (coords.length < 2) return;
    ctx.beginPath();
    for (let i = 0; i < coords.length; i++) {
      const x = (coords[i][0] - e0) * sx;
      const y = (n1 - coords[i][1]) * sy;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  };
  if (geom.type === 'LineString') drawOne(geom.coordinates);
  else if (geom.type === 'MultiLineString') for (const c of geom.coordinates) drawOne(c);
}

export function buildMasksPng(
  innerBbox: BBox,
  parcelUnion: MultiPoly2,
  roads: GeoJSON.Feature[],
  water: GeoJSON.Feature[],
  mnhClean: Float32Array | null,
  mnhW: number,
  mnhH: number,
  sizePx = 1024
): Record<string, Uint8Array> {
  const pxPerM = sizePx / Math.max(1, innerBbox[2] - innerBbox[0]);
  const out: Record<string, Uint8Array> = {};

  // Parcelle
  const cp = new OffscreenCanvas(sizePx, sizePx);
  const ctxP = cp.getContext('2d')!;
  ctxP.fillStyle = '#000'; ctxP.fillRect(0, 0, sizePx, sizePx);
  ctxP.fillStyle = '#fff';
  drawMultiPoly(ctxP, parcelUnion, innerBbox, sizePx, sizePx);
  out['masque_parcelle.png'] = canvasGrayPng(cp);

  // Routes
  const cr = new OffscreenCanvas(sizePx, sizePx);
  const ctxR = cr.getContext('2d')!;
  ctxR.fillStyle = '#000'; ctxR.fillRect(0, 0, sizePx, sizePx);
  ctxR.strokeStyle = '#fff'; ctxR.lineJoin = 'round'; ctxR.lineCap = 'round';
  for (const f of roads) {
    ctxR.lineWidth = Math.max(1, roadWidthM((f.properties || {}) as Record<string, unknown>) * pxPerM);
    drawLines(ctxR, f.geometry, innerBbox, sizePx, sizePx);
  }
  out['masque_routes.png'] = canvasGrayPng(cr);

  // Eau
  const cw = new OffscreenCanvas(sizePx, sizePx);
  const ctxW = cw.getContext('2d')!;
  ctxW.fillStyle = '#000'; ctxW.fillRect(0, 0, sizePx, sizePx);
  ctxW.strokeStyle = '#fff'; ctxW.lineJoin = 'round'; ctxW.lineCap = 'round';
  for (const f of water) {
    const pers = String((f.properties || {}).persistance || '').toLowerCase();
    ctxW.lineWidth = Math.max(1, (pers.includes('permanent') ? 3.2 : 1.8) * pxPerM);
    drawLines(ctxW, f.geometry, innerBbox, sizePx, sizePx);
  }
  out['masque_eau.png'] = canvasGrayPng(cw);

  // Canopée MNH
  if (mnhClean && mnhW > 0 && mnhH > 0) {
    const gray = new Uint8Array(sizePx * sizePx);
    for (let r = 0; r < sizePx; r++) {
      const sr = Math.min(mnhH - 1, Math.floor((r / sizePx) * mnhH));
      for (let c = 0; c < sizePx; c++) {
        const sc = Math.min(mnhW - 1, Math.floor((c / sizePx) * mnhW));
        gray[r * sizePx + c] = clamp255((mnhClean[sr * mnhW + sc] / 30) * 255);
      }
    }
    out['masque_canopee.png'] = encodePng(sizePx, sizePx, 0, 8, gray);
  }
  return out;
}

export interface DetectedTree {
  e: number;
  n: number;
  z: number;
  height: number;
  crown: number;
}

function gaussianBlur2D(src: Float32Array, w: number, h: number, sigma: number): Float32Array {
  const rad = Math.max(1, Math.ceil(sigma * 2.5));
  const ker = new Float32Array(rad * 2 + 1);
  let sum = 0;
  for (let i = -rad; i <= rad; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    ker[i + rad] = v; sum += v;
  }
  for (let i = 0; i < ker.length; i++) ker[i] /= sum;

  const tmp = new Float32Array(w * h);
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      let acc = 0;
      for (let k = -rad; k <= rad; k++) {
        const cc = c + k < 0 ? 0 : c + k >= w ? w - 1 : c + k;
        acc += src[r * w + cc] * ker[k + rad];
      }
      tmp[r * w + c] = acc;
    }
  }
  const out = new Float32Array(w * h);
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      let acc = 0;
      for (let k = -rad; k <= rad; k++) {
        const rr = r + k < 0 ? 0 : r + k >= h ? h - 1 : r + k;
        acc += tmp[rr * w + c] * ker[k + rad];
      }
      out[r * w + c] = acc;
    }
  }
  return out;
}

export function detectTreesFromMnh(
  mnhClean: Float32Array,
  w: number,
  h: number,
  bbox: BBox,
  sampleMnt: (e: number, n: number) => number,
  minHeightM = 3.0,
  minSpacingM = 4.0,
  maxTrees = 1600
): DetectedTree[] {
  const step = (bbox[2] - bbox[0]) / Math.max(1, w);
  const smoothed = gaussianBlur2D(mnhClean, w, h, Math.max(0.7, 0.65 / step));

  // Ouverture morphologique 3×3 (érosion puis dilatation) pour éliminer les fins liserés de toits
  const thr = minHeightM * 0.75;
  const eroded = new Uint8Array(w * h);
  for (let r = 1; r < h - 1; r++) {
    for (let c = 1; c < w - 1; c++) {
      let ok = 1;
      for (let dr = -1; dr <= 1 && ok; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          if (mnhClean[(r + dr) * w + (c + dc)] < thr) { ok = 0; break; }
        }
      }
      eroded[r * w + c] = ok;
    }
  }
  const solid = new Uint8Array(w * h);
  for (let r = 1; r < h - 1; r++) {
    for (let c = 1; c < w - 1; c++) {
      if (!eroded[r * w + c]) continue;
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) solid[(r + dr) * w + (c + dc)] = 1;
    }
  }

  const rad = Math.max(1, Math.round(minSpacingM / step / 2));
  const candidates: { r: number; c: number; ht: number }[] = [];
  for (let r = 2; r < h - 2; r++) {
    for (let c = 2; c < w - 2; c++) {
      const i = r * w + c;
      if (!solid[i] || mnhClean[i] < minHeightM || smoothed[i] < minHeightM * 0.85) continue;
      const sv = smoothed[i];
      let isMax = true;
      for (let dr = -rad; dr <= rad && isMax; dr++) {
        const rr = r + dr;
        if (rr < 0 || rr >= h) continue;
        for (let dc = -rad; dc <= rad; dc++) {
          const cc = c + dc;
          if (cc < 0 || cc >= w) continue;
          const nv = smoothed[rr * w + cc];
          if (nv > sv || (nv === sv && (rr < r || (rr === r && cc < c)))) { isMax = false; break; }
        }
      }
      if (isMax) candidates.push({ r, c, ht: mnhClean[i] });
    }
  }

  if (candidates.length > maxTrees) {
    candidates.sort((a, b) => b.ht - a.ht);
    candidates.length = maxTrees;
  }

  return candidates.map(({ r, c, ht }) => {
    const e = bbox[0] + (c + 0.5) * step;
    const n = bbox[3] - (r + 0.5) * step;
    const height = Math.max(2.5, Math.min(42, ht));
    const crown = Math.max(1.1, Math.min(4.8, 0.24 * height));
    return { e, n, z: sampleMnt(e, n), height, crown };
  });
}

export function buildTreeMarkerUnitMesh(): MeshData {
  const segs = 8;
  const pos = new Float32Array((segs + 2) * 3);
  pos[0] = 0; pos[1] = 1; pos[2] = 0;
  for (let i = 0; i < segs; i++) {
    const a = (2 * Math.PI * i) / segs;
    pos[(1 + i) * 3] = Math.cos(a);
    pos[(1 + i) * 3 + 1] = 0.22;
    pos[(1 + i) * 3 + 2] = Math.sin(a);
  }
  pos[(segs + 1) * 3] = 0; pos[(segs + 1) * 3 + 1] = 0; pos[(segs + 1) * 3 + 2] = 0;
  const idx = new Uint32Array(segs * 6);
  for (let i = 0; i < segs; i++) {
    const a = 1 + i, b = 1 + ((i + 1) % segs);
    idx[i * 6 + 0] = 0; idx[i * 6 + 1] = b; idx[i * 6 + 2] = a;
    idx[i * 6 + 3] = segs + 1; idx[i * 6 + 4] = a; idx[i * 6 + 5] = b;
  }
  return makeMeshData(pos, idx, computeSmoothNormals(pos, idx));
}

let cachedFacades: Record<'enduit' | 'bois' | 'pierre', Uint8Array> | null = null;

export async function generateProceduralFacadeTextures(): Promise<Record<'enduit' | 'bois' | 'pierre', Uint8Array>> {
  if (cachedFacades) return cachedFacades;
  const sz = 512;
  const rng = new SeededRng(2026);

  const drawWindows = (
    ctx: OffscreenCanvasRenderingContext2D,
    winWF: number,
    winHF: number,
    frameCol: string,
    sillCol: string,
    balcony: boolean
  ) => {
    const cw = sz / 4, rh = sz / 4;
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        const cx = (c + 0.5) * cw, cy = (r + 0.52) * rh;
        const ww = cw * winWF, wh = rh * winHF;
        const x0 = Math.round(cx - ww / 2), y0 = Math.round(cy - wh / 2);
        const w = Math.round(ww), h = Math.round(wh);
        ctx.fillStyle = frameCol;
        ctx.fillRect(x0 - 3, y0 - 3, w + 6, h + 5);
        const tint = rng.int(-6, 10);
        ctx.fillStyle = `rgb(${44 + tint},${53 + tint},${63 + tint})`;
        ctx.fillRect(x0, y0, w, h);
        ctx.fillStyle = 'rgb(28,34,42)';
        ctx.fillRect(x0, y0, w, 5);
        ctx.fillStyle = frameCol;
        ctx.fillRect(Math.round(cx) - 1, y0, 2, h);
        ctx.fillStyle = sillCol;
        ctx.fillRect(x0 - 4, y0 + h + 1, w + 8, 4);
        if (balcony && r < 3) {
          const bx0 = Math.round(cx - cw * 0.44), bw = Math.round(cw * 0.88);
          ctx.fillStyle = 'rgb(78,56,38)';
          ctx.fillRect(bx0, y0 + h + 12, bw, 5);
          ctx.fillStyle = 'rgb(92,66,44)';
          ctx.fillRect(bx0, y0 + h + 2, bw, 3);
        }
      }
    }
  };

  // Enduit
  const cE = new OffscreenCanvas(sz, sz);
  const ctxE = cE.getContext('2d')!;
  const imgE = ctxE.createImageData(sz, sz);
  for (let i = 0; i < sz * sz; i++) {
    const n = rng.gaussian() * 4.5;
    imgE.data[i * 4] = clamp255(221 + n);
    imgE.data[i * 4 + 1] = clamp255(214 + n);
    imgE.data[i * 4 + 2] = clamp255(202 + n);
    imgE.data[i * 4 + 3] = 255;
  }
  ctxE.putImageData(imgE, 0, 0);
  ctxE.fillStyle = 'rgba(0,0,0,0.06)';
  for (let r = 0; r < 4; r++) ctxE.fillRect(0, Math.floor((r * sz) / 4), sz, 2);
  drawWindows(ctxE, 0.4, 0.5, 'rgb(182,174,162)', 'rgb(165,158,148)', false);

  // Bois mélèze
  const cB = new OffscreenCanvas(sz, sz);
  const ctxB = cB.getContext('2d')!;
  for (let y = 0; y < sz; y += 8) {
    const d = rng.uniform(-10, 10);
    ctxB.fillStyle = `rgb(${clamp255(142 + d)},${clamp255(108 + d * 0.82)},${clamp255(76 + d * 0.65)})`;
    ctxB.fillRect(0, y, sz, 8);
    ctxB.fillStyle = 'rgba(0,0,0,0.14)';
    ctxB.fillRect(0, y, sz, 1);
  }
  drawWindows(ctxB, 0.42, 0.5, 'rgb(90,66,46)', 'rgb(80,58,40)', true);

  // Pierre alpine
  const cP = new OffscreenCanvas(sz, sz);
  const ctxP = cP.getContext('2d')!;
  for (let ri = 0, y = 0; y < sz; ri++, y += 16) {
    let x = (ri % 2) * 18 - 18;
    while (x < sz + 40) {
      const bw = rng.int(24, 52);
      const dv = rng.uniform(-14, 14);
      ctxP.fillStyle = `rgb(${clamp255(158 + dv)},${clamp255(154 + dv)},${clamp255(147 + dv)})`;
      ctxP.fillRect(x, y, bw, 16);
      ctxP.fillStyle = 'rgba(0,0,0,0.13)';
      ctxP.fillRect(x, y, 2, 16);
      x += bw;
    }
    ctxP.fillStyle = 'rgba(0,0,0,0.13)';
    ctxP.fillRect(0, y, sz, 2);
  }
  drawWindows(ctxP, 0.34, 0.44, 'rgb(186,182,174)', 'rgb(172,168,160)', false);

  cachedFacades = {
    enduit: await canvasToJpegBytes(cE, 0.86),
    bois: await canvasToJpegBytes(cB, 0.86),
    pierre: await canvasToJpegBytes(cP, 0.86),
  };
  return cachedFacades;
}
