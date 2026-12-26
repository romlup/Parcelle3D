/**
 * Sources transfrontalières (MNT + imagerie aérienne/satellite + géocodage) :
 * - Relief : Mapterhorn Terrain (WebP Terrarium lossless 512 px, open-data, jusqu'à z16 / ~0,5–2 m)
 *            avec repli parent (z-1) et AWS Terrain Tiles (PNG Terrarium 256 px, ~30 m).
 * - Imagerie (open-data par défaut) : Mapterhorn Imagery (z16 swissIMAGE en Suisse, z13 ailleurs),
 *            IGN SPOT 2025 (1,5 m bande proche frontière), IGN España PNOA WMTS (25 cm Pyrénées).
 * - Imagerie (option activable) : Esri World Imagery (~0,5–1 m partout en Europe).
 * - Géocodage étranger : Photon (OpenStreetMap, CORS '*').
 */

import { findTerritoryByLatLon } from '../territories';
import type { SearchResult } from '../types';
import { cacheGet, cachePut, type CacheTracker, makeCacheKey } from './cache';
import { type BBox, projToWgs84 } from './geo2d';

const MAPTERHORN_DEM = 'https://tiles.mapterhorn.com/{z}/{x}/{y}.webp';
const MAPTERHORN_IMG = 'https://tiles.mapterhorn.com/imagery/{z}/{x}/{y}.webp';
const AWS_TERRARIUM = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const ESRI_IMG = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
const PNOA_WMTS =
  'https://www.ign.es/wmts/pnoa-ma?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=OI.OrthoimageCoverage&STYLE=default&TILEMATRIXSET=GoogleMapsCompatible&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/jpeg';
const IGN_WMS_R = 'https://data.geopf.fr/wms-r/wms';
const PHOTON_URL = 'https://photon.komoot.io';

const missingTileCache = new Set<string>();

function lonLatToTileFrac(lon: number, lat: number, z: number): [number, number] {
  const n = 2 ** z;
  const x = ((lon + 180) / 360) * n;
  const clamped = Math.max(-85.0511, Math.min(85.0511, lat));
  const rad = (clamped * Math.PI) / 180;
  const y = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) * 0.5) * n;
  return [x, y];
}

function bboxToWgs84Bounds(bbox: BBox, crs: string): { minLon: number; maxLon: number; minLat: number; maxLat: number } {
  const [e0, n0, e1, n1] = bbox;
  const pts: [number, number][] = [
    [e0, n0], [e1, n0], [e1, n1], [e0, n1],
    [0.5 * (e0 + e1), n0], [0.5 * (e0 + e1), n1],
    [e0, 0.5 * (n0 + n1)], [e1, 0.5 * (n0 + n1)],
  ];
  let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
  for (const [e, n] of pts) {
    const [lon, lat] = projToWgs84(e, n, crs);
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  return { minLon, maxLon, minLat, maxLat };
}

function pickZoom(
  wgs: { minLon: number; maxLon: number; minLat: number; maxLat: number },
  targetMpp: number,
  tileSize: number,
  minZ: number,
  maxZ: number,
  maxTiles: number
): number {
  const midLat = 0.5 * (wgs.minLat + wgs.maxLat);
  const cosLat = Math.max(0.2, Math.cos((midLat * Math.PI) / 180));
  const worldPxAtZ0 = tileSize;
  const idealZ = Math.ceil(Math.log2((40075016.686 * cosLat) / (Math.max(0.15, targetMpp) * worldPxAtZ0)));
  let z = Math.max(minZ, Math.min(maxZ, idealZ));
  while (z > minZ) {
    const [x0, y1] = lonLatToTileFrac(wgs.minLon, wgs.minLat, z);
    const [x1, y0] = lonLatToTileFrac(wgs.maxLon, wgs.maxLat, z);
    const cnt = (Math.floor(x1) - Math.floor(x0) + 1) * (Math.floor(y1) - Math.floor(y0) + 1);
    if (cnt <= maxTiles) break;
    z--;
  }
  return z;
}

async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

async function fetchRawTile(
  prefix: string,
  template: string,
  z: number,
  x: number,
  y: number,
  tracker?: CacheTracker,
  timeoutMs = 18000
): Promise<Uint8Array | null> {
  const memKey = `${prefix}:${z}/${x}/${y}`;
  if (missingTileCache.has(memKey)) return null;
  const ckey = makeCacheKey('tile', prefix, z, x, y);
  const cached = await cacheGet(ckey, 30, tracker);
  if (cached) return cached;

  const url = template.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
  for (let attempt = 0; attempt < 2; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(url, { mode: 'cors', credentials: 'omit', signal: ac.signal });
      clearTimeout(timer);
      if (res.status === 404 || res.status === 204 || res.status === 400) {
        missingTileCache.add(memKey);
        return null;
      }
      if (!res.ok) {
        if (attempt === 0 && (res.status === 429 || res.status >= 500)) {
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }
        return null;
      }
      const ct = (res.headers.get('Content-Type') || '').toLowerCase();
      if (!ct.includes('image') && !ct.includes('octet-stream')) {
        missingTileCache.add(memKey);
        return null;
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength < (prefix === 'pnoa_es' ? 3800 : 100)) {
        missingTileCache.add(memKey);
        return null;
      }
      await cachePut(ckey, bytes);
      return bytes;
    } catch {
      clearTimeout(timer);
      if (attempt === 0) await new Promise((r) => setTimeout(r, 400));
    }
  }
  return null;
}

/** Décode une image en RGBA sans conversion gamma/alpha (critique pour Terrarium RGB). */
async function decodeTileRgba(bytes: Uint8Array, mime: string, size: number): Promise<Uint8ClampedArray | null> {
  try {
    const bmp = await createImageBitmap(new Blob([bytes.slice().buffer], { type: mime }), {
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'none',
    });
    const c = new OffscreenCanvas(size, size);
    const ctx = c.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(bmp, 0, 0, size, size);
    bmp.close();
    return ctx.getImageData(0, 0, size, size).data;
  } catch {
    return null;
  }
}

