/**
 * Client HTTP direct vers la Géoplateforme IGN (data.geopf.fr, CORS '*').
 * Aucun en-tête personnalisé -> requêtes GET simples sans preflight OPTIONS.
 */

import {
  DEFAULT_TERRITORY,
  findTerritoryByLatLon,
  getTerritoryByIdu,
  type Territory,
} from '../territories';
import type { ParcelInfo, SearchResult } from '../types';
import { fetchBorderElevGrid, photonGeocodeSearch, photonReverseCity, probeBorderElevation } from './borderSources';
import { cacheGet, cachePut, type CacheTracker, makeCacheKey } from './cache';
import {
  type BBox,
  boxPoly,
  distPointToMultiPoly,
  geojsonToMultiPoly,
  geomProjToWgs84,
  multiPolyArea,
  multiPolyBBox,
  multiPolyCentroid,
  multiPolyToGeojson,
  pointInMultiPoly,
  projToWgs84,
  wgs84ToProj,
} from './geo2d';

const WMS_R_URL = 'https://data.geopf.fr/wms-r/wms';
const WFS_URL = 'https://data.geopf.fr/wfs/ows';
const GEOCODE_URL = 'https://data.geopf.fr/geocodage/search';
const REVERSE_URL = 'https://data.geopf.fr/geocodage/reverse';

function lidarLayer(t: Territory, kind: 'MNT' | 'MNS' | 'MNH'): string {
  return `IGNF_LIDAR-HD_${kind}_ELEVATION.ELEVATIONGRIDCOVERAGE.${t.lidarSuffix}`;
}
const LAYER_RGE_MNT = 'ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES';
const LAYER_CORREL_MNS = 'ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES.MNS';
const LAYER_ORTHO_HR = 'HR.ORTHOIMAGERY.ORTHOPHOTOS';
const LAYER_PARCELLE = 'CADASTRALPARCELS.PARCELLAIRE_EXPRESS:parcelle';
const LAYER_BATIMENT = 'BDTOPO_V3:batiment';
const LAYER_ROUTE = 'BDTOPO_V3:troncon_de_route';
const LAYER_EAU = 'BDTOPO_V3:troncon_hydrographique';

export interface FloatGrid {
  data: Float32Array;
  w: number;
  h: number;
}

export interface MaskGrid {
  data: Uint8Array;
  w: number;
  h: number;
}

function bboxKey(b: BBox): string {
  return `${b[0].toFixed(2)},${b[1].toFixed(2)},${b[2].toFixed(2)},${b[3].toFixed(2)}`;
}

