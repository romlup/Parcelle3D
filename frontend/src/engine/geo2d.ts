/**
 * Géométrie 2D, projections métriques IGN (Lambert-93 + UTM DROM-COM) <-> WGS84,
 * opérations booléennes (polygon-clipping), triangulation (earcut / Delaunator), offset mitre et OMBB.
 */

import Delaunator from 'delaunator';
import earcut from 'earcut';
import pc, { type Geom, type MultiPolygon as PcMulti, type Polygon as PcPoly, type Ring as PcRing } from 'polygon-clipping';
import proj4 from 'proj4';

export type Pt2 = [number, number];
export type Ring2 = Pt2[]; // anneau ouvert (dernier point != premier)
export type Poly2 = Ring2[]; // [extérieur CCW, ...trous CW]
export type MultiPoly2 = Poly2[];
export type BBox = [number, number, number, number]; // [e0, n0, e1, n1]

const PROJ_DEFS: Record<string, string> = {
  'EPSG:2154':
    '+proj=lcc +lat_0=46.5 +lon_0=3 +lat_1=49 +lat_2=44 +x_0=700000 +y_0=6600000 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs +type=crs',
  'EPSG:5490': '+proj=utm +zone=20 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs +type=crs',
  'EPSG:2972': '+proj=utm +zone=22 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs +type=crs',
  'EPSG:2975': '+proj=utm +zone=40 +south +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs +type=crs',
  'EPSG:4471': '+proj=utm +zone=38 +south +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs +type=crs',
  'EPSG:4467': '+proj=utm +zone=21 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs +type=crs',
};

for (const [code, def] of Object.entries(PROJ_DEFS)) {
  proj4.defs(code, def);
}

const converterCache = new Map<string, proj4.Converter>();

function getConverter(crs: string): proj4.Converter {
  const key = crs && PROJ_DEFS[crs] ? crs : 'EPSG:2154';
  let tr = converterCache.get(key);
  if (!tr) {
    tr = proj4('EPSG:4326', key);
    converterCache.set(key, tr);
  }
  return tr;
}

export function wgs84ToProj(lon: number, lat: number, crs = 'EPSG:2154'): Pt2 {
  const r = getConverter(crs).forward([lon, lat]);
  return [r[0], r[1]];
}

export function projToWgs84(e: number, n: number, crs = 'EPSG:2154'): Pt2 {
  const r = getConverter(crs).inverse([e, n]);
  return [r[0], r[1]];
}

export function wgs84ToL93(lon: number, lat: number): Pt2 {
  return wgs84ToProj(lon, lat, 'EPSG:2154');
}

export function l93ToWgs84(e: number, n: number): Pt2 {
  return projToWgs84(e, n, 'EPSG:2154');
}

export function bboxProjToWgs84Ring(e0: number, n0: number, e1: number, n1: number, crs = 'EPSG:2154'): [number, number][] {
  const corners: Pt2[] = [[e0, n0], [e1, n0], [e1, n1], [e0, n1], [e0, n0]];
  return corners.map(([e, n]) => {
    const [lon, lat] = projToWgs84(e, n, crs);
    return [Math.round(lat * 1e6) / 1e6, Math.round(lon * 1e6) / 1e6];
  });
}

export function bboxL93ToWgs84Ring(e0: number, n0: number, e1: number, n1: number): [number, number][] {
  return bboxProjToWgs84Ring(e0, n0, e1, n1, 'EPSG:2154');
}