/** Construit une grille grossière G×G de coordonnées tuiles (xf, yf) pour reprojeter à grande vitesse. */
function buildTileCoordLut(bbox: BBox, crs: string, z: number, g = 17): { g: number; xf: Float64Array; yf: Float64Array } {
  const [e0, n0, e1, n1] = bbox;
  const xf = new Float64Array(g * g);
  const yf = new Float64Array(g * g);
  for (let r = 0; r < g; r++) {
    const ty = r / (g - 1);
    const n = n1 - ty * (n1 - n0); // row 0 = Nord
    for (let c = 0; c < g; c++) {
      const tx = c / (g - 1);
      const e = e0 + tx * (e1 - e0);
      const [lon, lat] = projToWgs84(e, n, crs);
      const [fx, fy] = lonLatToTileFrac(lon, lat, z);
      xf[r * g + c] = fx;
      yf[r * g + c] = fy;
    }
  }
  return { g, xf, yf };
}

function evalLut(lut: { g: number; xf: Float64Array; yf: Float64Array }, u: number, v: number): [number, number] {
  const s = lut.g - 1;
  const gx = u * s;
  const gy = v * s;
  const x0 = Math.min(s - 1, Math.max(0, gx | 0));
  const y0 = Math.min(s - 1, Math.max(0, gy | 0));
  const fx = gx - x0;
  const fy = gy - y0;
  const i00 = y0 * lut.g + x0;
  const i10 = i00 + 1;
  const i01 = i00 + lut.g;
  const i11 = i01 + 1;
  const rx = (lut.xf[i00] * (1 - fx) + lut.xf[i10] * fx) * (1 - fy) + (lut.xf[i01] * (1 - fx) + lut.xf[i11] * fx) * fy;
  const ry = (lut.yf[i00] * (1 - fx) + lut.yf[i10] * fx) * (1 - fy) + (lut.yf[i01] * (1 - fx) + lut.yf[i11] * fx) * fy;
  return [rx, ry];
}

interface MosaicTile {
  z: number;
  x: number;
  y: number;
  rgba: Uint8ClampedArray;
  size: number;
  /** Zoom réel récupéré (peut être < z si fallback parent). */
  actualZ: number;
}

async function fetchTileMosaic(
  prefix: string,
  template: string,
  mime: string,
  tileSize: number,
  wgs: { minLon: number; maxLon: number; minLat: number; maxLat: number },
  z: number,
  minFallbackZ: number,
  tracker?: CacheTracker
): Promise<{
  z: number;
  tx0: number;
  ty0: number;
  cols: number;
  rows: number;
  tiles: (MosaicTile | null)[];
  maxActualZ: number;
  anyOk: boolean;
}> {
  const [fx0, fy1] = lonLatToTileFrac(wgs.minLon, wgs.minLat, z);
  const [fx1, fy0] = lonLatToTileFrac(wgs.maxLon, wgs.maxLat, z);
  const nMax = 2 ** z;
  const tx0 = Math.max(0, Math.floor(fx0));
  const tx1 = Math.min(nMax - 1, Math.floor(fx1));
  const ty0 = Math.max(0, Math.floor(fy0));
  const ty1 = Math.min(nMax - 1, Math.floor(fy1));
  const cols = tx1 - tx0 + 1;
  const rows = ty1 - ty0 + 1;

  // Cache local des tuiles parentes décodées pour éviter de les décoder 4 fois
  const decodedCache = new Map<string, Promise<Uint8ClampedArray | null>>();
  const getDecoded = (tz: number, tx: number, ty: number): Promise<Uint8ClampedArray | null> => {
    const k = `${tz}/${tx}/${ty}`;
    let p = decodedCache.get(k);
    if (!p) {
      p = (async () => {
        const raw = await fetchRawTile(prefix, template, tz, tx, ty, tracker);
        if (!raw) return null;
        const rgba = await decodeTileRgba(raw, mime, tileSize);
        if (rgba && prefix === 'pnoa_es') {
          // Rejette les tuiles PNOA Blue Marble / blanches hors Espagne (ex. Andorre, France)
          let sumD = 0, cntD = 0;
          for (let r = 0; r < tileSize; r += 8) {
            const row = r * tileSize;
            for (let c = 0; c < tileSize - 1; c += 8) {
              const o = (row + c) * 4;
              sumD += Math.abs(rgba[o] - rgba[o + 4]) + Math.abs(rgba[o + 1] - rgba[o + 5]) + Math.abs(rgba[o + 2] - rgba[o + 6]);
              cntD += 3;
            }
          }
          if (cntD > 0 && sumD / cntD < 1.5) return null;
        }
        return rgba;
      })();
      decodedCache.set(k, p);
    }
    return p;
  };

  const coords: { idx: number; tx: number; ty: number }[] = [];
  for (let ty = ty0; ty <= ty1; ty++) {
    for (let tx = tx0; tx <= tx1; tx++) {
      coords.push({ idx: (ty - ty0) * cols + (tx - tx0), tx, ty });
    }
  }

  const tiles = new Array<MosaicTile | null>(cols * rows).fill(null);
  let maxActualZ = 0;
  let anyOk = false;

  // Pré-sondage des 4 coins + centre pour Mapterhorn quand la grille est grande et z > 13,
  // afin d'éviter des dizaines de 404 dans les pays plafonnés à z12–z13 tout en gardant
  // z16 sur les grilles à cheval sur la frontière suisse (ex. Morgins).
  let effectiveStartZ = z;
  if ((prefix === 'mh_img' || prefix === 'mh_dem' || prefix === 'pnoa_es') && z > 13 && cols * rows >= 6) {
    const probePts: [number, number][] = [
      [tx0, ty0], [tx1, ty0], [tx0, ty1], [tx1, ty1],
      [(tx0 + tx1) >> 1, (ty0 + ty1) >> 1],
    ];
    const probeFloor = prefix === 'pnoa_es' ? 13 : 12;
    while (effectiveStartZ > probeFloor) {
      const sh = z - effectiveStartZ;
      const uniq = new Map<string, [number, number]>();
      for (const [tx, ty] of probePts) {
        const px = tx >> sh, py = ty >> sh;
        uniq.set(`${px}/${py}`, [px, py]);
      }
      const hits = await Promise.all(
        Array.from(uniq.values()).map(([px, py]) => fetchRawTile(prefix, template, effectiveStartZ, px, py, tracker, 8000))
      );
      if (hits.some((h) => h !== null)) break;
      if (prefix === 'pnoa_es') {
        return { z, tx0, ty0, cols, rows, tiles, maxActualZ: 0, anyOk: false };
      }
      effectiveStartZ--;
    }
  }

  await mapPool(coords, 8, async ({ idx, tx, ty }) => {
    for (let tz = effectiveStartZ; tz >= minFallbackZ; tz--) {
      const shift = z - tz;
      const px = tx >> shift;
      const py = ty >> shift;
      const rgba = await getDecoded(tz, px, py);
      if (rgba) {
        tiles[idx] = { z, x: tx, y: ty, rgba, size: tileSize, actualZ: tz };
        if (tz > maxActualZ) maxActualZ = tz;
        anyOk = true;
        return;
      }
    }
  });

  return { z, tx0, ty0, cols, rows, tiles, maxActualZ, anyOk };
}