async function httpGetBytes(url: string, timeoutMs = 55000, retries = 3): Promise<{ bytes: Uint8Array; ct: string }> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < retries; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(url, { mode: 'cors', credentials: 'omit', signal: ac.signal });
      clearTimeout(timer);
      if (!res.ok) {
        if ((res.status === 429 || res.status >= 500) && attempt < retries - 1) {
          await new Promise((r) => setTimeout(r, 700 * 2 ** attempt));
          continue;
        }
        throw new Error(`HTTP ${res.status} (${url.slice(0, 60)})`);
      }
      const ct = res.headers.get('Content-Type') || '';
      const buf = await res.arrayBuffer();
      return { bytes: new Uint8Array(buf), ct };
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt < retries - 1) {
        await new Promise((r) => setTimeout(r, 700 * 2 ** attempt));
        continue;
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

function qs(params: Record<string, string>): string {
  return new URLSearchParams(params).toString();
}

export async function geocodeSearch(query: string, limit = 6): Promise<SearchResult[]> {
  const q = query.trim();
  if (!q) return [];
  const pIgn = httpGetBytes(`${GEOCODE_URL}?${qs({ q, limit: String(limit), autocomplete: '1' })}`, 12000, 2)
    .then(({ bytes }) => {
      const data = JSON.parse(new TextDecoder().decode(bytes)) as { features?: GeoJSON.Feature[] };
      return (data.features || []).map((f) => {
        const p = (f.properties || {}) as Record<string, unknown>;
        const coords = (f.geometry as GeoJSON.Point)?.coordinates || [0, 0];
        return {
          label: String(p.label || p.name || q),
          context: String(p.context || ''),
          city: String(p.city || ''),
          postcode: String(p.postcode || ''),
          is_foreign: false,
          score: Number(p.score ?? 0.5),
          ftype: String(p.type || ''),
          lon: Number(coords[0]),
          lat: Number(coords[1]),
        };
      });
    })
    .catch(() => []);
  const pPhoton = q.length >= 3 ? photonGeocodeSearch(q, 4) : Promise.resolve([]);
  const [ignRes, phRes] = await Promise.all([pIgn, pPhoton]);

  // Si la requête correspond exactement à une commune/station étrangère (ex. "Zermatt", "Courmayeur")
  // et que l'IGN ne trouve pas de commune française homonyme exacte, placer le résultat étranger en tête.
  const qLow = q.toLowerCase();
  const ignHasExactCity = ignRes.some((r) => (r.ftype === 'municipality' || r.ftype === 'locality') && r.label.toLowerCase() === qLow);
  const phExact = phRes.filter((r) => r.label.toLowerCase() === qLow);
  const phRest = phRes.filter((r) => r.label.toLowerCase() !== qLow);
  const ignClean: SearchResult[] = ignRes.map(({ score: _s, ftype: _t, ...rest }) => rest);

  const combined = ignHasExactCity
    ? [...ignClean.slice(0, 4), ...phExact, ...phRest]
    : [...phExact, ...ignClean.slice(0, 4), ...phRest];
  return combined.slice(0, Math.max(limit, 7));
}

export async function reverseGeocodeCity(lon: number, lat: number): Promise<string> {
  try {
    const { bytes } = await httpGetBytes(
      `${REVERSE_URL}?${qs({ lon: lon.toFixed(5), lat: lat.toFixed(5), limit: '1' })}`,
      8000,
      1
    );
    const feats = (JSON.parse(new TextDecoder().decode(bytes)) as { features?: GeoJSON.Feature[] }).features || [];
    if (feats.length > 0) {
      const p = (feats[0].properties || {}) as Record<string, string>;
      return String(p.city || p.municipality || p.label || 'Secteur libre');
    }
  } catch {
    // ignore
  }
  return (await photonReverseCity(lon, lat)) ?? 'Secteur libre';
}

function formatParcelFeature(feat: GeoJSON.Feature, territory: Territory): ParcelInfo {
  const props = (feat.properties || {}) as Record<string, unknown>;
  const mp = geojsonToMultiPoly(feat.geometry, 0.01);
  const geomProj = multiPolyToGeojson(mp.length > 0 ? mp : [boxPoly(0, 0, 1, 1)]);
  const geomWgs = geomProjToWgs84(geomProj, territory.crs);
  const [ce, cn] = multiPolyCentroid(mp);
  const [lon, lat] = projToWgs84(ce, cn, territory.crs);
  const [x0, y0, x1, y1] = multiPolyBBox(mp);
  const areaGeom = multiPolyArea(mp);
  const contRaw = Number(props.contenance);
  const areaM2 = Number.isFinite(contRaw) && contRaw > 0 ? Math.round(contRaw * 10) / 10 : Math.round(areaGeom * 10) / 10;
  const section = String(props.section ?? '').trim();
  const numero = String(props.numero ?? '').trim();
  const idu = String(props.idu ?? '');
  return {
    idu,
    section,
    numero,
    label: `${section} ${numero}`.trim() || idu,
    nom_com: String(props.nom_com ?? ''),
    code_insee: String(props.code_insee ?? ''),
    code_dep: String(props.code_dep ?? ''),
    territory_id: territory.id,
    territory_name: territory.name,
    crs: territory.crs,
    crs_short: territory.crsShort,
    vertical_crs: territory.verticalCrs,
    is_free_zone: false,
    contenance: areaM2,
    area_geom_m2: Math.round(areaGeom * 10) / 10,
    span_m: Math.round(Math.max(x1 - x0, y1 - y0) * 10) / 10,
    centroid_l93: [Math.round(ce * 1000) / 1000, Math.round(cn * 1000) / 1000],
    centroid_wgs84: [Math.round(lon * 1e6) / 1e6, Math.round(lat * 1e6) / 1e6],
    geometry_l93: geomProj,
    geometry_wgs84: geomWgs,
  };
}

export async function fetchParcelByIdu(idu: string): Promise<ParcelInfo | null> {
  const clean = idu.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (clean.length < 10) return null;
  const territory = getTerritoryByIdu(clean);
  if (!territory.hasCadastre) return null;
  const url = `${WFS_URL}?${qs({
    SERVICE: 'WFS',
    VERSION: '2.0.0',
    REQUEST: 'GetFeature',
    TYPENAMES: LAYER_PARCELLE,
    OUTPUTFORMAT: 'application/json',
    SRSNAME: territory.crs,
    CQL_FILTER: `idu='${clean}'`,
    COUNT: '2',
  })}`;
  const { bytes } = await httpGetBytes(url, 15000, 2);
  const feats = (JSON.parse(new TextDecoder().decode(bytes)) as { features?: GeoJSON.Feature[] }).features || [];
  if (feats.length === 0) return null;
  const p = formatParcelFeature(feats[0], territory);
  return { ...p, ...(await probePointInfo(p.centroid_l93[0], p.centroid_l93[1], territory)) };
}

export async function fetchParcelByPoint(lon: number, lat: number): Promise<ParcelInfo | null> {
  const territory = findTerritoryByLatLon(lat, lon) ?? DEFAULT_TERRITORY;
  if (!territory.hasCadastre) return null;
  const [e, n] = wgs84ToProj(lon, lat, territory.crs);
  const pad = 8;
  const url = `${WFS_URL}?${qs({
    SERVICE: 'WFS',
    VERSION: '2.0.0',
    REQUEST: 'GetFeature',
    TYPENAMES: LAYER_PARCELLE,
    OUTPUTFORMAT: 'application/json',
    SRSNAME: territory.crs,
    BBOX: `${e - pad},${n - pad},${e + pad},${n + pad},${territory.crs}`,
    COUNT: '20',
  })}`;
  const { bytes } = await httpGetBytes(url, 15000, 2);
  const feats = (JSON.parse(new TextDecoder().decode(bytes)) as { features?: GeoJSON.Feature[] }).features || [];
  let best: GeoJSON.Feature | null = null;
  let bestDist = Infinity;
  for (const f of feats) {
    const mp = geojsonToMultiPoly(f.geometry, 0.01);
    if (mp.length === 0) continue;
    if (pointInMultiPoly(e, n, mp)) {
      const p = formatParcelFeature(f, territory);
      return { ...p, ...(await probePointInfo(p.centroid_l93[0], p.centroid_l93[1], territory)) };
    }
    const d = distPointToMultiPoly(e, n, mp);
    if (d < bestDist && d < 3) {
      bestDist = d;
      best = f;
    }
  }
  if (!best) return null;
  const p = formatParcelFeature(best, territory);
  return { ...p, ...(await probePointInfo(p.centroid_l93[0], p.centroid_l93[1], territory)) };
}

async function buildFreeZone(
  e0: number,
  n0: number,
  e1: number,
  n1: number,
  prefix: string,
  territory: Territory
): Promise<ParcelInfo> {
  const poly = boxPoly(e0, n0, e1, n1);
  const geomProj = multiPolyToGeojson([poly]);
  const geomWgs = geomProjToWgs84(geomProj, territory.crs);
  const ce = 0.5 * (e0 + e1);
  const cn = 0.5 * (n0 + n1);
  const [lon, lat] = projToWgs84(ce, cn, territory.crs);
  const w = Math.max(1, e1 - e0);
  const h = Math.max(1, n1 - n0);
  const [city, info] = await Promise.all([reverseGeocodeCity(lon, lat), probePointInfo(ce, cn, territory)]);
  return {
    idu: `ZONE-${territory.code}-${Math.round(ce)}-${Math.round(cn)}`,
    section: 'LIBRE',
    numero: `${Math.round(w)}x${Math.round(h)}`,
    label: `${prefix} ${Math.round(w)}×${Math.round(h)} m`,
    nom_com: city,
    code_insee: '',
    code_dep: territory.code,
    territory_id: territory.id,
    territory_name: territory.name,
    crs: territory.crs,
    crs_short: territory.crsShort,
    vertical_crs: territory.verticalCrs,
    is_free_zone: true,
    contenance: Math.round(w * h * 10) / 10,
    area_geom_m2: Math.round(w * h * 10) / 10,
    span_m: Math.round(Math.max(w, h) * 10) / 10,
    centroid_l93: [Math.round(ce * 1000) / 1000, Math.round(cn * 1000) / 1000],
    centroid_wgs84: [Math.round(lon * 1e6) / 1e6, Math.round(lat * 1e6) / 1e6],
    geometry_l93: geomProj,
    geometry_wgs84: geomWgs,
    ...info,
  };
}

export async function makeSquareFreeZone(lon: number, lat: number, sizeM = 40): Promise<ParcelInfo> {
  const territory = findTerritoryByLatLon(lat, lon) ?? DEFAULT_TERRITORY;
  const [e, n] = wgs84ToProj(lon, lat, territory.crs);
  const hs = Math.max(10, Math.min(600, sizeM)) * 0.5;
  return buildFreeZone(e - hs, n - hs, e + hs, n + hs, 'Zone', territory);
}

export async function makeRectFreeZone(lat1: number, lon1: number, lat2: number, lon2: number): Promise<ParcelInfo> {
  const territory = findTerritoryByLatLon(0.5 * (lat1 + lat2), 0.5 * (lon1 + lon2)) ?? DEFAULT_TERRITORY;
  const [e1, n1] = wgs84ToProj(lon1, lat1, territory.crs);
  const [e2, n2] = wgs84ToProj(lon2, lat2, territory.crs);
  let emin = Math.min(e1, e2), emax = Math.max(e1, e2);
  let nmin = Math.min(n1, n2), nmax = Math.max(n1, n2);
  if (emax - emin < 8) { const m = 0.5 * (emin + emax); emin = m - 10; emax = m + 10; }
  if (nmax - nmin < 8) { const m = 0.5 * (nmin + nmax); nmin = m - 10; nmax = m + 10; }
  return buildFreeZone(emin, nmin, emax, nmax, 'Rect.', territory);
}

function validElevMask(arr: Float32Array, w = 0, h = 0, isIsland = false): { mask: Uint8Array; count: number } {
  const mask = new Uint8Array(arr.length);
  const minZ = isIsland ? -3 : -15;
  let count = 0;
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (Number.isFinite(v) && v >= minZ && v < 6000) { mask[i] = 1; count++; }
  }
  // Sur les îles, rejette aussi les pixels négatifs isolés collés à du nodata marin (-99999) interpolé bilinéairement
  if (isIsland && w > 0 && h > 0 && count > 0 && count < arr.length) {
    for (let r = 0; r < h; r++) {
      for (let c = 0; c < w; c++) {
        const i = r * w + c;
        if (!mask[i] || arr[i] >= 0) continue;
        const nearDeep =
          (c > 0 && arr[i - 1] < -100) ||
          (c + 1 < w && arr[i + 1] < -100) ||
          (r > 0 && arr[i - w] < -100) ||
          (r + 1 < h && arr[i + w] < -100);
        if (nearDeep) { mask[i] = 0; count--; }
      }
    }
  }
  return { mask, count };
}