export class SeededRng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0;
  }
  next(): number {
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this.s ^ (this.s >>> 15), 1 | this.s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  uniform(lo: number, hi: number): number {
    return lo + (hi - lo) * this.next();
  }
  int(lo: number, hiExcl: number): number {
    return lo + Math.floor(this.next() * (hiExcl - lo));
  }
  gaussian(): number {
    const u = Math.max(1e-12, this.next());
    const v = this.next();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
}

export function ringSignedArea(ring: Ring2): number {
  const n = ring.length;
  if (n < 3) return 0;
  const ox = ring[0][0];
  const oy = ring[0][1];
  let s = 0;
  for (let i = 0; i < n; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    s += (a[0] - ox) * (b[1] - oy) - (b[0] - ox) * (a[1] - oy);
  }
  return 0.5 * s;
}

export function cleanOpenRing(raw: readonly number[][], eps = 1e-9): Ring2 {
  const out: Ring2 = [];
  for (const c of raw) {
    const x = c[0];
    const y = c[1];
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (out.length > 0) {
      const prev = out[out.length - 1];
      if (Math.hypot(x - prev[0], y - prev[1]) <= eps) continue;
    }
    out.push([x, y]);
  }
  while (out.length > 1 && Math.hypot(out[0][0] - out[out.length - 1][0], out[0][1] - out[out.length - 1][1]) <= eps) {
    out.pop();
  }
  return out;
}

export function orientRing(ring: Ring2, ccw: boolean): Ring2 {
  const a = ringSignedArea(ring);
  if ((ccw && a < 0) || (!ccw && a > 0)) return [...ring].reverse();
  return ring;
}

export function orientPoly(poly: Poly2): Poly2 {
  const out: Poly2 = [];
  if (poly.length === 0 || poly[0].length < 3) return out;
  out.push(orientRing(poly[0], true));
  for (let i = 1; i < poly.length; i++) {
    if (poly[i].length >= 3) out.push(orientRing(poly[i], false));
  }
  return out;
}

export function polyArea(poly: Poly2): number {
  if (poly.length === 0) return 0;
  let a = Math.abs(ringSignedArea(poly[0]));
  for (let i = 1; i < poly.length; i++) a -= Math.abs(ringSignedArea(poly[i]));
  return Math.max(0, a);
}

export function multiPolyArea(mp: MultiPoly2): number {
  let s = 0;
  for (const p of mp) s += polyArea(p);
  return s;
}

export function polyBBox(poly: Poly2): BBox {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const ext = poly[0] || [];
  for (const [x, y] of ext) {
    if (x < x0) x0 = x;
    if (y < y0) y0 = y;
    if (x > x1) x1 = x;
    if (y > y1) y1 = y;
  }
  return [x0, y0, x1, y1];
}

export function multiPolyBBox(mp: MultiPoly2): BBox {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of mp) {
    const b = polyBBox(p);
    if (b[0] < x0) x0 = b[0];
    if (b[1] < y0) y0 = b[1];
    if (b[2] > x1) x1 = b[2];
    if (b[3] > y1) y1 = b[3];
  }
  return [x0, y0, x1, y1];
}

export function boxesIntersect(a: BBox, b: BBox): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

export function ringCentroid(ring: Ring2): [number, number, number] {
  const n = ring.length;
  if (n < 3) return [0, 0, 0];
  const ox = ring[0][0];
  const oy = ring[0][1];
  let a2 = 0, cx = 0, cy = 0;
  for (let i = 0; i < n; i++) {
    const x0 = ring[i][0] - ox, y0 = ring[i][1] - oy;
    const x1 = ring[(i + 1) % n][0] - ox, y1 = ring[(i + 1) % n][1] - oy;
    const cr = x0 * y1 - x1 * y0;
    a2 += cr;
    cx += (x0 + x1) * cr;
    cy += (y0 + y1) * cr;
  }
  if (Math.abs(a2) < 1e-10) {
    let sx = 0, sy = 0;
    for (const [x, y] of ring) { sx += x; sy += y; }
    return [sx / n, sy / n, 0];
  }
  return [ox + cx / (3 * a2), oy + cy / (3 * a2), 0.5 * a2];
}

export function polyCentroid(poly: Poly2): Pt2 {
  if (poly.length === 0 || poly[0].length === 0) return [0, 0];
  const [ex, ey, ea] = ringCentroid(orientRing(poly[0], true));
  let sumA = Math.abs(ea);
  let sx = ex * sumA;
  let sy = ey * sumA;
  for (let i = 1; i < poly.length; i++) {
    const [hx, hy, ha] = ringCentroid(orientRing(poly[i], false));
    const ah = Math.abs(ha);
    sumA -= ah;
    sx -= hx * ah;
    sy -= hy * ah;
  }
  if (sumA > 1e-8) return [sx / sumA, sy / sumA];
  return [ex, ey];
}

export function multiPolyCentroid(mp: MultiPoly2): Pt2 {
  let sumA = 0, sx = 0, sy = 0;
  for (const p of mp) {
    const a = polyArea(p);
    const c = polyCentroid(p);
    sumA += a;
    sx += c[0] * a;
    sy += c[1] * a;
  }
  if (sumA > 1e-8) return [sx / sumA, sy / sumA];
  return mp[0]?.[0]?.[0] ?? [0, 0];
}