/** Assemble les tuiles (y compris les fallbacks parents) en une mosaïque continue sans couture. */
function stitchMosaicRgb(mosaic: {
  z: number; tx0: number; ty0: number; cols: number; rows: number; tiles: (MosaicTile | null)[];
}, tileSize: number): { buf: Uint8Array; has: Uint8Array; mw: number; mh: number } {
  const mw = mosaic.cols * tileSize;
  const mh = mosaic.rows * tileSize;
  const buf = new Uint8Array(mw * mh * 3);
  const has = new Uint8Array(mosaic.cols * mosaic.rows);
  for (let ly = 0; ly < mosaic.rows; ly++) {
    for (let lx = 0; lx < mosaic.cols; lx++) {
      const t = mosaic.tiles[ly * mosaic.cols + lx];
      if (!t) continue;
      has[ly * mosaic.cols + lx] = t.actualZ;
      const shift = t.z - t.actualZ;
      const sub = 1 << shift;
      const ox = (t.x & (sub - 1)) * (tileSize / sub);
      const oy = (t.y & (sub - 1)) * (tileSize / sub);
      const d = t.rgba;
      for (let py = 0; py < tileSize; py++) {
        const dstRow = ((ly * tileSize + py) * mw + lx * tileSize) * 3;
        if (sub === 1) {
          const srcRow = py * tileSize;
          for (let px = 0; px < tileSize; px++) {
            const so = (srcRow + px) * 4;
            const doff = dstRow + px * 3;
            buf[doff] = d[so];
            buf[doff + 1] = d[so + 1];
            buf[doff + 2] = d[so + 2];
          }
        } else {
          const syf = Math.max(0, Math.min(tileSize - 1.0001, oy + (py + 0.5) / sub - 0.5));
          const sy0 = syf | 0, wy = syf - sy0;
          for (let px = 0; px < tileSize; px++) {
            const sxf = Math.max(0, Math.min(tileSize - 1.0001, ox + (px + 0.5) / sub - 0.5));
            const sx0 = sxf | 0, wx = sxf - sx0;
            const o00 = (sy0 * tileSize + sx0) * 4;
            const o10 = o00 + 4, o01 = o00 + tileSize * 4, o11 = o01 + 4;
            const w00 = (1 - wx) * (1 - wy), w10 = wx * (1 - wy), w01 = (1 - wx) * wy, w11 = wx * wy;
            const doff = dstRow + px * 3;
            buf[doff] = (d[o00] * w00 + d[o10] * w10 + d[o01] * w01 + d[o11] * w11 + 0.5) | 0;
            buf[doff + 1] = (d[o00 + 1] * w00 + d[o10 + 1] * w10 + d[o01 + 1] * w01 + d[o11 + 1] * w11 + 0.5) | 0;
            buf[doff + 2] = (d[o00 + 2] * w00 + d[o10 + 2] * w10 + d[o01 + 2] * w01 + d[o11 + 2] * w11 + 0.5) | 0;
          }
        }
      }
    }
  }
  return { buf, has, mw, mh };
}

function sampleTerrariumFromTile(tile: MosaicTile, uFrac: number, vFrac: number): number {
  const shift = tile.z - tile.actualZ;
  const sub = 1 << shift;
  const ox = (tile.x & (sub - 1)) / sub;
  const oy = (tile.y & (sub - 1)) / sub;
  const s = tile.size;
  const px = Math.max(0, Math.min(s - 1.001, (ox + uFrac / sub) * (s - 1)));
  const py = Math.max(0, Math.min(s - 1.001, (oy + vFrac / sub) * (s - 1)));
  const x0 = px | 0;
  const y0 = py | 0;
  const fx = px - x0;
  const fy = py - y0;
  const d = tile.rgba;
  const hAt = (ix: number, iy: number) => {
    const o = (iy * s + ix) * 4;
    return d[o] * 256 + d[o + 1] + d[o + 2] / 256 - 32768;
  };
  const h00 = hAt(x0, y0);
  const h10 = hAt(x0 + 1, y0);
  const h01 = hAt(x0, y0 + 1);
  const h11 = hAt(x0 + 1, y0 + 1);
  return (h00 * (1 - fx) + h10 * fx) * (1 - fy) + (h01 * (1 - fx) + h11 * fx) * fy;
}