function medianOf(vals: number[]): number {
  if (vals.length === 0) return 0;
  vals.sort((a, b) => a - b);
  const m = vals.length >> 1;
  return vals.length % 2 === 1 ? vals[m] : 0.5 * (vals[m - 1] + vals[m]);
}

export async function fetchWmsElevationGrid(
  layer: string,
  bbox: BBox,
  w: number,
  h: number,
  timeoutMs = 55000,
  useCache = true,
  tracker?: CacheTracker,
  crs = 'EPSG:2154'
): Promise<Float32Array> {
  const expected = w * h * 4;
  const ckey = useCache ? makeCacheKey('wms_bil', layer, crs, bboxKey(bbox), w, h) : '';
  if (useCache) {
    const cached = await cacheGet(ckey, 30, tracker);
    if (cached && cached.byteLength === expected) {
      return new Float32Array(cached.buffer, cached.byteOffset, w * h).slice();
    }
  }
  const url = `${WMS_R_URL}?${qs({
    SERVICE: 'WMS',
    VERSION: '1.3.0',
    REQUEST: 'GetMap',
    LAYERS: layer,
    STYLES: '',
    CRS: crs,
    BBOX: `${bbox[0].toFixed(6)},${bbox[1].toFixed(6)},${bbox[2].toFixed(6)},${bbox[3].toFixed(6)}`,
    WIDTH: String(w),
    HEIGHT: String(h),
    FORMAT: 'image/x-bil;bits=32',
  })}`;
  const { bytes, ct } = await httpGetBytes(url, timeoutMs, 3);
  if (bytes.byteLength !== expected) {
    throw new Error(`WMS-R ${layer} : ${bytes.byteLength} octets reçus (attendu ${expected}, ${ct})`);
  }
  if (useCache) await cachePut(ckey, bytes);
  // Little-endian float32 (standard x86/ARM)
  const out = new Float32Array(w * h);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < out.length; i++) out[i] = dv.getFloat32(i * 4, true);
  return out;
}