export function pointInRing(x: number, y: number, ring: Ring2): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1];
    const xj = ring[j][0], yj = ring[j][1];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export function pointInPoly(x: number, y: number, poly: Poly2): boolean {
  if (poly.length === 0 || !pointInRing(x, y, poly[0])) return false;
  for (let i = 1; i < poly.length; i++) {
    if (pointInRing(x, y, poly[i])) return false;
  }
  return true;
}

export function pointInMultiPoly(x: number, y: number, mp: MultiPoly2): boolean {
  for (const p of mp) if (pointInPoly(x, y, p)) return true;
  return false;
}

function distToSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  if (l2 <= 1e-12) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

export function distPointToMultiPoly(x: number, y: number, mp: MultiPoly2): number {
  if (pointInMultiPoly(x, y, mp)) return 0;
  let best = Infinity;
  for (const p of mp) {
    for (const r of p) {
      for (let i = 0; i < r.length; i++) {
        const a = r[i], b = r[(i + 1) % r.length];
        const d = distToSeg(x, y, a[0], a[1], b[0], b[1]);
        if (d < best) best = d;
      }
    }
  }
  return best;
}

export function boxPoly(e0: number, n0: number, e1: number, n1: number): Poly2 {
  return [[[e0, n0], [e1, n0], [e1, n1], [e0, n1]]];
}

function toPcRing(r: Ring2): PcRing {
  if (r.length === 0) return [];
  const out: PcRing = r.map(([x, y]) => [x, y]);
  const f = out[0], l = out[out.length - 1];
  if (f[0] !== l[0] || f[1] !== l[1]) out.push([f[0], f[1]]);
  return out;
}

function toPcPoly(p: Poly2): PcPoly {
  return p.map(toPcRing);
}

function toPcMulti(mp: MultiPoly2): PcMulti {
  return mp.filter((p) => p.length > 0 && p[0].length >= 3).map(toPcPoly);
}

function fromPcMulti(res: PcMulti, minArea = 1e-4): MultiPoly2 {
  const out: MultiPoly2 = [];
  for (const rawPoly of res) {
    if (rawPoly.length === 0) continue;
    const ext = orientRing(cleanOpenRing(rawPoly[0], 1e-6), true);
    if (ext.length < 3 || Math.abs(ringSignedArea(ext)) < minArea) continue;
    const rings: Poly2 = [ext];
    for (let i = 1; i < rawPoly.length; i++) {
      const h = orientRing(cleanOpenRing(rawPoly[i], 1e-6), false);
      if (h.length >= 3 && Math.abs(ringSignedArea(h)) >= minArea) rings.push(h);
    }
    if (polyArea(rings) >= minArea) out.push(rings);
  }
  return out;
}

export function polyUnion(items: MultiPoly2[], minArea = 1e-4): MultiPoly2 {
  const valid = items.map(toPcMulti).filter((g) => g.length > 0);
  if (valid.length === 0) return [];
  if (valid.length === 1) return fromPcMulti(valid[0], minArea);
  try {
    return fromPcMulti(pc.union(valid[0] as Geom, ...(valid.slice(1) as Geom[])), minArea);
  } catch {
    return items.flat();
  }
}

export function polyIntersection(a: MultiPoly2, b: MultiPoly2, minArea = 1e-4): MultiPoly2 {
  const ga = toPcMulti(a), gb = toPcMulti(b);
  if (ga.length === 0 || gb.length === 0) return [];
  try {
    return fromPcMulti(pc.intersection(ga as Geom, gb as Geom), minArea);
  } catch {
    return [];
  }
}

export function polyDifference(a: MultiPoly2, b: MultiPoly2, minArea = 1e-4): MultiPoly2 {
  const ga = toPcMulti(a), gb = toPcMulti(b);
  if (ga.length === 0) return [];
  if (gb.length === 0) return a;
  try {
    return fromPcMulti(pc.difference(ga as Geom, gb as Geom), minArea);
  } catch {
    return a;
  }
}