function stitchMosaicElev(
  mosaic: { z: number; tx0: number; ty0: number; cols: number; rows: number; tiles: (MosaicTile | null)[] },
  tileSize: number
): { buf: Float32Array; has: Uint8Array; mw: number; mh: number } {
  const mw = mosaic.cols * tileSize;
  const mh = mosaic.rows * tileSize;
  const buf = new Float32Array(mw * mh);
  const has = new Uint8Array(mosaic.cols * mosaic.rows);
  for (let ly = 0; ly < mosaic.rows; ly++) {
    for (let lx = 0; lx < mosaic.cols; lx++) {
      const t = mosaic.tiles[ly * mosaic.cols + lx];
      if (!t) continue;
      has[ly * mosaic.cols + lx] = t.actualZ;
      const shift = t.z - t.actualZ;
      const sub = 1 << shift;
      const ox = (t.x & (sub - 1)) * (tileSize / sub);
      const oy = (t.y & (sub - 1)) * (tileSize / sub);
      const d = t.rgba;
      const hAt = (ix: number, iy: number) => {
        const o = (iy * tileSize + ix) * 4;
        return d[o] * 256 + d[o + 1] + d[o + 2] / 256 - 32768;
      };
      for (let py = 0; py < tileSize; py++) {
        const dstRow = (ly * tileSize + py) * mw + lx * tileSize;
        if (sub === 1) {
          for (let px = 0; px < tileSize; px++) buf[dstRow + px] = hAt(px, py);
        } else {
          const syf = Math.max(0, Math.min(tileSize - 1.0001, oy + (py + 0.5) / sub - 0.5));
          const sy0 = syf | 0, wy = syf - sy0;
          for (let px = 0; px < tileSize; px++) {
            const sxf = Math.max(0, Math.min(tileSize - 1.0001, ox + (px + 0.5) / sub - 0.5));
            const sx0 = sxf | 0, wx = sxf - sx0;
            buf[dstRow + px] =
              (hAt(sx0, sy0) * (1 - wx) + hAt(sx0 + 1, sy0) * wx) * (1 - wy) +
              (hAt(sx0, sy0 + 1) * (1 - wx) + hAt(sx0 + 1, sy0 + 1) * wx) * wy;
          }
        }
      }
    }
  }
  return { buf, has, mw, mh };
}
export async function fetchBorderElevGrid(
  bbox: BBox,
  w: number,
  h: number,
  crs: string,
  tracker?: CacheTracker
): Promise<{ grid: Float32Array; valid: Uint8Array; source: string; count: number } | null> {
  const wgs = bboxToWgs84Bounds(bbox, crs);
  const spanM = Math.max(bbox[2] - bbox[0], bbox[3] - bbox[1]);
  const mpp = spanM / Math.max(1, Math.max(w, h) - 1);

  const candidates: { prefix: string; tpl: string; mime: string; sz: number; minZ: number; maxZ: number; maxT: number; label: string }[] = [
    { prefix: 'mh_dem', tpl: MAPTERHORN_DEM, mime: 'image/webp', sz: 512, minZ: 10, maxZ: 16, maxT: 36, label: 'Mapterhorn' },
    { prefix: 'aws_dem', tpl: AWS_TERRARIUM, mime: 'image/png', sz: 256, minZ: 9, maxZ: 14, maxT: 36, label: 'AWS Terrain' },
  ];

  for (const cand of candidates) {
    const z = pickZoom(wgs, mpp, cand.sz, cand.minZ, cand.maxZ, cand.maxT);
    const mosaic = await fetchTileMosaic(cand.prefix, cand.tpl, cand.mime, cand.sz, wgs, z, cand.minZ, tracker);
    if (!mosaic.anyOk) continue;

    const { buf: eBuf, has: eHas, mw, mh } = stitchMosaicElev(mosaic, cand.sz);
    const lut = buildTileCoordLut(bbox, crs, z, 17);
    const grid = new Float32Array(w * h);
    const valid = new Uint8Array(w * h);
    let count = 0;

    for (let r = 0; r < h; r++) {
      const v = h > 1 ? r / (h - 1) : 0.5;
      for (let c = 0; c < w; c++) {
        const u = w > 1 ? c / (w - 1) : 0.5;
        const [fx, fy] = evalLut(lut, u, v);
        const lx = Math.floor(fx) - mosaic.tx0;
        const ly = Math.floor(fy) - mosaic.ty0;
        if (lx < 0 || lx >= mosaic.cols || ly < 0 || ly >= mosaic.rows) continue;
        if (!eHas[ly * mosaic.cols + lx]) continue;
        const mx = Math.max(0, Math.min(mw - 1.0001, (fx - mosaic.tx0) * cand.sz - 0.5));
        const my = Math.max(0, Math.min(mh - 1.0001, (fy - mosaic.ty0) * cand.sz - 0.5));
        const x0 = mx | 0, y0 = my | 0;
        const wx = mx - x0, wy = my - y0;
        const o00 = y0 * mw + x0;
        let elev =
          (eBuf[o00] * (1 - wx) + eBuf[o00 + 1] * wx) * (1 - wy) +
          (eBuf[o00 + mw] * (1 - wx) + eBuf[o00 + mw + 1] * wx) * wy;
        if (!Number.isFinite(elev) || elev > 6000) continue;
        // Neutralise la bathymétrie océanique de Mapterhorn
        if (elev < -2.5) elev = 0;
        const i = r * w + c;
        grid[i] = elev;
        valid[i] = 1;
        count++;
      }
    }
    if (count > 0) {
      const approxM = Math.max(0.5, Math.round((156543 * Math.cos(((0.5 * (wgs.minLat + wgs.maxLat)) * Math.PI) / 180) / (2 ** mosaic.maxActualZ) / (cand.sz / 256)) * 10) / 10);
      const srcLabel = `${cand.label} (~${approxM <= 2 ? `${approxM} m` : `${Math.round(approxM)} m`})`;
      return { grid, valid, source: srcLabel, count };
    }
  }
  return null;
}

/** Sonde l'altitude d'un point étranger (1 seule tuile) pour la fiche Zone libre. */
export async function probeBorderElevation(lon: number, lat: number): Promise<{ elevation_m: number; source: string } | null> {
  for (const [prefix, tpl, mime, sz, zStart, zMin, label] of [
    ['mh_dem', MAPTERHORN_DEM, 'image/webp', 512, 15, 11, 'Mapterhorn HD'],
    ['aws_dem', AWS_TERRARIUM, 'image/png', 256, 13, 10, 'AWS Terrain'],
  ] as const) {
    for (let z = zStart; z >= zMin; z--) {
      const [fx, fy] = lonLatToTileFrac(lon, lat, z);
      const tx = Math.floor(fx), ty = Math.floor(fy);
      const raw = await fetchRawTile(prefix, tpl, z, tx, ty, undefined, 10000);
      if (!raw) continue;
      const rgba = await decodeTileRgba(raw, mime, sz);
      if (!rgba) continue;
      const tile: MosaicTile = { z, x: tx, y: ty, rgba, size: sz, actualZ: z };
      let h = sampleTerrariumFromTile(tile, fx - tx, fy - ty);
      if (Number.isFinite(h) && h < 6000) {
        if (h < -2.5) h = 0;
        return { elevation_m: Math.round(h * 10) / 10, source: label };
      }
    }
  }
  return null;
}