export async function probePointInfo(
  e: number,
  n: number,
  territory: Territory = DEFAULT_TERRITORY
): Promise<{ lidar_hd: boolean; source: string; elevation_m: number | null }> {
  let hasLidar = false;
  let elev: number | null = null;
  const minZ = territory.isIsland ? -3 : -15;
  try {
    const arr = await fetchWmsElevationGrid(lidarLayer(territory, 'MNT'), [e - 2, n - 2, e + 2, n + 2], 4, 4, 10000, false, undefined, territory.crs);
    const vals: number[] = [];
    for (let i = 0; i < arr.length; i++) if (Number.isFinite(arr[i]) && arr[i] >= minZ && arr[i] < 6000) vals.push(arr[i]);
    if (vals.length >= 4) { hasLidar = true; elev = medianOf(vals); }
  } catch { /* ignore */ }

  if (elev === null) {
    try {
      const arr = await fetchWmsElevationGrid(LAYER_RGE_MNT, [e - 3, n - 3, e + 3, n + 3], 4, 4, 10000, false, undefined, territory.crs);
      const vals: number[] = [];
      for (let i = 0; i < arr.length; i++) if (Number.isFinite(arr[i]) && arr[i] >= minZ && arr[i] < 6000) vals.push(arr[i]);
      if (vals.length > 0) elev = medianOf(vals);
    } catch { /* ignore */ }
  }
  if (elev === null && territory.hasBorders && !territory.isIsland) {
    try {
      const [lon, lat] = projToWgs84(e, n, territory.crs);
      const b = await probeBorderElevation(lon, lat);
      if (b) {
        return { lidar_hd: false, source: b.source, elevation_m: b.elevation_m };
      }
    } catch { /* ignore */ }
  }
  return {
    lidar_hd: hasLidar,
    source: hasLidar ? 'LiDAR HD (50 cm)' : 'RGE ALTI (1 m)',
    elevation_m: elev !== null ? Math.round(elev * 10) / 10 : null,
  };
}