export function geojsonToMultiPoly(geom: GeoJSON.Geometry | null | undefined, minArea = 1e-3): MultiPoly2 {
  if (!geom) return [];
  const rawPolys: number[][][][] = [];
  if (geom.type === 'Polygon') rawPolys.push(geom.coordinates);
  else if (geom.type === 'MultiPolygon') rawPolys.push(...geom.coordinates);
  else if (geom.type === 'GeometryCollection') {
    return geom.geometries.flatMap((g) => geojsonToMultiPoly(g, minArea));
  }
  const out: MultiPoly2 = [];
  for (const rp of rawPolys) {
    if (rp.length === 0) continue;
    const ext = orientRing(cleanOpenRing(rp[0], 1e-5), true);
    if (ext.length < 3) continue;
    const rings: Poly2 = [ext];
    for (let i = 1; i < rp.length; i++) {
      const h = orientRing(cleanOpenRing(rp[i], 1e-5), false);
      if (h.length >= 3) rings.push(h);
    }
    if (polyArea(rings) >= minArea) out.push(rings);
  }
  return out;
}

export function multiPolyToGeojson(mp: MultiPoly2): GeoJSON.Polygon | GeoJSON.MultiPolygon {
  const closed = mp.map((p) => p.map(toPcRing));
  if (closed.length === 1) return { type: 'Polygon', coordinates: closed[0] };
  return { type: 'MultiPolygon', coordinates: closed };
}

export function geomProjToWgs84(
  geom: GeoJSON.Polygon | GeoJSON.MultiPolygon,
  crs = 'EPSG:2154'
): GeoJSON.Polygon | GeoJSON.MultiPolygon {
  const mapRing = (r: GeoJSON.Position[]) => r.map((c) => projToWgs84(c[0], c[1], crs));
  if (geom.type === 'Polygon') return { type: 'Polygon', coordinates: geom.coordinates.map(mapRing) };
  return { type: 'MultiPolygon', coordinates: geom.coordinates.map((p) => p.map(mapRing)) };
}

export function geomL93ToWgs84(geom: GeoJSON.Polygon | GeoJSON.MultiPolygon): GeoJSON.Polygon | GeoJSON.MultiPolygon {
  return geomProjToWgs84(geom, 'EPSG:2154');
}

export function simplifyRingRDP(ring: Ring2, tol: number): Ring2 {
  if (ring.length <= 4 || tol <= 0) return ring;
  const closed = [...ring, ring[0]];
  const keep = new Uint8Array(closed.length);
  keep[0] = 1;
  keep[closed.length - 1] = 1;
  const stack: [number, number][] = [[0, closed.length - 1]];
  while (stack.length > 0) {
    const [s, e] = stack.pop()!;
    let maxD = 0, idx = -1;
    const [ax, ay] = closed[s], [bx, by] = closed[e];
    for (let i = s + 1; i < e; i++) {
      const d = distToSeg(closed[i][0], closed[i][1], ax, ay, bx, by);
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > tol && idx > s) {
      keep[idx] = 1;
      stack.push([s, idx], [idx, e]);
    }
  }
  const out: Ring2 = [];
  for (let i = 0; i < ring.length; i++) if (keep[i]) out.push(ring[i]);
  return out.length >= 3 ? out : ring;
}

/**
 * Décale un anneau CCW vers l'extérieur (d > 0) ou vers l'intérieur (d < 0) avec biseau borné.
 */
export function offsetRingMitre(ring: Ring2, dist: number, mitreLimit = 2.4): Ring2 {
  const n = ring.length;
  if (n < 3 || Math.abs(dist) < 1e-5) return ring;
  const r = orientRing(ring, true);
  // Normales extérieures (à droite d'une arête CCW)
  const nx = new Float64Array(n);
  const ny = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = r[i], b = r[(i + 1) % n];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const ln = Math.hypot(dx, dy);
    if (ln > 1e-9) { nx[i] = dy / ln; ny[i] = -dx / ln; }
  }
  const out: Ring2 = [];
  for (let i = 0; i < n; i++) {
    const p = (i - 1 + n) % n;
    const n1x = nx[p], n1y = ny[p];
    const n2x = nx[i], n2y = ny[i];
    const bx = n1x + n2x, by = n1y + n2y;
    const bl = Math.hypot(bx, by);
    const [vx, vy] = r[i];
    if (bl < 1e-6) {
      out.push([vx + n1x * dist, vy + n1y * dist]);
      continue;
    }
    const ux = bx / bl, uy = by / bl;
    const cosH = Math.max(0.15, ux * n1x + uy * n1y);
    const factor = 1 / cosH;
    if (factor > mitreLimit) {
      // Bevel propre sur angle très aigu
      out.push([vx + n1x * dist, vy + n1y * dist]);
      out.push([vx + n2x * dist, vy + n2y * dist]);
    } else {
      out.push([vx + ux * dist * factor, vy + uy * dist * factor]);
    }
  }
  return cleanOpenRing(out, 1e-5);
}