/**
 * Détecte les pixels blancs hors-France sur une BD ORTHO IGN sans effacer la neige/les glaciers :
 * - BFS 4-connexe depuis les bords de l'image sur une grille réduite (<= 512 px) de blanc uniforme
 * - Ignore les micro-composantes (< 16 px) pouvant provenir d'un glacier saturé
 * - Ajoute systématiquement tout pixel où le MNT IGN est nodata
 */
function detectMissingOrthoMask(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  ignValid?: Uint8Array,
  ignW = 0,
  ignH = 0
): { mask: Uint8Array; ratio: number } {
  const step = Math.max(1, Math.ceil(Math.max(w, h) / 512));
  const sw = Math.ceil(w / step);
  const sh = Math.ceil(h / step);
  const sn = sw * sh;
  const nearW = new Uint8Array(sn);
  const nearSoft = new Uint8Array(sn);

  for (let sr = 0; sr < sh; sr++) {
    const r = Math.min(h - 1, sr * step + (step >> 1));
    for (let sc = 0; sc < sw; sc++) {
      const c = Math.min(w - 1, sc * step + (step >> 1));
      const o = (r * w + c) * 4;
      const rv = rgba[o], gv = rgba[o + 1], bv = rgba[o + 2];
      if (rv >= 249 && gv >= 249 && bv >= 249) nearW[sr * sw + sc] = 1;
      if (rv >= 232 && gv >= 232 && bv >= 232) nearSoft[sr * sw + sc] = 1;
    }
  }

  // Exige un voisinage plat (4 voisins >= 245) pour ne pas mordre sur un glacier texturé
  const flatW = new Uint8Array(sn);
  for (let sr = 0; sr < sh; sr++) {
    for (let sc = 0; sc < sw; sc++) {
      const i = sr * sw + sc;
      if (!nearW[i]) continue;
      if (
        (sc > 0 && !nearSoft[i - 1]) ||
        (sc + 1 < sw && !nearSoft[i + 1]) ||
        (sr > 0 && !nearSoft[i - sw]) ||
        (sr + 1 < sh && !nearSoft[i + sw])
      ) {
        continue;
      }
      flatW[i] = 1;
    }
  }

  // Composantes connexes bord-rattachées sur nearW (amorcées sur les bords flatW)
  const visited = new Uint8Array(sn);
  const borderSmall = new Uint8Array(sn);
  const queue = new Int32Array(sn);
  const seeds: number[] = [];
  for (let sc = 0; sc < sw; sc++) { seeds.push(sc, (sh - 1) * sw + sc); }
  for (let sr = 1; sr < sh - 1; sr++) { seeds.push(sr * sw, sr * sw + sw - 1); }

  const minCompSize = Math.max(16, Math.round(sn * 0.0005));
  for (const s of seeds) {
    if (!flatW[s] || visited[s]) continue;
    let qh = 0, qt = 0;
    visited[s] = 1;
    queue[qt++] = s;
    while (qh < qt) {
      const cur = queue[qh++];
      const r = (cur / sw) | 0;
      const c = cur - r * sw;
      const tryPush = (ni: number) => {
        if (nearW[ni] && !visited[ni]) { visited[ni] = 1; queue[qt++] = ni; }
      };
      if (c > 0) tryPush(cur - 1);
      if (c + 1 < sw) tryPush(cur + 1);
      if (r > 0) tryPush(cur - sw);
      if (r + 1 < sh) tryPush(cur + sw);
    }
    if (qt >= minCompSize) {
      for (let k = 0; k < qt; k++) borderSmall[queue[k]] = 1;
    }
  }

  // Fusion avec le masque nodata du MNT IGN
  if (ignValid && ignW > 0 && ignH > 0) {
    for (let sr = 0; sr < sh; sr++) {
      const ir = Math.min(ignH - 1, Math.round((sr / Math.max(1, sh - 1)) * (ignH - 1)));
      for (let sc = 0; sc < sw; sc++) {
        const ic = Math.min(ignW - 1, Math.round((sc / Math.max(1, sw - 1)) * (ignW - 1)));
        if (!ignValid[ir * ignW + ic]) borderSmall[sr * sw + sc] = 1;
      }
    }
  }

  // Dilatation de 2 px sur pixels clairs pour avaler le liseré JPEG blanc à la frontière
  for (let pass = 0; pass < 2; pass++) {
    const next = borderSmall.slice();
    for (let sr = 0; sr < sh; sr++) {
      for (let sc = 0; sc < sw; sc++) {
        const i = sr * sw + sc;
        if (borderSmall[i] || !nearSoft[i]) continue;
        if (
          (sc > 0 && borderSmall[i - 1]) ||
          (sc + 1 < sw && borderSmall[i + 1]) ||
          (sr > 0 && borderSmall[i - sw]) ||
          (sr + 1 < sh && borderSmall[i + sw])
        ) {
          next[i] = 1;
        }
      }
    }
    borderSmall.set(next);
  }

  // Suréchantillonnage vers (w, h)
  const mask = new Uint8Array(w * h);
  let cnt = 0;
  for (let r = 0; r < h; r++) {
    const sr = Math.min(sh - 1, (r / step) | 0);
    for (let c = 0; c < w; c++) {
      const sc = Math.min(sw - 1, (c / step) | 0);
      if (borderSmall[sr * sw + sc]) {
        mask[r * w + c] = 1;
        cnt++;
      }
    }
  }
  return { mask, ratio: cnt / (w * h) };
}