/** Remplit les pixels invalides par propagation Chamfer 2 passes du plus proche voisin valide. */
export function fillNodataNearest(arr: Float32Array, valid: Uint8Array, w: number, h: number): Float32Array {
  const n = w * h;
  let allValid = true;
  let anyValid = false;
  for (let i = 0; i < n; i++) {
    if (valid[i]) anyValid = true;
    else allValid = false;
  }
  if (allValid) return arr.slice();
  if (!anyValid) return new Float32Array(n);

  const INF = 1e9;
  const dist = new Float32Array(n);
  const src = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    if (valid[i]) { dist[i] = 0; src[i] = i; }
    else { dist[i] = INF; src[i] = -1; }
  }
  const D1 = 1.0, D2 = 1.4142135;
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      const i = r * w + c;
      let d = dist[i];
      if (c > 0 && dist[i - 1] + D1 < d) { d = dist[i - 1] + D1; src[i] = src[i - 1]; }
      if (r > 0) {
        const up = i - w;
        if (dist[up] + D1 < d) { d = dist[up] + D1; src[i] = src[up]; }
        if (c > 0 && dist[up - 1] + D2 < d) { d = dist[up - 1] + D2; src[i] = src[up - 1]; }
        if (c + 1 < w && dist[up + 1] + D2 < d) { d = dist[up + 1] + D2; src[i] = src[up + 1]; }
      }
      dist[i] = d;
    }
  }
  for (let r = h - 1; r >= 0; r--) {
    for (let c = w - 1; c >= 0; c--) {
      const i = r * w + c;
      let d = dist[i];
      if (c + 1 < w && dist[i + 1] + D1 < d) { d = dist[i + 1] + D1; src[i] = src[i + 1]; }
      if (r + 1 < h) {
        const dn = i + w;
        if (dist[dn] + D1 < d) { d = dist[dn] + D1; src[i] = src[dn]; }
        if (c > 0 && dist[dn - 1] + D2 < d) { d = dist[dn - 1] + D2; src[i] = src[dn - 1]; }
        if (c + 1 < w && dist[dn + 1] + D2 < d) { d = dist[dn + 1] + D2; src[i] = src[dn + 1]; }
      }
      dist[i] = d;
    }
  }
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = src[i] >= 0 ? arr[src[i]] : 0;
  return out;
}

/**
 * Remplit les pixels invalides en distinguant l'océan (nodata connecté au bord de la grille
 * sur une île ou à proximité d'un rivage < 20 m -> ramené doucement à 0 m) des trous
 * intérieurs et des frontières montagneuses (plus proche voisin valide).
 */
export function fillNodataCoastal(
  arr: Float32Array,
  valid: Uint8Array,
  w: number,
  h: number,
  isIsland: boolean
): Float32Array {
  const n = w * h;
  let allValid = true;
  let anyValid = false;
  for (let i = 0; i < n; i++) {
    if (valid[i]) anyValid = true;
    else allValid = false;
  }
  if (allValid) return arr.slice();
  if (!anyValid) return new Float32Array(n);

  const INF = 1e9;
  const dist = new Float32Array(n);
  const src = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    if (valid[i]) { dist[i] = 0; src[i] = i; }
    else { dist[i] = INF; src[i] = -1; }
  }
  const D1 = 1.0, D2 = 1.4142135;
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      const i = r * w + c;
      let d = dist[i];
      if (c > 0 && dist[i - 1] + D1 < d) { d = dist[i - 1] + D1; src[i] = src[i - 1]; }
      if (r > 0) {
        const up = i - w;
        if (dist[up] + D1 < d) { d = dist[up] + D1; src[i] = src[up]; }
        if (c > 0 && dist[up - 1] + D2 < d) { d = dist[up - 1] + D2; src[i] = src[up - 1]; }
        if (c + 1 < w && dist[up + 1] + D2 < d) { d = dist[up + 1] + D2; src[i] = src[up + 1]; }
      }
      dist[i] = d;
    }
  }
  for (let r = h - 1; r >= 0; r--) {
    for (let c = w - 1; c >= 0; c--) {
      const i = r * w + c;
      let d = dist[i];
      if (c + 1 < w && dist[i + 1] + D1 < d) { d = dist[i + 1] + D1; src[i] = src[i + 1]; }
      if (r + 1 < h) {
        const dn = i + w;
        if (dist[dn] + D1 < d) { d = dist[dn] + D1; src[i] = src[dn]; }
        if (c > 0 && dist[dn - 1] + D2 < d) { d = dist[dn - 1] + D2; src[i] = src[dn - 1]; }
        if (c + 1 < w && dist[dn + 1] + D2 < d) { d = dist[dn + 1] + D2; src[i] = src[dn + 1]; }
      }
      dist[i] = d;
    }
  }

  // BFS 4-connexe depuis les bords de la grille pour repérer le nodata océanique
  const borderInv = new Uint8Array(n);
  const queue = new Int32Array(n);
  let qh = 0, qt = 0;
  const push = (idx: number) => {
    if (!valid[idx] && !borderInv[idx]) {
      borderInv[idx] = 1;
      queue[qt++] = idx;
    }
  };
  for (let c = 0; c < w; c++) { push(c); push((h - 1) * w + c); }
  for (let r = 1; r < h - 1; r++) { push(r * w); push(r * w + w - 1); }
  while (qh < qt) {
    const cur = queue[qh++];
    const r = (cur / w) | 0;
    const c = cur - r * w;
    if (c > 0) push(cur - 1);
    if (c + 1 < w) push(cur + 1);
    if (r > 0) push(cur - w);
    if (r + 1 < h) push(cur + w);
  }

  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (valid[i]) {
      out[i] = arr[i];
      continue;
    }
    const nv = src[i] >= 0 ? arr[src[i]] : 0;
    if (borderInv[i] && (isIsland || nv < 20)) {
      const t = Math.max(0, 1 - dist[i] / 2.2);
      out[i] = Math.max(0, nv) * t;
    } else {
      out[i] = nv;
    }
  }
  return out;
}