export function offsetPolyOutward(poly: Poly2, dist: number): MultiPoly2 {
  if (poly.length === 0 || dist < 1e-4) return [poly];
  const extOff = offsetRingMitre(poly[0], dist);
  if (extOff.length < 3) return [poly];
  // Nettoyer les éventuelles auto-intersections via union avec le polygone d'origine
  const res = polyUnion([[[extOff]], [poly]], polyArea(poly) * 0.5);
  return res.length > 0 ? res : [poly];
}

export function offsetPolyInward(poly: Poly2, dist: number): MultiPoly2 {
  if (poly.length === 0 || dist <= 0) return [poly];
  const extOff = offsetRingMitre(poly[0], -dist);
  if (extOff.length < 3 || ringSignedArea(extOff) <= 0.1) return [];
  return polyIntersection([poly], [[extOff]], 0.1);
}

export interface OMBB {
  center: Pt2;
  uHat: Pt2;
  vHat: Pt2;
  L: number;
  W: number;
  area: number;
}

function convexHull(pts: Pt2[]): Pt2[] {
  const s = [...pts].sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  if (s.length <= 2) return s;
  const cross = (o: Pt2, a: Pt2, b: Pt2) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo: Pt2[] = [];
  for (const p of s) {
    while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop();
    lo.push(p);
  }
  const hi: Pt2[] = [];
  for (let i = s.length - 1; i >= 0; i--) {
    const p = s[i];
    while (hi.length >= 2 && cross(hi[hi.length - 2], hi[hi.length - 1], p) <= 0) hi.pop();
    hi.push(p);
  }
  hi.pop();
  lo.pop();
  return lo.concat(hi);
}

export function minRotatedRect(ring: Ring2): OMBB | null {
  const hull = convexHull(ring);
  if (hull.length < 3) return null;
  const ox = hull[0][0], oy = hull[0][1];
  const loc = hull.map(([x, y]): Pt2 => [x - ox, y - oy]);
  let bestArea = Infinity;
  let best: OMBB | null = null;
  for (let i = 0; i < loc.length; i++) {
    const a = loc[i], b = loc[(i + 1) % loc.length];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const ln = Math.hypot(dx, dy);
    if (ln < 1e-8) continue;
    const ux = dx / ln, uy = dy / ln;
    const vx = -uy, vy = ux;
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const [px, py] of loc) {
      const u = px * ux + py * uy;
      const v = px * vx + py * vy;
      if (u < u0) u0 = u; if (u > u1) u1 = u;
      if (v < v0) v0 = v; if (v > v1) v1 = v;
    }
    const du = u1 - u0, dv = v1 - v0;
    const area = du * dv;
    if (area < bestArea) {
      bestArea = area;
      const cu = 0.5 * (u0 + u1), cv = 0.5 * (v0 + v1);
      const center: Pt2 = [ox + cu * ux + cv * vx, oy + cu * uy + cv * vy];
      if (du >= dv) {
        best = { center, uHat: [ux, uy], vHat: [vx, vy], L: du, W: dv, area };
      } else {
        best = { center, uHat: [vx, vy], vHat: [-ux, -uy], L: dv, W: du, area };
      }
    }
  }
  return best;
}

export function earcutPoly(poly: Poly2): { verts: Float64Array; tris: Int32Array } {
  const op = orientPoly(poly);
  if (op.length === 0 || op[0].length < 3) return { verts: new Float64Array(0), tris: new Int32Array(0) };
  const coords: number[] = [];
  const holes: number[] = [];
  for (const [x, y] of op[0]) { coords.push(x, y); }
  for (let h = 1; h < op.length; h++) {
    if (op[h].length < 3) continue;
    holes.push(coords.length / 2);
    for (const [x, y] of op[h]) coords.push(x, y);
  }
  const flat = earcut(coords, holes, 2);
  if (flat.length < 3) return { verts: new Float64Array(0), tris: new Int32Array(0) };
  const out: number[] = [];
  for (let i = 0; i < flat.length; i += 3) {
    let a = flat[i], b = flat[i + 1], c = flat[i + 2];
    const ax = coords[a * 2], ay = coords[a * 2 + 1];
    const bx = coords[b * 2], by = coords[b * 2 + 1];
    const cx = coords[c * 2], cy = coords[c * 2 + 1];
    const a2 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (Math.abs(a2) <= 1e-6) continue;
    if (a2 < 0) { const t = b; b = c; c = t; }
    out.push(a, b, c);
  }
  return { verts: Float64Array.from(coords), tris: Int32Array.from(out) };
}