function sampleMosaicRgb(
  mosaic: { z: number; tx0: number; ty0: number; cols: number; rows: number; tiles: (MosaicTile | null)[] },
  tileSize: number,
  lut: { g: number; xf: Float64Array; yf: Float64Array },
  w: number,
  h: number,
  outRgb: Uint8Array,
  outHas: Uint8Array,
  outZoom: Uint8Array,
  minOverwriteZoom: number,
  skipWhite: boolean
): { count: number; maxZ: number } {
  const { buf, has, mw, mh } = stitchMosaicRgb(mosaic, tileSize);
  const { tx0, ty0, cols, rows } = mosaic;
  let count = 0;
  let maxZ = 0;
  for (let r = 0; r < h; r++) {
    const v = h > 1 ? r / (h - 1) : 0.5;
    for (let c = 0; c < w; c++) {
      const i = r * w + c;
      if (outHas[i] && outZoom[i] >= minOverwriteZoom) continue;
      const u = w > 1 ? c / (w - 1) : 0.5;
      const [fx, fy] = evalLut(lut, u, v);
      const lx = Math.floor(fx) - tx0;
      const ly = Math.floor(fy) - ty0;
      if (lx < 0 || lx >= cols || ly < 0 || ly >= rows) continue;
      const tz = has[ly * cols + lx];
      if (!tz) continue;
      if (tz <= outZoom[i] && outHas[i]) continue;
      // Échantillonnage bilinéaire continu sur toute la mosaïque (centre pixel = k + 0.5)
      const mx = Math.max(0, Math.min(mw - 1.0001, (fx - tx0) * tileSize - 0.5));
      const my = Math.max(0, Math.min(mh - 1.0001, (fy - ty0) * tileSize - 0.5));
      const x0 = mx | 0, y0 = my | 0;
      const wx = mx - x0, wy = my - y0;
      const o00 = (y0 * mw + x0) * 3;
      const o10 = o00 + 3;
      const o01 = o00 + mw * 3;
      const o11 = o01 + 3;
      const w00 = (1 - wx) * (1 - wy), w10 = wx * (1 - wy), w01 = (1 - wx) * wy, w11 = wx * wy;
      const rv = (buf[o00] * w00 + buf[o10] * w10 + buf[o01] * w01 + buf[o11] * w11 + 0.5) | 0;
      const gv = (buf[o00 + 1] * w00 + buf[o10 + 1] * w10 + buf[o01 + 1] * w01 + buf[o11 + 1] * w11 + 0.5) | 0;
      const bv = (buf[o00 + 2] * w00 + buf[o10 + 2] * w10 + buf[o01 + 2] * w01 + buf[o11 + 2] * w11 + 0.5) | 0;
      if (skipWhite && rv >= 251 && gv >= 251 && bv >= 251) continue;
      const o = i * 3;
      outRgb[o] = rv;
      outRgb[o + 1] = gv;
      outRgb[o + 2] = bv;
      outHas[i] = 1;
      outZoom[i] = tz;
      count++;
      if (tz > maxZ) maxZ = tz;
    }
  }
  return { count, maxZ };
}

async function fetchIgnSpotOverlay(bbox: BBox, crs: string, targetPx: number, tracker?: CacheTracker): Promise<Uint8ClampedArray | null> {
  if (crs !== 'EPSG:2154') return null;
  const spanM = Math.max(bbox[2] - bbox[0], bbox[3] - bbox[1]);
  // SPOT natif est 1,5 m/px : inutile de demander 2048 px sur 350 m (4x plus rapide)
  const sz = Math.max(256, Math.min(2048, targetPx, Math.ceil(spanM / 1.0)));
  for (const year of ['2025', '2024']) {
    const ckey = makeCacheKey('wms_spot', year, `${bbox[0].toFixed(1)},${bbox[1].toFixed(1)},${bbox[2].toFixed(1)},${bbox[3].toFixed(1)}`, sz);
    let bytes = await cacheGet(ckey, 30, tracker);
    if (!bytes) {
      const qs = new URLSearchParams({
        SERVICE: 'WMS', VERSION: '1.3.0', REQUEST: 'GetMap',
        LAYERS: `ORTHOIMAGERY.ORTHO-SAT.SPOT.${year}`, STYLES: '', CRS: crs,
        BBOX: `${bbox[0].toFixed(4)},${bbox[1].toFixed(4)},${bbox[2].toFixed(4)},${bbox[3].toFixed(4)}`,
        WIDTH: String(sz), HEIGHT: String(sz), FORMAT: 'image/jpeg',
      }).toString();
      for (let attempt = 0; attempt < 2; attempt++) {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 16000);
        try {
          const res = await fetch(`${IGN_WMS_R}?${qs}`, { mode: 'cors', credentials: 'omit', signal: ac.signal });
          clearTimeout(timer);
          if (res.ok && (res.headers.get('Content-Type') || '').toLowerCase().includes('image')) {
            bytes = new Uint8Array(await res.arrayBuffer());
            await cachePut(ckey, bytes);
            break;
          }
        } catch {
          clearTimeout(timer);
          if (attempt === 0) await new Promise((r) => setTimeout(r, 400));
        }
      }
    }
    if (bytes) {
      const decoded = await decodeTileRgba(bytes, 'image/jpeg', targetPx);
      if (decoded) return decoded;
    }
  }
  return null;
}

/**
 * Complète les zones hors-France (blanches ou nodata MNT) d'une orthophoto IGN
 * par la cascade transfrontalière, avec harmonisation colorimétrique douce et fondu sans liseré.
 */