function distanceFromZero(mask: Uint8Array, w: number, h: number): Float32Array {
  const n = w * h;
  const dist = new Float32Array(n);
  for (let i = 0; i < n; i++) dist[i] = mask[i] ? 1e6 : 0;
  const D1 = 1.0, D2 = 1.4142135;
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      const i = r * w + c;
      let d = dist[i];
      if (c > 0 && dist[i - 1] + D1 < d) d = dist[i - 1] + D1;
      if (r > 0) {
        const up = i - w;
        if (dist[up] + D1 < d) d = dist[up] + D1;
        if (c > 0 && dist[up - 1] + D2 < d) d = dist[up - 1] + D2;
        if (c + 1 < w && dist[up + 1] + D2 < d) d = dist[up + 1] + D2;
      }
      dist[i] = d;
    }
  }
  for (let r = h - 1; r >= 0; r--) {
    for (let c = w - 1; c >= 0; c--) {
      const i = r * w + c;
      let d = dist[i];
      if (c + 1 < w && dist[i + 1] + D1 < d) d = dist[i + 1] + D1;
      if (r + 1 < h) {
        const dn = i + w;
        if (dist[dn] + D1 < d) d = dist[dn] + D1;
        if (c > 0 && dist[dn - 1] + D2 < d) d = dist[dn - 1] + D2;
        if (c + 1 < w && dist[dn + 1] + D2 < d) d = dist[dn + 1] + D2;
      }
      dist[i] = d;
    }
  }
  return dist;
}

export async function fetchMntWithFallback(
  bbox: BBox,
  w: number,
  h: number,
  preferLidar: boolean,
  tracker?: CacheTracker,
  territory: Territory = DEFAULT_TERRITORY,
  allowBorder = true
): Promise<{
  grid: Float32Array;
  source: string;
  lidarRatio: number;
  ignValid: Uint8Array;
  ignValidRatio: number;
  borderSource: string | null;
}> {
  const n = w * h;
  let lidarArr: Float32Array | null = null;
  let lidarValid: Uint8Array | null = null;
  let lidarRatio = 0;

  if (preferLidar) {
    try {
      lidarArr = await fetchWmsElevationGrid(lidarLayer(territory, 'MNT'), bbox, w, h, 55000, true, tracker, territory.crs);
      const vm = validElevMask(lidarArr, w, h, territory.isIsland);
      lidarValid = vm.mask;
      lidarRatio = vm.count / n;
      if (lidarRatio >= 0.995) {
        return {
          grid: fillNodataCoastal(lidarArr, lidarValid, w, h, territory.isIsland),
          source: 'IGN LiDAR HD MNT (50 cm)',
          lidarRatio,
          ignValid: lidarValid,
          ignValidRatio: lidarRatio,
          borderSource: null,
        };
      }
    } catch {
      lidarArr = null;
      lidarRatio = 0;
    }
  }

  let rgeArr: Float32Array | null = null;
  let rgeMask: Uint8Array = new Uint8Array(n);
  let rgeCount = 0;
  try {
    rgeArr = await fetchWmsElevationGrid(LAYER_RGE_MNT, bbox, w, h, 60000, true, tracker, territory.crs);
    const rgeVm = validElevMask(rgeArr, w, h, territory.isIsland);
    rgeMask = rgeVm.mask;
    rgeCount = rgeVm.count;
  } catch {
    if (!territory.hasBorders || !allowBorder) {
      throw new Error('Impossible de télécharger le MNT IGN RGE ALTI.');
    }
  }

  // Union des pixels IGN valides (LiDAR HD ou RGE ALTI)
  const ignValid = new Uint8Array(n);
  let ignCount = 0;
  for (let i = 0; i < n; i++) {
    if ((lidarValid && lidarValid[i]) || rgeMask[i]) {
      ignValid[i] = 1;
      ignCount++;
    }
  }
  const ignValidRatio = ignCount / n;

  // Fusion IGN (LiDAR HD + RGE ALTI)
  let ignBase: Float32Array;
  let baseSource: string;
  if (rgeArr && rgeCount > 0) {
    const rgeFilled = fillNodataCoastal(rgeArr, rgeMask, w, h, territory.isIsland);
    if (lidarArr && lidarValid && lidarRatio >= 0.05) {
      const diffs: number[] = [];
      for (let i = 0; i < n; i++) if (lidarValid[i] && rgeMask[i]) diffs.push(lidarArr[i] - rgeArr[i]);
      const bias = diffs.length > 0 ? medianOf(diffs) : 0;
      if (Math.abs(bias) < 5) {
        for (let i = 0; i < n; i++) if (rgeMask[i] || rgeFilled[i] > 0.5) rgeFilled[i] += bias;
      }
      const dIn = distanceFromZero(lidarValid, w, h);
      ignBase = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const wt = Math.min(1, dIn[i] / 4);
        const lv = lidarValid[i] ? lidarArr[i] : rgeFilled[i];
        ignBase[i] = lv * wt + rgeFilled[i] * (1 - wt);
      }
      baseSource = `IGN LiDAR HD (${Math.round(lidarRatio * 100)}%) + RGE ALTI 1 m`;
    } else {
      ignBase = rgeFilled;
      baseSource = 'IGN RGE ALTI (1 m)';
    }
  } else {
    ignBase = new Float32Array(n);
    baseSource = 'IGN (hors couverture)';
  }

  // Comblement transfrontalier (Mapterhorn Terrain / AWS) si couverture IGN incomplète
  // Jamais activé sur les îles (évite toute bathymétrie marine).
  let borderSource: string | null = null;
  if (allowBorder && territory.hasBorders && !territory.isIsland && ignValidRatio < 0.995) {
    const border = await fetchBorderElevGrid(bbox, w, h, territory.crs, tracker);
    if (border && border.count > 0) {
      borderSource = border.source;
      if (ignValidRatio < 0.005) {
        const filled = fillNodataCoastal(border.grid, border.valid, w, h, false);
        return { grid: filled, source: border.source, lidarRatio: 0, ignValid, ignValidRatio: 0, borderSource };
      }
      // Recalage du biais vertical médian IGN <-> Mapterhorn sur la zone de chevauchement
      const diffs: number[] = [];
      const stride = Math.max(1, Math.floor(n / 12000));
      for (let i = 0; i < n; i += stride) {
        if (ignValid[i] && border.valid[i] && ignBase[i] > 2) diffs.push(ignBase[i] - border.grid[i]);
      }
      const bias = diffs.length >= 20 ? medianOf(diffs) : 0;
      const bAdj = border.grid.slice();
      if (Math.abs(bias) < 15) {
        for (let i = 0; i < n; i++) if (border.valid[i] && bAdj[i] > 1) bAdj[i] += bias;
      }
      // Fondu progressif sur ~10 px côté IGN valide vers le relief frontalier
      const dIn = distanceFromZero(ignValid, w, h);
      const merged = new Float32Array(n);
      const combinedValid = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        if (!ignValid[i] && !border.valid[i]) {
          merged[i] = ignBase[i];
          continue;
        }
        combinedValid[i] = 1;
        if (ignValid[i] && border.valid[i]) {
          const wt = Math.min(1, dIn[i] / 10);
          merged[i] = ignBase[i] * wt + bAdj[i] * (1 - wt);
        } else if (ignValid[i]) {
          merged[i] = ignBase[i];
        } else {
          merged[i] = bAdj[i];
        }
      }
      const finalGrid = fillNodataCoastal(merged, combinedValid, w, h, false);
      return {
        grid: finalGrid,
        source: `${baseSource} + ${border.source}`,
        lidarRatio: lidarRatio >= 0.05 ? lidarRatio : 0,
        ignValid,
        ignValidRatio,
        borderSource,
      };
    }
  }

  return { grid: ignBase, source: baseSource, lidarRatio: lidarRatio >= 0.05 ? lidarRatio : 0, ignValid, ignValidRatio, borderSource };
}