export function densifyRing(ring: Ring2, maxSeg: number): Ring2 {
  const out: Ring2 = [];
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const [x0, y0] = ring[i];
    const [x1, y1] = ring[(i + 1) % n];
    const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / maxSeg));
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      out.push([x0 + (x1 - x0) * t, y0 + (y1 - y0) * t]);
    }
  }
  return out;
}

export function triangulatePolyWithInterior(
  poly: Poly2,
  step: number,
  addInterior = true
): { verts: Float64Array; tris: Int32Array } {
  const op = orientPoly(poly);
  if (op.length === 0) return { verts: new Float64Array(0), tris: new Int32Array(0) };
  const pts: Pt2[] = [];
  for (const r of op) pts.push(...densifyRing(r, step));

  if (addInterior) {
    const [x0, y0, x1, y1] = polyBBox(op);
    const margin = step * 0.25;
    for (let y = y0 + step * 0.45; y < y1; y += step) {
      for (let x = x0 + step * 0.45; x < x1; x += step) {
        if (!pointInPoly(x, y, op)) continue;
        // Éviter les points collés au bord
        let tooClose = false;
        for (const r of op) {
          for (let i = 0; i < r.length; i++) {
            const a = r[i], b = r[(i + 1) % r.length];
            if (distToSeg(x, y, a[0], a[1], b[0], b[1]) < margin) { tooClose = true; break; }
          }
          if (tooClose) break;
        }
        if (!tooClose) pts.push([x, y]);
      }
    }
  }

  // Dédupliquer au millimètre
  const seen = new Set<string>();
  const uniq: Pt2[] = [];
  for (const [x, y] of pts) {
    const k = `${Math.round(x * 1000)}_${Math.round(y * 1000)}`;
    if (!seen.has(k)) { seen.add(k); uniq.push([x, y]); }
  }
  if (uniq.length < 3) return { verts: new Float64Array(0), tris: new Int32Array(0) };

  const flatCoords = new Float64Array(uniq.length * 2);
  const ox = uniq[0][0], oy = uniq[0][1];
  for (let i = 0; i < uniq.length; i++) {
    flatCoords[i * 2] = uniq[i][0] - ox;
    flatCoords[i * 2 + 1] = uniq[i][1] - oy;
  }
  let del: Delaunator<Float64Array>;
  try {
    del = new Delaunator(flatCoords);
  } catch {
    return earcutPoly(op);
  }

  const kept: number[] = [];
  const used = new Int32Array(uniq.length).fill(-1);
  let nextId = 0;
  for (let i = 0; i < del.triangles.length; i += 3) {
    let a = del.triangles[i], b = del.triangles[i + 1], c = del.triangles[i + 2];
    const ax = uniq[a][0], ay = uniq[a][1];
    const bx = uniq[b][0], by = uniq[b][1];
    const cx = uniq[c][0], cy = uniq[c][1];
    const a2 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (Math.abs(a2) <= 1e-4) continue;
    if (!pointInPoly((ax + bx + cx) / 3, (ay + by + cy) / 3, op)) continue;
    if (a2 < 0) { const t = b; b = c; c = t; }
    if (used[a] < 0) used[a] = nextId++;
    if (used[b] < 0) used[b] = nextId++;
    if (used[c] < 0) used[c] = nextId++;
    kept.push(used[a], used[b], used[c]);
  }
  if (kept.length === 0) return { verts: new Float64Array(0), tris: new Int32Array(0) };
  const outVerts = new Float64Array(nextId * 2);
  for (let i = 0; i < uniq.length; i++) {
    const id = used[i];
    if (id >= 0) { outVerts[id * 2] = uniq[i][0]; outVerts[id * 2 + 1] = uniq[i][1]; }
  }
  return { verts: outVerts, tris: Int32Array.from(kept) };
}