export async function fillOrthoBorderCanvas(
  canvas: OffscreenCanvas,
  bbox: BBox,
  crs: string,
  useEsri: boolean,
  ignValidMask?: Uint8Array,
  ignW = 0,
  ignH = 0,
  tracker?: CacheTracker,
  forceFullReplace = false
): Promise<{ canvas: OffscreenCanvas; sources: string[]; filledRatio: number }> {
  const w = canvas.width;
  const h = canvas.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  const imgData = ctx.getImageData(0, 0, w, h);
  const rgba = imgData.data;

  let mask: Uint8Array;
  let ratio: number;
  if (forceFullReplace) {
    mask = new Uint8Array(w * h).fill(1);
    ratio = 1;
  } else {
    const det = detectMissingOrthoMask(rgba, w, h, ignValidMask, ignW, ignH);
    mask = det.mask;
    ratio = det.ratio;
  }
  if (ratio < 0.001) {
    return { canvas, sources: [], filledRatio: 0 };
  }

  const wgs = bboxToWgs84Bounds(bbox, crs);
  const spanM = Math.max(bbox[2] - bbox[0], bbox[3] - bbox[1]);
  const mpp = spanM / Math.max(1, Math.max(w, h));

  const outRgb = new Uint8Array(w * h * 3);
  const outHas = new Uint8Array(w * h);
  const outZoom = new Uint8Array(w * h);
  const sources: string[] = [];

  if (useEsri) {
    const z = pickZoom(wgs, mpp, 256, 10, 17, 49);
    const mosaic = await fetchTileMosaic('esri_img', ESRI_IMG, 'image/jpeg', 256, wgs, z, 10, tracker);
    if (mosaic.anyOk) {
      const lut = buildTileCoordLut(bbox, crs, z, 17);
      const r = sampleMosaicRgb(mosaic, 256, lut, w, h, outRgb, outHas, outZoom, 99, false);
      if (r.count > 0) sources.push('Esri World Imagery');
    }
  } else {
    // 1. Base Mapterhorn Imagery (z16 swissIMAGE en Suisse, z12–z13 partout ailleurs)
    const zMh = pickZoom(wgs, mpp, 512, 11, 16, 36);
    const mMh = await fetchTileMosaic('mh_img', MAPTERHORN_IMG, 'image/webp', 512, wgs, zMh, 11, tracker);
    if (mMh.anyOk) {
      const lut = buildTileCoordLut(bbox, crs, zMh, 17);
      const r = sampleMosaicRgb(mMh, 512, lut, w, h, outRgb, outHas, outZoom, 99, false);
      if (r.count > 0) sources.push(r.maxZ >= 15 ? 'Mapterhorn Imagery HD' : 'Mapterhorn Imagery');
    }

    // 2. IGN España PNOA WMTS (25 cm nord Espagne élargi +50 km, jusqu'à z17 ~0,8 m) avant SPOT
    if (wgs.minLat < 43.65 && wgs.maxLat > 40.5 && wgs.minLon < 3.6 && wgs.maxLon > -3.5 && mpp < 12) {
      const zEs = pickZoom(wgs, mpp, 256, 12, 17, 49);
      const mEs = await fetchTileMosaic('pnoa_es', PNOA_WMTS, 'image/jpeg', 256, wgs, zEs, 12, tracker);
      if (mEs.anyOk) {
        const lut = buildTileCoordLut(bbox, crs, zEs, 17);
        const r = sampleMosaicRgb(mEs, 256, lut, w, h, outRgb, outHas, outZoom, 15, true);
        if (r.count > w * h * 0.002) sources.push('IGN España PNOA');
      }
    }

    // 3. IGN SPOT 2025/2024 (1,5 m bande proche frontière : Courmayeur, Morgins, Bouillon…)
    // Appelé uniquement si des pixels manquants ne sont pas déjà couverts en HD (z>=15).
    if (crs === 'EPSG:2154' && mpp < 12) {
      let needSpot = 0;
      for (let i = 0; i < w * h; i += 16) if (mask[i] && !(outHas[i] && outZoom[i] >= 15)) needSpot++;
      if (needSpot > (w * h) / 16 * 0.01) {
        const sSz = Math.min(w, 2048);
        const spotRgba = await fetchIgnSpotOverlay(bbox, crs, sSz, tracker);
        if (spotRgba) {
          let used = 0;
          for (let r = 0; r < h; r++) {
            const sr = Math.min(sSz - 1, Math.floor((r * sSz) / h));
            for (let c = 0; c < w; c++) {
              const i = r * w + c;
              if (outHas[i] && outZoom[i] >= 15) continue;
              const sc = Math.min(sSz - 1, Math.floor((c * sSz) / w));
              const so = (sr * sSz + sc) * 4;
              const rv = spotRgba[so], gv = spotRgba[so + 1], bv = spotRgba[so + 2];
              if (rv >= 248 && gv >= 248 && bv >= 248) continue;
              const o = i * 3;
              outRgb[o] = rv;
              outRgb[o + 1] = gv;
              outRgb[o + 2] = bv;
              outHas[i] = 1;
              outZoom[i] = 14;
              used++;
            }
          }
          if (used > w * h * 0.002) sources.push('IGN SPOT 2025 (1,5 m)');
        }
      }
    }
  }

  if (sources.length === 0) {
    return { canvas, sources: [], filledRatio: 0 };
  }

  // Calcul rapide de la distance (0..6 px) côté IGN valide vers le masque manquant pour fondu & harmonisation
  const FEATHER = ratio > 0.98 ? 0 : 6;
  const distToMiss = new Uint8Array(w * h);
  if (ratio > 0.001 && ratio < 0.98) {
    distToMiss.fill(25);
    for (let i = 0; i < w * h; i++) if (mask[i]) distToMiss[i] = 0;
    for (let r = 0; r < h; r++) {
      for (let c = 0; c < w; c++) {
        const i = r * w + c;
        let d = distToMiss[i];
        if (c > 0 && distToMiss[i - 1] + 1 < d) d = distToMiss[i - 1] + 1;
        if (r > 0 && distToMiss[i - w] + 1 < d) d = distToMiss[i - w] + 1;
        distToMiss[i] = d;
      }
    }
    for (let r = h - 1; r >= 0; r--) {
      for (let c = w - 1; c >= 0; c--) {
        const i = r * w + c;
        let d = distToMiss[i];
        if (c + 1 < w && distToMiss[i + 1] + 1 < d) d = distToMiss[i + 1] + 1;
        if (r + 1 < h && distToMiss[i + w] + 1 < d) d = distToMiss[i + w] + 1;
        distToMiss[i] = d;
      }
    }
  }

  // Harmonisation colorimétrique douce (YCbCr borné) sur la bande de chevauchement côté IGN
  let gY = 1, oY = 0, oCb = 0, oCr = 0;
  if (ratio > 0.01 && ratio < 0.95) {
    let nS = 0, sYr = 0, sYs = 0, sY2r = 0, sY2s = 0, sCbr = 0, sCbs = 0, sCrr = 0, sCrs = 0;
    const stride = Math.max(1, Math.floor(Math.max(w, h) / 256));
    for (let r = 0; r < h; r += stride) {
      for (let c = 0; c < w; c += stride) {
        const i = r * w + c;
        if (mask[i] || !outHas[i] || distToMiss[i] < 4 || distToMiss[i] > 24) continue;
        const ro = i * 4, bo = i * 3;
        const rr = rgba[ro], rg = rgba[ro + 1], rb = rgba[ro + 2];
        const sr = outRgb[bo], sg = outRgb[bo + 1], sb = outRgb[bo + 2];
        const yr = 0.299 * rr + 0.587 * rg + 0.114 * rb;
        if (yr > 235 || yr < 12) continue;
        const ys = 0.299 * sr + 0.587 * sg + 0.114 * sb;
        sYr += yr; sYs += ys; sY2r += yr * yr; sY2s += ys * ys;
        sCbr += -0.1687 * rr - 0.3313 * rg + 0.5 * rb;
        sCbs += -0.1687 * sr - 0.3313 * sg + 0.5 * sb;
        sCrr += 0.5 * rr - 0.4187 * rg - 0.0813 * rb;
        sCrs += 0.5 * sr - 0.4187 * sg - 0.0813 * sb;
        nS++;
      }
    }
    if (nS >= 120) {
      const mYr = sYr / nS, mYs = sYs / nS;
      const stdR = Math.sqrt(Math.max(1, sY2r / nS - mYr * mYr));
      const stdS = Math.sqrt(Math.max(1, sY2s / nS - mYs * mYs));
      gY = Math.max(0.8, Math.min(1.25, stdR / stdS));
      oY = Math.max(-26, Math.min(26, mYr - mYs * gY));
      oCb = Math.max(-14, Math.min(14, (sCbr - sCbs) / nS));
      oCr = Math.max(-14, Math.min(14, (sCrr - sCrs) / nS));
    }
  }

  // Fusion finale (fondu côté IGN valide pour ne jamais mélanger du blanc)
  for (let i = 0; i < w * h; i++) {
    if (!outHas[i]) continue;
    let alpha = 0;
    if (mask[i]) alpha = 1;
    else if (FEATHER > 0 && distToMiss[i] > 0 && distToMiss[i] <= FEATHER) {
      alpha = (FEATHER + 1 - distToMiss[i]) / (FEATHER + 1);
    }
    if (alpha <= 0) continue;
    const bo = i * 3;
    let sr = outRgb[bo], sg = outRgb[bo + 1], sb = outRgb[bo + 2];
    if (gY !== 1 || oY !== 0 || oCb !== 0 || oCr !== 0) {
      const y = (0.299 * sr + 0.587 * sg + 0.114 * sb) * gY + oY;
      const cb = -0.1687 * sr - 0.3313 * sg + 0.5 * sb + oCb;
      const cr = 0.5 * sr - 0.4187 * sg - 0.0813 * sb + oCr;
      sr = Math.max(0, Math.min(255, y + 1.402 * cr));
      sg = Math.max(0, Math.min(255, y - 0.34414 * cb - 0.71414 * cr));
      sb = Math.max(0, Math.min(255, y + 1.772 * cb));
    }
    const ro = i * 4;
    if (alpha >= 0.999) {
      rgba[ro] = sr | 0;
      rgba[ro + 1] = sg | 0;
      rgba[ro + 2] = sb | 0;
      rgba[ro + 3] = 255;
    } else {
      const ia = 1 - alpha;
      rgba[ro] = (rgba[ro] * ia + sr * alpha + 0.5) | 0;
      rgba[ro + 1] = (rgba[ro + 1] * ia + sg * alpha + 0.5) | 0;
      rgba[ro + 2] = (rgba[ro + 2] * ia + sb * alpha + 0.5) | 0;
      rgba[ro + 3] = 255;
    }
  }

  ctx.putImageData(imgData, 0, 0);
  return { canvas, sources, filledRatio: ratio };
}