export async function fetchMnsWithFallback(
  bbox: BBox,
  w: number,
  h: number,
  tracker?: CacheTracker,
  territory: Territory = DEFAULT_TERRITORY
): Promise<{ grid: Float32Array | null; valid: Uint8Array | null; source: string }> {
  const candidates: [string, string][] = [
    [lidarLayer(territory, 'MNS'), 'IGN LiDAR HD MNS (50 cm)'],
    [LAYER_CORREL_MNS, 'IGN MNS Corrélation'],
  ];
  for (const [layer, label] of candidates) {
    try {
      const arr = await fetchWmsElevationGrid(layer, bbox, w, h, 55000, true, tracker, territory.crs);
      const vm = validElevMask(arr, w, h, territory.isIsland);
      if (vm.count / (w * h) >= 0.25) return { grid: arr, valid: vm.mask, source: label };
    } catch { /* next */ }
  }
  return { grid: null, valid: null, source: 'Aucun MNS disponible (repli BD TOPO)' };
}

export async function fetchMnhLidar(
  bbox: BBox,
  w: number,
  h: number,
  tracker?: CacheTracker,
  territory: Territory = DEFAULT_TERRITORY
): Promise<{ grid: Float32Array | null; valid: Uint8Array | null }> {
  try {
    const arr = await fetchWmsElevationGrid(lidarLayer(territory, 'MNH'), bbox, w, h, 55000, true, tracker, territory.crs);
    const valid = new Uint8Array(arr.length);
    const out = new Float32Array(arr.length);
    let cnt = 0;
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i];
      if (Number.isFinite(v) && v >= -2 && v <= 120) {
        valid[i] = 1;
        out[i] = Math.max(0, Math.min(120, v));
        cnt++;
      }
    }
    if (cnt / (w * h) >= 0.2) return { grid: out, valid };
  } catch { /* ignore */ }
  return { grid: null, valid: null };
}