/** Géocodage international via Photon (OpenStreetMap, CORS '*'), filtré sur Europe frontalière + Guyane élargies. */
export async function photonGeocodeSearch(query: string, limit = 5): Promise<SearchResult[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  const out: SearchResult[] = [];
  const seen = new Set<string>();
  for (const bboxStr of ['-6.6,40.5,11.4,52.1', '-55.30,1.45,-50.90,6.55']) {
    const qs = new URLSearchParams({
      q,
      limit: String(limit),
      lang: 'fr',
      bbox: bboxStr,
    }).toString();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 7000);
    try {
      const res = await fetch(`${PHOTON_URL}/api/?${qs}`, { mode: 'cors', credentials: 'omit', signal: ac.signal });
      clearTimeout(timer);
      if (!res.ok) continue;
      const data = (await res.json()) as { features?: GeoJSON.Feature[] };
      for (const f of data.features || []) {
        const p = (f.properties || {}) as Record<string, string>;
        const cc = (p.countrycode || '').toUpperCase();
        if (cc === 'FR') continue; // déjà couvert par IGN Géoplateforme
        const coords = (f.geometry as GeoJSON.Point)?.coordinates;
        if (!coords || coords.length < 2) continue;
        const lon = Number(coords[0]), lat = Number(coords[1]);
        if (!findTerritoryByLatLon(lat, lon)) continue;
        const name = p.name || p.city || q;
        const ctxParts = [p.city && p.city !== name ? p.city : '', p.state || p.county || '', p.country || cc].filter(Boolean);
        const context = ctxParts.join(', ') || 'Frontière';
        const dedupKey = `${name.toLowerCase()}|${context.toLowerCase()}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        out.push({
          label: name,
          context,
          city: p.city || name,
          postcode: p.postcode || '',
          is_foreign: true,
          lon,
          lat,
        });
      }
      if (out.length > 0) break;
    } catch {
      clearTimeout(timer);
    }
  }
  return out;
}

export async function photonReverseCity(lon: number, lat: number): Promise<string | null> {
  const qs = new URLSearchParams({ lon: lon.toFixed(5), lat: lat.toFixed(5), limit: '1', lang: 'fr' }).toString();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 6000);
  try {
    const res = await fetch(`${PHOTON_URL}/reverse?${qs}`, { mode: 'cors', credentials: 'omit', signal: ac.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const feats = ((await res.json()) as { features?: GeoJSON.Feature[] }).features || [];
    if (feats.length === 0) return null;
    const p = (feats[0].properties || {}) as Record<string, string>;
    const cc = (p.countrycode || '').toUpperCase();
    const name = p.city || p.town || p.village || p.municipality || p.name || '';
    if (!name) return null;
    return cc && cc !== 'FR' ? `${name} (${cc})` : name;
  } catch {
    clearTimeout(timer);
    return null;
  }
}