async function fetchOrthoSingleBytes(
  bbox: BBox,
  w: number,
  h: number,
  tracker?: CacheTracker,
  crs = 'EPSG:2154'
): Promise<Uint8Array> {
  const ckey = makeCacheKey('wms_ortho', LAYER_ORTHO_HR, crs, bboxKey(bbox), w, h);
  const cached = await cacheGet(ckey, 30, tracker);
  if (cached) return cached;
  const url = `${WMS_R_URL}?${qs({
    SERVICE: 'WMS',
    VERSION: '1.3.0',
    REQUEST: 'GetMap',
    LAYERS: LAYER_ORTHO_HR,
    STYLES: '',
    CRS: crs,
    BBOX: `${bbox[0].toFixed(6)},${bbox[1].toFixed(6)},${bbox[2].toFixed(6)},${bbox[3].toFixed(6)}`,
    WIDTH: String(w),
    HEIGHT: String(h),
    FORMAT: 'image/jpeg',
  })}`;
  const { bytes, ct } = await httpGetBytes(url, 65000, 3);
  if (!ct.toLowerCase().includes('image')) {
    throw new Error(`WMS-R Ortho erreur (${ct})`);
  }
  await cachePut(ckey, bytes);
  return bytes;
}

export async function fetchOrthoCanvas(
  bbox: BBox,
  sizePx: number,
  tracker?: CacheTracker,
  crs = 'EPSG:2154'
): Promise<OffscreenCanvas> {
  const clamped = Math.max(256, Math.min(6144, Math.round(sizePx)));
  if (clamped <= 3072) {
    const raw = await fetchOrthoSingleBytes(bbox, clamped, clamped, tracker, crs);
    const bmp = await createImageBitmap(new Blob([raw.slice().buffer], { type: 'image/jpeg' }));
    const canvas = new OffscreenCanvas(clamped, clamped);
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(bmp, 0, 0, clamped, clamped);
    bmp.close();
    return canvas;
  }

  // Tuilage 2×2 parallèle pour 4K (4×2048) et 6K (4×3072)
  const half = Math.floor(clamped / 2);
  const [e0, n0, e1, n1] = bbox;
  const em = 0.5 * (e0 + e1);
  const nm = 0.5 * (n0 + n1);
  const tiles: [BBox, number, number][] = [
    [[e0, nm, em, n1], 0, 0],
    [[em, nm, e1, n1], half, 0],
    [[e0, n0, em, nm], 0, half],
    [[em, n0, e1, nm], half, half],
  ];
  const raws = await Promise.all(tiles.map(([tb]) => fetchOrthoSingleBytes(tb, half, half, tracker, crs)));
  const canvas = new OffscreenCanvas(clamped, clamped);
  const ctx = canvas.getContext('2d')!;
  const scale = clamped / (half * 2);
  for (let i = 0; i < tiles.length; i++) {
    const bmp = await createImageBitmap(new Blob([raws[i].slice().buffer], { type: 'image/jpeg' }));
    ctx.drawImage(bmp, tiles[i][1] * scale, tiles[i][2] * scale, half * scale, half * scale);
    bmp.close();
  }
  return canvas;
}

async function fetchWfsPaged(
  typename: string,
  bbox: BBox,
  maxFeatures: number,
  pageSize = 500,
  tracker?: CacheTracker,
  crs = 'EPSG:2154'
): Promise<GeoJSON.Feature[]> {
  const ckey = makeCacheKey('wfs_json', typename, crs, bboxKey(bbox), maxFeatures);
  const cached = await cacheGet(ckey, 14, tracker);
  if (cached) return JSON.parse(new TextDecoder().decode(cached)) as GeoJSON.Feature[];

  const features: GeoJSON.Feature[] = [];
  let start = 0;
  while (features.length < maxFeatures) {
    const count = Math.min(pageSize, maxFeatures - features.length);
    const url = `${WFS_URL}?${qs({
      SERVICE: 'WFS',
      VERSION: '2.0.0',
      REQUEST: 'GetFeature',
      TYPENAMES: typename,
      OUTPUTFORMAT: 'application/json',
      SRSNAME: crs,
      BBOX: `${bbox[0].toFixed(2)},${bbox[1].toFixed(2)},${bbox[2].toFixed(2)},${bbox[3].toFixed(2)},${crs}`,
      COUNT: String(count),
      STARTINDEX: String(start),
    })}`;
    const { bytes } = await httpGetBytes(url, 35000, 3);
    const batch = (JSON.parse(new TextDecoder().decode(bytes)) as { features?: GeoJSON.Feature[] }).features || [];
    if (batch.length === 0) break;
    features.push(...batch);
    if (batch.length < count) break;
    start += count;
  }
  await cachePut(ckey, new TextEncoder().encode(JSON.stringify(features)));
  return features;
}

export const fetchBuildingsL93 = (bbox: BBox, maxF = 2500, tracker?: CacheTracker, crs = 'EPSG:2154') =>
  fetchWfsPaged(LAYER_BATIMENT, bbox, maxF, 500, tracker, crs);

export async function fetchRoadsL93(bbox: BBox, maxF = 1200, tracker?: CacheTracker, crs = 'EPSG:2154'): Promise<GeoJSON.Feature[]> {
  try { return await fetchWfsPaged(LAYER_ROUTE, bbox, maxF, 500, tracker, crs); } catch { return []; }
}

export async function fetchWaterL93(bbox: BBox, maxF = 800, tracker?: CacheTracker, crs = 'EPSG:2154'): Promise<GeoJSON.Feature[]> {
  try { return await fetchWfsPaged(LAYER_EAU, bbox, maxF, 500, tracker, crs); } catch { return []; }
}
