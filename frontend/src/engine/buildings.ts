/**
 * Reconstruction 3D hybride v2 des bâtiments (LOD2 LiDAR HD + RANSAC multi-plans
 * + débords de toit / planches de rive sans empiéter sur les mitoyens
 * + couronne LOD1 lointaine + façades procédurales). Port TS de engine/buildings.py.
 */

import {
  type BBox,
  boxesIntersect,
  boxPoly,
  earcutPoly,
  geojsonToMultiPoly,
  minRotatedRect,
  type MultiPoly2,
  multiPolyArea,
  multiPolyCentroid,
  offsetPolyInward,
  offsetPolyOutward,
  orientPoly,
  pointInPoly,
  type Poly2,
  polyArea,
  polyBBox,
  polyCentroid,
  polyDifference,
  polyIntersection,
  polyUnion,
  SeededRng,
  simplifyRingRDP,
  triangulatePolyWithInterior,
} from './geo2d';
import { GridSampler, MultiGridSampler } from './geometry';
import { MeshCollector, type MeshData } from './glbWriter';
import { fillNodataNearest } from './ignClient';
import { FACADE_TILE_H_M, FACADE_TILE_W_M } from './textures';

export interface BuildingBuildResult {
  neighborsRoofs: MeshData | null;
  neighborsFascia: MeshData | null;
  neighborsWalls: Record<'enduit' | 'pierre' | 'bois', MeshData | null>;
  neighborsWallsPlain: Record<'enduit' | 'pierre' | 'bois', MeshData | null>;
  parcelRoofs: MeshData | null;
  parcelFascia: MeshData | null;
  parcelWalls: MeshData | null;
  distantRoofs: MeshData | null;
  distantWalls: MeshData | null;
  emittedCleabs: Set<string>;
  coreGeoms: MultiPoly2[];
  countTotal: number;
  countOnParcel: number;
  countDistant: number;
  roofStats: Record<string, number>;
}

type WallMatKey = 'enduit' | 'pierre' | 'bois';
type Pt3 = [number, number, number];
type Edge3 = [Pt3, Pt3];
type FnZ = (e: number, n: number) => number;
type SplitFn = (p: Poly2) => Poly2[];
type Sampler = GridSampler | MultiGridSampler;

export function classifyWallMaterial(props: Record<string, unknown>): WallMatKey {
  const raw = String(props.materiaux_des_murs ?? '').trim();
  const digits = [...raw].filter((ch) => ch >= '0' && ch <= '9');
  if (digits.length === 0) return 'enduit';
  if (digits.includes('6')) return 'bois';
  if (digits[0] === '1' || digits[0] === '2' || (digits.length > 1 && digits[0] === '0' && (digits[1] === '1' || digits[1] === '2'))) {
    return 'pierre';
  }
  return 'enduit';
}

function medianSorted(vals: number[]): number {
  const n = vals.length;
  if (n === 0) return 0;
  const s = vals.slice().sort((a, b) => a - b);
  const m = n >> 1;
  return n % 2 === 1 ? s[m] : 0.5 * (s[m - 1] + s[m]);
}

function percentileSorted(s: number[], p: number): number {
  if (s.length === 0) return 0;
  const idx = (p / 100) * (s.length - 1);
  const lo = Math.floor(idx), hi = Math.min(s.length - 1, lo + 1);
  return s[lo] + (s[hi] - s[lo]) * (idx - lo);
}

/** Résout un petit système linéaire symétrique défini positif (2×2 ou 3×3) par élimination de Gauss. */
function solveSmall(m: number[][], b: number[]): number[] | null {
  const n = b.length;
  const a = m.map((row, i) => [...row, b[i]]);
  for (let i = 0; i < n; i++) {
    let piv = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(a[r][i]) > Math.abs(a[piv][i])) piv = r;
    if (Math.abs(a[piv][i]) < 1e-12) return null;
    if (piv !== i) { const tmp = a[i]; a[i] = a[piv]; a[piv] = tmp; }
    const diag = a[i][i];
    for (let c = i; c <= n; c++) a[i][c] /= diag;
    for (let r = 0; r < n; r++) {
      if (r === i) continue;
      const f = a[r][i];
      for (let c = i; c <= n; c++) a[r][c] -= f * a[i][c];
    }
  }
  return a.map((row) => row[n]);
}

/** Régression IRLS de Huber pour 2 ou 3 colonnes. */
function huberLstsq(cols: Float64Array[], y: Float64Array, delta = 0.25, iters = 3): number[] {
  const k = cols.length;
  const n = y.length;
  const w = new Float64Array(n).fill(1);
  let coef = new Array<number>(k).fill(0);
  for (let it = 0; it < iters; it++) {
    const ata = Array.from({ length: k }, () => new Array<number>(k).fill(0));
    const aty = new Array<number>(k).fill(0);
    for (let i = 0; i < n; i++) {
      const wi = w[i];
      const yi = y[i] * wi;
      for (let r = 0; r < k; r++) {
        const cr = cols[r][i];
        aty[r] += cr * yi;
        const wcr = cr * wi;
        for (let c = r; c < k; c++) ata[r][c] += wcr * cols[c][i];
      }
    }
    for (let r = 0; r < k; r++) {
      ata[r][r] += 1e-9;
      for (let c = 0; c < r; c++) ata[r][c] = ata[c][r];
    }
    const sol = solveSmall(ata, aty);
    if (!sol) break;
    coef = sol;
    for (let i = 0; i < n; i++) {
      let pred = 0;
      for (let r = 0; r < k; r++) pred += cols[r][i] * coef[r];
      const res = Math.abs(y[i] - pred);
      w[i] = res <= delta ? 1 : delta / Math.max(res, 1e-6);
    }
  }
  return coef;
}

function expandRoofAvoidingNeighbors(
  poly: Poly2,
  overhangM: number,
  allPolys: Poly2[],
  allBoxes: BBox[],
  selfIdx: number
): Poly2 {
  if (overhangM < 0.05) return poly;
  const baseArea = polyArea(poly);
  const expMp = offsetPolyOutward(poly, overhangM);
  if (expMp.length === 0) return poly;
  const sb = allBoxes[selfIdx];
  const pad = overhangM + 0.45;
  const queryBox: BBox = [sb[0] - pad, sb[1] - pad, sb[2] + pad, sb[3] + pad];
  const blockers: MultiPoly2[] = [];
  for (let i = 0; i < allPolys.length; i++) {
    if (i === selfIdx || !boxesIntersect(queryBox, allBoxes[i])) continue;
    const other = allPolys[i];
    if (polyIntersection(expMp, [other], 1e-4).length > 0) {
      blockers.push(offsetPolyOutward(other, 0.04));
    }
  }
  let res = expMp;
  if (blockers.length > 0) {
    const cut = polyDifference(expMp, polyUnion(blockers, 1e-4), 1e-4);
    res = polyUnion([cut, [poly]], baseArea * 0.5);
  }
  let best: Poly2 | null = null;
  let bestOv = 0;
  for (const cand of res) {
    const ov = multiPolyArea(polyIntersection([cand], [poly], 1e-4));
    if (ov > bestOv) { bestOv = ov; best = cand; }
  }
  if (best && polyArea(best) >= baseArea * 0.96) return orientPoly(best);
  return poly;
}

function makeHalfPlanePoly(
  uvToEn: (u: number, v: number) => [number, number],
  u0: number, v0: number, u1: number, v1: number
): MultiPoly2 {
  return [[[uvToEn(u0, v0), uvToEn(u1, v0), uvToEn(u1, v1), uvToEn(u0, v1)]]];
}

function fitParametricRoof(
  poly: Poly2,
  ptsE: Float64Array,
  ptsN: Float64Array,
  ptsZ: Float64Array
): { label: string; splitFn: SplitFn; fnZ: FnZ } | null {
  const n = ptsZ.length;
  if (n < 8 || poly.length > 1) return null;
  const ombb = minRotatedRect(poly[0]);
  if (!ombb || ombb.area < 4 || ombb.L < 1.5 || ombb.W < 1.5) return null;
  const area = polyArea(poly);
  const rectRatio = area / ombb.area;
  if (rectRatio < 0.7) return null;

  const { center, uHat, vHat, L, W } = ombb;
  const u = new Float64Array(n);
  const v = new Float64Array(n);
  const ones = new Float64Array(n).fill(1);
  for (let i = 0; i < n; i++) {
    const de = ptsE[i] - center[0], dn = ptsN[i] - center[1];
    u[i] = de * uHat[0] + dn * uHat[1];
    v[i] = de * vHat[0] + dn * vHat[1];
  }
  const toU = (e: number, nn: number) => (e - center[0]) * uHat[0] + (nn - center[1]) * uHat[1];
  const toV = (e: number, nn: number) => (e - center[0]) * vHat[0] + (nn - center[1]) * vHat[1];
  const uvToEn = (uu: number, vv: number): [number, number] => [
    center[0] + uu * uHat[0] + vv * vHat[0],
    center[1] + uu * uHat[1] + vv * vHat[1],
  ];

  const errMetrics = (predFn: (i: number) => number): [number, number] => {
    const r = new Array<number>(n);
    for (let i = 0; i < n; i++) r[i] = Math.abs(ptsZ[i] - predFn(i));
    r.sort((a, b) => a - b);
    const p85 = percentileSorted(r, 85);
    const p90 = percentileSorted(r, 90);
    let sum = 0, cnt = 0;
    for (let i = 0; i < n; i++) if (r[i] <= p90) { sum += r[i]; cnt++; }
    return [cnt > 0 ? sum / cnt : p90, p85];
  };

  const zFlat = medianSorted(Array.from(ptsZ));
  let [bestMae, bestP85] = errMetrics(() => zFlat);
  let bestName = 'plat';
  let bestScore = bestMae;
  let bestParams: number[] = [zFlat];

  // Monopente
  const cShed = huberLstsq([ones, u, v], ptsZ, 0.25, 3);
  const slopeShed = Math.hypot(cShed[1], cShed[2]);
  if (slopeShed >= 0.08 && slopeShed <= 1.35) {
    const [ms, ps] = errMetrics((i) => cShed[0] + cShed[1] * u[i] + cShed[2] * v[i]);
    if (ms + 0.16 < bestScore) {
      bestName = 'monopente'; bestMae = ms; bestP85 = ps; bestScore = ms + 0.16; bestParams = cShed;
    }
  }

  const tmp = new Float64Array(n);
  // 2 pans longitudinal
  if (W >= 3 && n >= 14) {
    let bg = [1e9, 1e9, 0, 0, 0];
    for (const frac of [0, -0.07, 0.07, -0.14, 0.14, -0.22, 0.22]) {
      const v0 = frac * W;
      for (let i = 0; i < n; i++) tmp[i] = -Math.abs(v[i] - v0);
      const cg = huberLstsq([ones, tmp], ptsZ, 0.25, 2);
      if (cg[1] >= 0.14 && cg[1] <= 1.5) {
        const [mg, pg] = errMetrics((i) => cg[0] + cg[1] * tmp[i]);
        if (mg < bg[0]) bg = [mg, pg, cg[0], cg[1], v0];
      }
    }
    if (bg[0] + 0.22 < bestScore) {
      bestName = 'gable_u'; bestMae = bg[0]; bestP85 = bg[1]; bestScore = bg[0] + 0.22; bestParams = bg.slice(2);
    }
  }

  // 2 pans transversal
  if (L >= 3 && n >= 14) {
    let bg = [1e9, 1e9, 0, 0, 0];
    for (const frac of [0, -0.07, 0.07, -0.14, 0.14]) {
      const u0 = frac * L;
      for (let i = 0; i < n; i++) tmp[i] = -Math.abs(u[i] - u0);
      const cg = huberLstsq([ones, tmp], ptsZ, 0.25, 2);
      if (cg[1] >= 0.14 && cg[1] <= 1.5) {
        const [mg, pg] = errMetrics((i) => cg[0] + cg[1] * tmp[i]);
        if (mg < bg[0]) bg = [mg, pg, cg[0], cg[1], u0];
      }
    }
    if (bg[0] + 0.22 < bestScore) {
      bestName = 'gable_v'; bestMae = bg[0]; bestP85 = bg[1]; bestScore = bg[0] + 0.22; bestParams = bg.slice(2);
    }
  }

  // 4 pans (croupe)
  if (W >= 4.5 && L >= 4.5 && rectRatio >= 0.8 && n >= 24) {
    let bh = [1e9, 1e9, 0, 0, 0];
    const natHr = Math.max(0, (L - W) * 0.5);
    const hrs = [0, natHr, natHr * 0.65, Math.min(L * 0.4, natHr * 1.35 + 0.08 * L), Math.max(0, (L - 0.7 * W) * 0.5)];
    for (const hr of hrs) {
      for (let i = 0; i < n; i++) tmp[i] = -Math.max(Math.abs(v[i]), Math.max(0, Math.abs(u[i]) - hr));
      const ch = huberLstsq([ones, tmp], ptsZ, 0.25, 2);
      if (ch[1] >= 0.16 && ch[1] <= 1.35) {
        const [mh, ph] = errMetrics((i) => ch[0] + ch[1] * tmp[i]);
        if (mh < bh[0]) bh = [mh, ph, ch[0], ch[1], hr];
      }
    }
    if (bh[0] + 0.32 < bestScore) {
      bestName = 'hip'; bestMae = bh[0]; bestP85 = bh[1]; bestScore = bh[0] + 0.32; bestParams = bh.slice(2);
    }
  }

  const maxMae = rectRatio >= 0.85 ? 0.42 : 0.3;
  const maxP85 = rectRatio >= 0.85 ? 0.75 : 0.55;
  if (bestMae > maxMae || bestP85 > maxP85) return null;

  const pad = L + W + 12;
  const splitByRegions = (regs: MultiPoly2[]): SplitFn => (p) => {
    const out: Poly2[] = [];
    for (const reg of regs) out.push(...polyIntersection([p], reg, 0.02));
    return out.length > 0 ? out : [p];
  };

  if (bestName === 'plat') {
    const zc = bestParams[0];
    return { label: 'plat', splitFn: (p) => [p], fnZ: () => zc };
  }
  if (bestName === 'monopente') {
    const [c0, cu, cv] = bestParams;
    return { label: 'monopente', splitFn: (p) => [p], fnZ: (e, nn) => c0 + cu * toU(e, nn) + cv * toV(e, nn) };
  }
  if (bestName === 'gable_u') {
    const [zr, s, v0] = bestParams;
    const regs = [makeHalfPlanePoly(uvToEn, -pad, -pad, pad, v0), makeHalfPlanePoly(uvToEn, -pad, v0, pad, pad)];
    return { label: '2_pans', splitFn: splitByRegions(regs), fnZ: (e, nn) => zr - s * Math.abs(toV(e, nn) - v0) };
  }
  if (bestName === 'gable_v') {
    const [zr, s, u0] = bestParams;
    const regs = [makeHalfPlanePoly(uvToEn, -pad, -pad, u0, pad), makeHalfPlanePoly(uvToEn, u0, -pad, pad, pad)];
    return { label: '2_pans', splitFn: splitByRegions(regs), fnZ: (e, nn) => zr - s * Math.abs(toU(e, nn) - u0) };
  }
  const [zr, s, hr] = bestParams;
  const regs: MultiPoly2[] = [
    [[hr > 1e-3 ? [uvToEn(-hr, 0), uvToEn(hr, 0), uvToEn(hr + pad, pad), uvToEn(-hr - pad, pad)] : [uvToEn(0, 0), uvToEn(pad, pad), uvToEn(-pad, pad)]]],
    [[hr > 1e-3 ? [uvToEn(hr, 0), uvToEn(-hr, 0), uvToEn(-hr - pad, -pad), uvToEn(hr + pad, -pad)] : [uvToEn(0, 0), uvToEn(-pad, -pad), uvToEn(pad, -pad)]]],
    [[[uvToEn(hr, 0), uvToEn(hr + pad, -pad), uvToEn(hr + pad, pad)]]],
    [[[uvToEn(-hr, 0), uvToEn(-hr - pad, pad), uvToEn(-hr - pad, -pad)]]],
  ];
  return {
    label: '4_pans',
    splitFn: splitByRegions(regs),
    fnZ: (e, nn) => zr - s * Math.max(Math.abs(toV(e, nn)), Math.max(0, Math.abs(toU(e, nn)) - hr)),
  };
}

function medianFilter3x3Float(src: Float32Array, w: number, h: number): Float32Array {
  const out = new Float32Array(w * h);
  const buf = new Array<number>(9);
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      let k = 0;
      for (let dr = -1; dr <= 1; dr++) {
        const rr = r + dr < 0 ? 0 : r + dr >= h ? h - 1 : r + dr;
        for (let dc = -1; dc <= 1; dc++) {
          const cc = c + dc < 0 ? 0 : c + dc >= w ? w - 1 : c + dc;
          buf[k++] = src[rr * w + cc];
        }
      }
      buf.sort((a, b) => a - b);
      out[r * w + c] = buf[4];
    }
  }
  return out;
}

function medianFilter3x3Int(src: Int32Array, w: number, h: number): Int32Array {
  const out = new Int32Array(w * h);
  const buf = new Array<number>(9);
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      let k = 0;
      for (let dr = -1; dr <= 1; dr++) {
        const rr = r + dr < 0 ? 0 : r + dr >= h ? h - 1 : r + dr;
        for (let dc = -1; dc <= 1; dc++) {
          const cc = c + dc < 0 ? 0 : c + dc >= w ? w - 1 : c + dc;
          buf[k++] = src[rr * w + cc];
        }
      }
      buf.sort((a, b) => a - b);
      out[r * w + c] = buf[4];
    }
  }
  return out;
}

function ransacMultiplaneRaster(
  mns: Float32Array,
  valid: Uint8Array,
  w: number,
  h: number,
  patchE0: number,
  patchN1: number,
  step: number,
  maxPlanes = 6,
  distThresh = 0.24
): { raster: Float32Array; isMulti: boolean } {
  const filled = fillNodataNearest(mns, valid, w, h);
  const medRef = medianFilter3x3Float(filled, w, h);

  let cx = 0, cy = 0, nTotal = 0;
  let zLo = Infinity, zHi = -Infinity;
  for (let r = 0; r < h; r++) {
    const py = patchN1 - (r + 0.5) * step;
    for (let c = 0; c < w; c++) {
      const i = r * w + c;
      if (!valid[i]) continue;
      cx += patchE0 + (c + 0.5) * step;
      cy += py;
      nTotal++;
      if (medRef[i] < zLo) zLo = medRef[i];
      if (medRef[i] > zHi) zHi = medRef[i];
    }
  }
  if (nTotal < 28) return { raster: medRef, isMulti: false };
  cx /= nTotal; cy /= nTotal;
  zLo -= 0.8; zHi += 0.8;

  let remIdx: number[] = [];
  for (let i = 0; i < w * h; i++) if (valid[i]) remIdx.push(i);
  const rng = new SeededRng(1337 + nTotal);
  const planes: [number, number, number][] = [];
  const minInliers = Math.max(12, Math.floor(nTotal * 0.06));
  let covered = 0;

  for (let p = 0; p < maxPlanes; p++) {
    const m = remIdx.length;
    if (m < minInliers) break;
    const xs = new Float64Array(m), ys = new Float64Array(m), zs = new Float64Array(m);
    for (let k = 0; k < m; k++) {
      const idx = remIdx[k];
      const r = Math.floor(idx / w), c = idx - r * w;
      xs[k] = patchE0 + (c + 0.5) * step - cx;
      ys[k] = patchN1 - (r + 0.5) * step - cy;
      zs[k] = mns[idx];
    }
    let bestCnt = 0;
    let bestCoef: [number, number, number] | null = null;
    const nTrials = Math.min(90, Math.max(35, m >> 1));
    for (let t = 0; t < nTrials; t++) {
      const i0 = rng.int(0, m);
      let i1 = rng.int(0, m - 1); if (i1 >= i0) i1++;
      let i2 = rng.int(0, m - 2);
      if (i2 >= Math.min(i0, i1)) i2++;
      if (i2 >= Math.max(i0, i1)) i2++;
      const dx1 = xs[i1] - xs[i0], dy1 = ys[i1] - ys[i0];
      const dx2 = xs[i2] - xs[i0], dy2 = ys[i2] - ys[i0];
      const det = dx1 * dy2 - dy1 * dx2;
      if (Math.abs(det) < 0.8) continue;
      const dz1 = zs[i1] - zs[i0], dz2 = zs[i2] - zs[i0];
      const a = (dz1 * dy2 - dz2 * dy1) / det;
      const b = (dx1 * dz2 - dx2 * dz1) / det;
      if (a * a + b * b > 1.45 * 1.45) continue;
      const c0 = zs[i0] - a * xs[i0] - b * ys[i0];
      let cnt = 0;
      for (let k = 0; k < m; k++) {
        if (Math.abs(zs[k] - (a * xs[k] + b * ys[k] + c0)) <= distThresh) cnt++;
      }
      if (cnt > bestCnt) { bestCnt = cnt; bestCoef = [a, b, c0]; }
    }
    if (!bestCoef || bestCnt < minInliers) break;
    const inlX = new Float64Array(bestCnt), inlY = new Float64Array(bestCnt), inl1 = new Float64Array(bestCnt).fill(1), inlZ = new Float64Array(bestCnt);
    let q = 0;
    for (let k = 0; k < m; k++) {
      if (Math.abs(zs[k] - (bestCoef[0] * xs[k] + bestCoef[1] * ys[k] + bestCoef[2])) <= distThresh) {
        inlX[q] = xs[k]; inlY[q] = ys[k]; inlZ[q] = zs[k]; q++;
      }
    }
    const ref = huberLstsq([inlX, inlY, inl1], inlZ, 0.18, 2);
    const [a, b, c0] = ref[0] * ref[0] + ref[1] * ref[1] <= 1.5 * 1.5 ? [ref[0], ref[1], ref[2]] : bestCoef;
    planes.push([a, b, c0]);
    const nextRem: number[] = [];
    const cut = distThresh * 1.2;
    for (let k = 0; k < m; k++) {
      if (Math.abs(zs[k] - (a * xs[k] + b * ys[k] + c0)) <= cut) covered++;
      else nextRem.push(remIdx[k]);
    }
    remIdx = nextRem;
    if (covered / nTotal >= 0.9) break;
  }

  if (planes.length < 2 || covered / nTotal < 0.7) return { raster: medRef, isMulti: false };
  let labels: Int32Array = new Int32Array(w * h);
  for (let r = 0; r < h; r++) {
    const ry = patchN1 - (r + 0.5) * step - cy;
    for (let c = 0; c < w; c++) {
      const rx = patchE0 + (c + 0.5) * step - cx;
      const i = r * w + c;
      const mv = medRef[i];
      let bestE = Infinity, bestL = 0;
      for (let p = 0; p < planes.length; p++) {
        const er = Math.abs(planes[p][0] * rx + planes[p][1] * ry + planes[p][2] - mv);
        if (er < bestE) { bestE = er; bestL = p; }
      }
      labels[i] = bestL;
    }
  }
  if (h >= 5 && w >= 5) labels = medianFilter3x3Int(labels, w, h);
  const out = medRef.slice();
  for (let r = 0; r < h; r++) {
    const ry = patchN1 - (r + 0.5) * step - cy;
    for (let c = 0; c < w; c++) {
      const rx = patchE0 + (c + 0.5) * step - cx;
      const i = r * w + c;
      const pl = planes[labels[i]];
      const pv = pl[0] * rx + pl[1] * ry + pl[2];
      if (Math.abs(pv - medRef[i]) <= 0.65) out[i] = Math.max(zLo, Math.min(zHi, pv));
    }
  }
  return { raster: out, isMulti: true };
}

function boundaryEdgesFromPieces(pieces: Poly2[], fnZ: FnZ, mnt: Sampler): Edge3[] {
  const dir = new Map<string, Edge3>();
  const qk = (e: number, n: number) => `${Math.round(e * 1000)}_${Math.round(n * 1000)}`;
  for (const piece of pieces) {
    const { verts, tris } = earcutPoly(piece);
    if (tris.length === 0) continue;
    const nv = verts.length / 2;
    const zs = new Float64Array(nv);
    for (let i = 0; i < nv; i++) {
      const e = verts[i * 2], n = verts[i * 2 + 1];
      zs[i] = Math.max(fnZ(e, n), mnt.sampleScalar(e, n) + 1.6);
    }
    for (let t = 0; t < tris.length; t += 3) {
      const ids = [tris[t], tris[t + 1], tris[t + 2]];
      for (let s = 0; s < 3; s++) {
        const a = ids[s], b = ids[(s + 1) % 3];
        const ka = qk(verts[a * 2], verts[a * 2 + 1]);
        const kb = qk(verts[b * 2], verts[b * 2 + 1]);
        if (ka === kb) continue;
        const rev = `${kb}|${ka}`;
        if (dir.has(rev)) dir.delete(rev);
        else dir.set(`${ka}|${kb}`, [[verts[a * 2], verts[a * 2 + 1], zs[a]], [verts[b * 2], verts[b * 2 + 1], zs[b]]]);
      }
    }
  }
  return Array.from(dir.values());
}

function emitFasciaAndSoffit(
  roofTris: { pos: Float32Array; tris: Int32Array }[],
  roofEdges: Edge3[],
  col: MeshCollector,
  e0: number, n0: number, z0: number, exag: number,
  fasciaM = 0.24
): void {
  const dy = fasciaM * exag;
  for (const { pos, tris } of roofTris) {
    const bPos = pos.slice();
    for (let i = 1; i < bPos.length; i += 3) bPos[i] -= dy;
    const bIdx = new Uint32Array(tris.length);
    for (let t = 0; t < tris.length; t += 3) { bIdx[t] = tris[t]; bIdx[t + 1] = tris[t + 2]; bIdx[t + 2] = tris[t + 1]; }
    col.add(bPos, bIdx, null);
  }
  if (roofEdges.length === 0) return;
  const ne = roofEdges.length;
  const pos = new Float32Array(ne * 12), nor = new Float32Array(ne * 12), idx = new Uint32Array(ne * 6);
  for (let i = 0; i < ne; i++) {
    const [[ea, na, za], [eb, nb, zb]] = roofEdges[i];
    const xa = ea - e0, zag = -(na - n0), xb = eb - e0, zbg = -(nb - n0);
    const dx = xb - xa, dz = zbg - zag, ln = Math.max(1e-4, Math.hypot(dx, dz));
    const nx = -dz / ln, nz = dx / ln;
    const yat = (za - z0) * exag, ybt = (zb - z0) * exag;
    const b = i * 4;
    pos.set([xa, yat - dy, zag, xb, ybt - dy, zbg, xb, ybt, zbg, xa, yat, zag], b * 3);
    nor.set([nx, 0, nz, nx, 0, nz, nx, 0, nz, nx, 0, nz], b * 3);
    idx.set([b, b + 1, b + 2, b, b + 2, b + 3], i * 6);
  }
  col.add(pos, idx, nor);
}

function emitWallsFromEdges(
  edges: Edge3[],
  col: MeshCollector,
  e0: number, n0: number, z0: number, exag: number,
  zFloorMin: number,
  proceduralUv: boolean,
  zUvRef: number
): void {
  if (edges.length === 0) return;
  const ne = edges.length;
  const pos = new Float32Array(ne * 12), nor = new Float32Array(ne * 12), uv = new Float32Array(ne * 8), idx = new Uint32Array(ne * 6);
  const yBot = (zFloorMin - z0) * exag;
  let uCur = 0;
  for (let i = 0; i < ne; i++) {
    const [[ea, na, za], [eb, nb, zb]] = edges[i];
    const xa = ea - e0, zag = -(na - n0), xb = eb - e0, zbg = -(nb - n0);
    const dx = xb - xa, dz = zbg - zag, seg = Math.max(1e-4, Math.hypot(dx, dz));
    const nx = -dz / seg, nz = dx / seg;
    const yat = (za - z0) * exag, ybt = (zb - z0) * exag;
    const b = i * 4;
    pos.set([xa, yBot, zag, xb, yBot, zbg, xb, ybt, zbg, xa, yat, zag], b * 3);
    nor.set([nx, 0, nz, nx, 0, nz, nx, 0, nz, nx, 0, nz], b * 3);
    if (proceduralUv) {
      const u0 = uCur / FACADE_TILE_W_M, u1 = (uCur + seg) / FACADE_TILE_W_M;
      const vb = (zUvRef - zFloorMin) / FACADE_TILE_H_M;
      const vta = (zUvRef - za) / FACADE_TILE_H_M;
      const vtb = (zUvRef - zb) / FACADE_TILE_H_M;
      uv.set([u0, vb, u1, vb, u1, vtb, u0, vta], b * 2);
    } else {
      const ha = Math.max(0, za - zFloorMin), hb = Math.max(0, zb - zFloorMin);
      uv.set([uCur, 0, uCur + seg, 0, uCur + seg, hb, uCur, ha], b * 2);
    }
    uCur += seg;
    idx.set([b, b + 1, b + 2, b, b + 2, b + 3], i * 6);
  }
  col.add(pos, idx, nor, uv);
}

function emitPlanarBuilding(
  wallPoly: Poly2, roofPoly: Poly2, splitFn: SplitFn, fnZ: FnZ, mnt: Sampler,
  roofCol: MeshCollector, fasciaCol: MeshCollector | null, wallCol: MeshCollector,
  e0: number, n0: number, z0: number, exag: number, orthoBbox: BBox,
  zFloorMin: number, hasOverhang: boolean, procUv: boolean, zUvRef: number
): void {
  const [oe0, on0, oe1, on1] = orthoBbox;
  const ow = oe1 - oe0, oh = on1 - on0;
  const roofPieces = splitFn(roofPoly);
  const wallPieces = hasOverhang ? splitFn(wallPoly) : roofPieces;
  const roofTrisPos: { pos: Float32Array; tris: Int32Array }[] = [];

  for (const piece of roofPieces) {
    const { verts, tris } = earcutPoly(piece);
    if (tris.length === 0) continue;
    const nv = verts.length / 2;
    const vPos = new Float32Array(nv * 3), vUv = new Float32Array(nv * 2);
    for (let i = 0; i < nv; i++) {
      const e = verts[i * 2], n = verts[i * 2 + 1];
      const z = Math.max(fnZ(e, n), mnt.sampleScalar(e, n) + 1.6);
      vPos[i * 3] = e - e0; vPos[i * 3 + 1] = (z - z0) * exag; vPos[i * 3 + 2] = -(n - n0);
      vUv[i * 2] = Math.max(0, Math.min(1, (e - oe0) / ow));
      vUv[i * 2 + 1] = Math.max(0, Math.min(1, (on1 - n) / oh));
    }
    let fnx = 0, fny = 0, fnz = 0;
    for (let t = 0; t < tris.length; t += 3) {
      const i0 = tris[t] * 3, i1 = tris[t + 1] * 3, i2 = tris[t + 2] * 3;
      const ax = vPos[i1] - vPos[i0], ay = vPos[i1 + 1] - vPos[i0 + 1], az = vPos[i1 + 2] - vPos[i0 + 2];
      const bx = vPos[i2] - vPos[i0], by = vPos[i2 + 1] - vPos[i0 + 1], bz = vPos[i2 + 2] - vPos[i0 + 2];
      fnx += ay * bz - az * by; fny += az * bx - ax * bz; fnz += ax * by - ay * bx;
    }
    const ln = Math.hypot(fnx, fny, fnz);
    if (ln > 1e-8) { const s = fny >= 0 ? 1 / ln : -1 / ln; fnx *= s; fny *= s; fnz *= s; }
    else { fnx = 0; fny = 1; fnz = 0; }
    const vNor = new Float32Array(nv * 3);
    for (let i = 0; i < nv; i++) { vNor[i * 3] = fnx; vNor[i * 3 + 1] = fny; vNor[i * 3 + 2] = fnz; }
    roofCol.add(vPos, Uint32Array.from(tris), vNor, vUv);
    if (hasOverhang) roofTrisPos.push({ pos: vPos, tris });
  }

  if (hasOverhang && fasciaCol && roofTrisPos.length > 0) {
    emitFasciaAndSoffit(roofTrisPos, boundaryEdgesFromPieces(roofPieces, fnZ, mnt), fasciaCol, e0, n0, z0, exag);
  }
  emitWallsFromEdges(boundaryEdgesFromPieces(wallPieces, fnZ, mnt), wallCol, e0, n0, z0, exag, zFloorMin, procUv, zUvRef);
}

function emitWithCreaseNormals(vPos: Float32Array, vUv: Float32Array, tris: Int32Array, col: MeshCollector, creaseDeg = 22): void {
  const nt = tris.length / 3;
  const nv = vPos.length / 3;
  const fn = new Float32Array(nt * 3), fnu = new Float32Array(nt * 3);
  const vertTris: number[][] = Array.from({ length: nv }, () => []);
  for (let t = 0; t < nt; t++) {
    const a = tris[t * 3], b = tris[t * 3 + 1], c = tris[t * 3 + 2];
    vertTris[a].push(t); vertTris[b].push(t); vertTris[c].push(t);
    const i0 = a * 3, i1 = b * 3, i2 = c * 3;
    const ax = vPos[i1] - vPos[i0], ay = vPos[i1 + 1] - vPos[i0 + 1], az = vPos[i1 + 2] - vPos[i0 + 2];
    const bx = vPos[i2] - vPos[i0], by = vPos[i2 + 1] - vPos[i0 + 1], bz = vPos[i2 + 2] - vPos[i0 + 2];
    const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    fn[t * 3] = nx; fn[t * 3 + 1] = ny; fn[t * 3 + 2] = nz;
    const ln = Math.max(1e-10, Math.hypot(nx, ny, nz));
    fnu[t * 3] = nx / ln; fnu[t * 3 + 1] = ny / ln; fnu[t * 3 + 2] = nz / ln;
  }
  const cosThr = Math.cos((creaseDeg * Math.PI) / 180);
  const outPos = new Float32Array(nt * 9), outUv = new Float32Array(nt * 6), outNor = new Float32Array(nt * 9);
  const outIdx = new Uint32Array(nt * 3);
  for (let t = 0; t < nt; t++) {
    const nix = fnu[t * 3], niy = fnu[t * 3 + 1], niz = fnu[t * 3 + 2];
    for (let k = 0; k < 3; k++) {
      const vi = tris[t * 3 + k], slot = t * 3 + k;
      outIdx[slot] = slot;
      outPos[slot * 3] = vPos[vi * 3]; outPos[slot * 3 + 1] = vPos[vi * 3 + 1]; outPos[slot * 3 + 2] = vPos[vi * 3 + 2];
      outUv[slot * 2] = vUv[vi * 2]; outUv[slot * 2 + 1] = vUv[vi * 2 + 1];
      let sx = 0, sy = 0, sz = 0;
      for (const tj of vertTris[vi]) {
        if (nix * fnu[tj * 3] + niy * fnu[tj * 3 + 1] + niz * fnu[tj * 3 + 2] >= cosThr) {
          sx += fn[tj * 3]; sy += fn[tj * 3 + 1]; sz += fn[tj * 3 + 2];
        }
      }
      const ln = Math.hypot(sx, sy, sz);
      if (ln > 1e-10) { outNor[slot * 3] = sx / ln; outNor[slot * 3 + 1] = sy / ln; outNor[slot * 3 + 2] = sz / ln; }
      else { outNor[slot * 3] = nix; outNor[slot * 3 + 1] = niy; outNor[slot * 3 + 2] = niz; }
    }
  }
  col.add(outPos, outIdx, outNor, outUv);
}

function extractEdges(verts: Float64Array, zs: Float64Array, tris: Int32Array): Edge3[] {
  const dir = new Map<string, Edge3>();
  for (let t = 0; t < tris.length; t += 3) {
    const ids = [tris[t], tris[t + 1], tris[t + 2]];
    for (let s = 0; s < 3; s++) {
      const a = ids[s], b = ids[(s + 1) % 3];
      const rev = `${b}|${a}`;
      if (dir.has(rev)) dir.delete(rev);
      else dir.set(`${a}|${b}`, [[verts[a * 2], verts[a * 2 + 1], zs[a]], [verts[b * 2], verts[b * 2 + 1], zs[b]]]);
    }
  }
  return Array.from(dir.values());
}

function emitComplexMnsBuilding(
  wallPoly: Poly2, roofPoly: Poly2, hasOverhang: boolean,
  mnsPatch: Float32Array, validPatch: Uint8Array, pw: number, ph: number,
  patchE0: number, patchN1: number, mnsStep: number, mnt: Sampler,
  roofCol: MeshCollector, fasciaCol: MeshCollector | null, wallCol: MeshCollector,
  e0: number, n0: number, z0: number, exag: number, orthoBbox: BBox,
  zFloorMin: number, procUv: boolean, zUvRef: number
): 'multi_plans' | 'complexe_lidar' | null {
  let vc = 0;
  for (let i = 0; i < validPatch.length; i++) if (validPatch[i]) vc++;
  if (vc < 6) return null;

  const { raster, isMulti } = ransacMultiplaneRaster(mnsPatch, validPatch, pw, ph, patchE0, patchN1, mnsStep);
  const samplerMns = new GridSampler(raster, pw, ph, patchE0, patchN1, mnsStep, false);
  const area = polyArea(wallPoly);
  const step = area <= 450 ? 0.8 : area <= 1500 ? 1.1 : 1.45;
  const { verts: rV, tris: rT } = triangulatePolyWithInterior(roofPoly, step, true);
  if (rT.length === 0) return null;
  const nv = rV.length / 2;
  const rZs = new Float64Array(nv);
  const vPos = new Float32Array(nv * 3), vUv = new Float32Array(nv * 2);
  const [oe0, on0, oe1, on1] = orthoBbox;
  const ow = oe1 - oe0, oh = on1 - on0;
  for (let i = 0; i < nv; i++) {
    const e = rV[i * 2], n = rV[i * 2 + 1];
    const z = Math.max(samplerMns.sampleScalar(e, n), mnt.sampleScalar(e, n) + 1.6);
    rZs[i] = z;
    vPos[i * 3] = e - e0; vPos[i * 3 + 1] = (z - z0) * exag; vPos[i * 3 + 2] = -(n - n0);
    vUv[i * 2] = Math.max(0, Math.min(1, (e - oe0) / ow));
    vUv[i * 2 + 1] = Math.max(0, Math.min(1, (on1 - n) / oh));
  }
  emitWithCreaseNormals(vPos, vUv, rT, roofCol, 22);

  let wallEdges: Edge3[];
  if (hasOverhang && fasciaCol) {
    const roofEdges = extractEdges(rV, rZs, rT);
    emitFasciaAndSoffit([{ pos: vPos, tris: rT }], roofEdges, fasciaCol, e0, n0, z0, exag);
    const { verts: wV, tris: wT } = triangulatePolyWithInterior(wallPoly, step, true);
    if (wT.length > 0) {
      const wZs = new Float64Array(wV.length / 2);
      for (let i = 0; i < wZs.length; i++) {
        wZs[i] = Math.max(samplerMns.sampleScalar(wV[i * 2], wV[i * 2 + 1]), mnt.sampleScalar(wV[i * 2], wV[i * 2 + 1]) + 1.6);
      }
      wallEdges = extractEdges(wV, wZs, wT);
    } else wallEdges = roofEdges;
  } else {
    wallEdges = extractEdges(rV, rZs, rT);
  }
  emitWallsFromEdges(wallEdges, wallCol, e0, n0, z0, exag, zFloorMin, procUv, zUvRef);
  return isMulti ? 'multi_plans' : 'complexe_lidar';
}

function buildingFallbackZ(props: Record<string, unknown>, zGMed: number, zGMax: number) {
  const hRaw = Number(props.hauteur);
  const hBd = Number.isFinite(hRaw) && hRaw > 0.5 ? hRaw : null;
  const maxRaw = Number(props.altitude_maximale_toit);
  const zTMax = props.altitude_maximale_toit != null && Number.isFinite(maxRaw) && maxRaw > -200 ? maxRaw : null;
  const minRaw = Number(props.altitude_minimale_toit);
  const zTMin = props.altitude_minimale_toit != null && Number.isFinite(minRaw) && minRaw > -200 ? minRaw : null;
  const zf = zTMax ?? zTMin ?? (hBd !== null ? zGMed + hBd : zGMed + 5.5);
  return { zFallback: Math.max(zf, zGMax + 2), hBd, zTMin, zTMax };
}

function simplifyPoly(poly: Poly2, tol: number): Poly2 {
  const ext = simplifyRingRDP(poly[0], tol);
  const rings: Poly2 = [ext.length >= 3 ? ext : poly[0]];
  for (let i = 1; i < poly.length; i++) {
    const h = simplifyRingRDP(poly[i], tol);
    rings.push(h.length >= 3 ? h : poly[i]);
  }
  return orientPoly(rings);
}

export function buildBuildings(args: {
  featuresL93: GeoJSON.Feature[];
  parcelMp: MultiPoly2;
  innerBbox: BBox;
  outerEnabled: boolean;
  outerBbox: BBox;
  mntSampler: Sampler;
  mnsGrid: Float32Array | null;
  mnsValid: Uint8Array | null;
  mnsW: number;
  mnsH: number;
  mnsBbox: BBox;
  orthoBbox: BBox;
  e0: number;
  n0: number;
  z0: number;
  exag: number;
  lodMode: string;
  buildingsStyle: string;
  parcelBuildingsMode: string;
  roofOverhangM: number;
  distantFeaturesL93?: GeoJSON.Feature[];
  distantRadiusM?: number;
}): BuildingBuildResult {
  const {
    featuresL93, parcelMp, innerBbox, outerEnabled, outerBbox, mntSampler,
    mnsGrid, mnsValid, mnsW, mnsH, mnsBbox, orthoBbox, e0, n0, z0, exag,
    lodMode, buildingsStyle, parcelBuildingsMode, roofOverhangM,
    distantFeaturesL93, distantRadiusM = 1200,
  } = args;

  const result: BuildingBuildResult = {
    neighborsRoofs: null, neighborsFascia: null,
    neighborsWalls: { enduit: null, pierre: null, bois: null },
    neighborsWallsPlain: { enduit: null, pierre: null, bois: null },
    parcelRoofs: null, parcelFascia: null, parcelWalls: null,
    distantRoofs: null, distantWalls: null,
    emittedCleabs: new Set(), coreGeoms: [],
    countTotal: 0, countOnParcel: 0, countDistant: 0,
    roofStats: { '2_pans': 0, '4_pans': 0, monopente: 0, plat: 0, multi_plans: 0, complexe_lidar: 0, lod1_bdtopo: 0 },
  };

  const [ie0, in0, ie1, in1] = innerBbox;
  const soloBox: MultiPoly2 = [boxPoly(ie0 + 0.4, in0 + 0.4, ie1 - 0.4, in1 - 0.4)];
  const inInner = (x: number, y: number) => x >= ie0 && x <= ie1 && y >= in0 && y <= in1;

  const parsed: { props: Record<string, unknown>; poly: Poly2; onParcel: boolean; cleabs: string }[] = [];
  const allPolys: Poly2[] = [];
  const allBoxes: BBox[] = [];

  for (const feat of featuresL93) {
    let mp = geojsonToMultiPoly(feat.geometry, 0.5);
    if (mp.length === 0) continue;
    let area = multiPolyArea(mp);
    if (area < 4) continue;
    const props = (feat.properties || {}) as Record<string, unknown>;
    const cleabs = String(props.cleabs ?? '');

    if (outerEnabled) {
      const [cx, cy] = multiPolyCentroid(mp);
      if (!inInner(cx, cy)) continue;
    } else {
      mp = polyIntersection(mp, soloBox, 0.5);
      area = multiPolyArea(mp);
      if (area < 4) continue;
    }

    let onParcel = false;
    if (parcelMp.length > 0) {
      const inter = polyIntersection(mp, parcelMp, 0.05);
      if (multiPolyArea(inter) / Math.max(area, 1e-3) >= 0.35) onParcel = true;
    }
    result.coreGeoms.push(mp);
    if (cleabs) result.emittedCleabs.add(cleabs);

    for (const rawPoly of mp) {
      if (polyArea(rawPoly) < 4) continue;
      const simp = simplifyPoly(rawPoly, 0.05);
      const poly = polyArea(simp) >= 3.5 ? simp : orientPoly(rawPoly);
      parsed.push({ props, poly, onParcel, cleabs });
      allPolys.push(poly);
      allBoxes.push(polyBBox(poly));
    }
  }

  const useMns = lodMode === 'lod2' && mnsGrid !== null && mnsValid !== null && mnsW > 0 && mnsH > 0;
  const [me0, , me1, mn1] = mnsBbox;
  const mnsStep = useMns ? (me1 - me0) / mnsW : 0.5;

  const nRoof = new MeshCollector();
  const nFascia = new MeshCollector();
  const nWalls: Record<WallMatKey, MeshCollector> = { enduit: new MeshCollector(), pierre: new MeshCollector(), bois: new MeshCollector() };
  const nWallsPlain: Record<WallMatKey, MeshCollector> = { enduit: new MeshCollector(), pierre: new MeshCollector(), bois: new MeshCollector() };
  const pRoof = new MeshCollector();
  const pFascia = new MeshCollector();
  const pWalls = new MeshCollector();

  const isProc = buildingsStyle === 'procedural';
  const counted = new Set<string>();
  const ovClamped = Math.max(0, Math.min(0.9, roofOverhangM));

  for (let idx = 0; idx < parsed.length; idx++) {
    const { props, poly, onParcel, cleabs } = parsed[idx];
    if (onParcel && parcelBuildingsMode === 'exclude') continue;

    const matKey = classifyWallMaterial(props);
    const zgList = poly[0].map(([e, n]) => mntSampler.sampleScalar(e, n));
    const zGMin = Math.min(...zgList);
    const zGMax = Math.max(...zgList);
    const zGMed = medianSorted(zgList);
    const zFloorMin = zGMin - 2.5;
    const fb = buildingFallbackZ(props, zGMed, zGMax);
    let zFallback = fb.zFallback;
    const estH = Math.max(2, zFallback - zGMed);
    const useProcUv = isProc && !onParcel && estH >= 3.8;

    const targetRoof = onParcel ? pRoof : nRoof;
    const targetFascia = onParcel ? pFascia : nFascia;
    const targetWall = onParcel ? pWalls : useProcUv ? nWalls[matKey] : nWallsPlain[matKey];

    let emitted = false;
    if (useMns && mnsGrid && mnsValid) {
      const [minx, miny, maxx, maxy] = allBoxes[idx];
      const padPx = Math.max(2, Math.ceil(ovClamped / mnsStep) + 2);
      const c0 = Math.max(0, Math.floor((minx - me0) / mnsStep) - padPx);
      const c1 = Math.min(mnsW, Math.ceil((maxx - me0) / mnsStep) + padPx);
      const r0 = Math.max(0, Math.floor((mn1 - maxy) / mnsStep) - padPx);
      const r1 = Math.min(mnsH, Math.ceil((mn1 - miny) / mnsStep) + padPx);
      const pw = c1 - c0, ph = r1 - r0;

      if (pw >= 2 && ph >= 2) {
        const subMns = new Float32Array(pw * ph);
        const goodCore = new Uint8Array(pw * ph);
        const goodAll = new Uint8Array(pw * ph);
        const erodedMp = offsetPolyInward(poly, 0.45);
        const useEroded = erodedMp.length > 0 && multiPolyArea(erodedMp) >= 4;

        let zUpper = zFallback + 5.5;
        if (fb.zTMax !== null && fb.zTMin !== null && fb.zTMax > fb.zTMin + 0.5) zUpper = fb.zTMax + 4;
        else if (fb.hBd !== null) zUpper = Math.max(zUpper, zGMax + fb.hBd + 7);

        let nCore = 0, nAll = 0;
        const patchE0 = me0 + c0 * mnsStep;
        const patchN1 = mn1 - r0 * mnsStep;
        for (let r = 0; r < ph; r++) {
          const pn = patchN1 - (r + 0.5) * mnsStep;
          const gr = r0 + r;
          for (let c = 0; c < pw; c++) {
            const pe = patchE0 + (c + 0.5) * mnsStep;
            const gi = gr * mnsW + (c0 + c);
            const li = r * pw + c;
            const mv = mnsGrid[gi];
            subMns[li] = mv;
            if (!mnsValid[gi]) continue;
            if (!pointInPoly(pe, pn, poly)) continue;
            const zg = mntSampler.sampleScalar(pe, pn);
            if (mv < zg + 1.5 || mv > zUpper) continue;
            goodAll[li] = 1; nAll++;
            if (useEroded) {
              for (const ep of erodedMp) {
                if (pointInPoly(pe, pn, ep)) { goodCore[li] = 1; nCore++; break; }
              }
            } else { goodCore[li] = 1; nCore++; }
          }
        }

        const fitMask = nCore >= 8 ? goodCore : goodAll;
        const fitCnt = nCore >= 8 ? nCore : nAll;
        if (fitCnt >= 8) {
          const rawZ: number[] = [];
          for (let i = 0; i < pw * ph; i++) if (fitMask[i]) rawZ.push(subMns[i]);
          const med = medianSorted(rawZ);
          const mad = medianSorted(rawZ.map((v) => Math.abs(v - med)));
          let loCut = -Infinity, hiCut = Infinity;
          if (mad > 0.05) {
            hiCut = med + Math.max(4.5, 4 * 1.4826 * mad);
            loCut = med - Math.max(5, 4.5 * 1.4826 * mad);
          }
          const eList: number[] = [], nList: number[] = [], zList: number[] = [];
          const goodClean = new Uint8Array(pw * ph);
          for (let r = 0; r < ph; r++) {
            const pn = patchN1 - (r + 0.5) * mnsStep;
            for (let c = 0; c < pw; c++) {
              const li = r * pw + c;
              if (!fitMask[li]) continue;
              const mv = subMns[li];
              if (mv >= loCut && mv <= hiCut) {
                goodClean[li] = 1;
                eList.push(patchE0 + (c + 0.5) * mnsStep);
                nList.push(pn);
                zList.push(mv);
              }
            }
          }
          if (zList.length < 6) {
            eList.length = 0; nList.length = 0; zList.length = 0;
            for (let r = 0; r < ph; r++) {
              const pn = patchN1 - (r + 0.5) * mnsStep;
              for (let c = 0; c < pw; c++) {
                const li = r * pw + c;
                if (!fitMask[li]) continue;
                goodClean[li] = 1;
                eList.push(patchE0 + (c + 0.5) * mnsStep); nList.push(pn); zList.push(subMns[li]);
              }
            }
          }

          const fitted = fitParametricRoof(poly, Float64Array.from(eList), Float64Array.from(nList), Float64Array.from(zList));
          if (fitted) {
            const wantOv = ovClamped >= 0.05 && (fitted.label === '2_pans' || fitted.label === '4_pans' || fitted.label === 'monopente');
            const roofPoly = wantOv ? expandRoofAvoidingNeighbors(poly, ovClamped, allPolys, allBoxes, idx) : poly;
            const hasOv = wantOv && polyArea(roofPoly) > polyArea(poly) + 0.1;
            emitPlanarBuilding(
              poly, roofPoly, fitted.splitFn, fitted.fnZ, mntSampler,
              targetRoof, targetFascia, targetWall, e0, n0, z0, exag, orthoBbox,
              zFloorMin, hasOv, useProcUv, zGMax
            );
            result.roofStats[fitted.label] = (result.roofStats[fitted.label] || 0) + 1;
            emitted = true;
          } else {
            const mean = zList.reduce((a, b) => a + b, 0) / zList.length;
            const std = Math.sqrt(zList.reduce((a, b) => a + (b - mean) ** 2, 0) / zList.length);
            const wantOv = ovClamped >= 0.05 && std > 0.65;
            const ovVal = wantOv ? Math.min(ovClamped, 0.45) : 0;
            const roofPoly = wantOv ? expandRoofAvoidingNeighbors(poly, ovVal, allPolys, allBoxes, idx) : poly;
            const hasOv = wantOv && polyArea(roofPoly) > polyArea(poly) + 0.1;
            const kind = emitComplexMnsBuilding(
              poly, roofPoly, hasOv, subMns, goodClean, pw, ph, patchE0, patchN1, mnsStep,
              mntSampler, targetRoof, targetFascia, targetWall, e0, n0, z0, exag, orthoBbox,
              zFloorMin, useProcUv, zGMax
            );
            if (kind) { result.roofStats[kind] = (result.roofStats[kind] || 0) + 1; emitted = true; }
          }
        } else if (nAll >= 2) {
          const vals: number[] = [];
          for (let i = 0; i < pw * ph; i++) if (goodAll[i]) vals.push(subMns[i]);
          zFallback = Math.max(medianSorted(vals), zGMax + 2);
        }
      }
    }

    if (!emitted) {
      const zf = zFallback;
      emitPlanarBuilding(
        poly, poly, (p) => [p], () => zf, mntSampler,
        targetRoof, null, targetWall, e0, n0, z0, exag, orthoBbox,
        zFloorMin, false, useProcUv, zGMax
      );
      result.roofStats.lod1_bdtopo += 1;
    }

    const cid = cleabs || `idx_${idx}`;
    if (!counted.has(cid)) {
      counted.add(cid);
      result.countTotal++;
      if (onParcel) result.countOnParcel++;
    }
  }

  // Couronne lointaine LOD1
  if (outerEnabled && distantFeaturesL93 && distantFeaturesL93.length > 0) {
    const dRoof = new MeshCollector(), dWall = new MeshCollector();
    const [oe0, on0, oe1, on1] = outerBbox;
    const rSq = distantRadiusM * distantRadiusM;
    for (const feat of distantFeaturesL93) {
      const props = (feat.properties || {}) as Record<string, unknown>;
      const cleabs = String(props.cleabs ?? '');
      if (cleabs && result.emittedCleabs.has(cleabs)) continue;
      const mp = geojsonToMultiPoly(feat.geometry, 18);
      if (mp.length === 0) continue;
      const [cx, cy] = multiPolyCentroid(mp);
      if (inInner(cx, cy)) continue;
      if (cx < oe0 + 12 || cx > oe1 - 12 || cy < on0 + 12 || cy > on1 - 12) continue;
      if ((cx - e0) ** 2 + (cy - n0) ** 2 > rSq) continue;
      let added = false;
      for (const rawPoly of mp) {
        const simp = simplifyPoly(rawPoly, 0.25);
        const poly = polyArea(simp) >= 16 ? simp : rawPoly;
        const zgs = poly[0].map(([e, n]) => mntSampler.sampleScalar(e, n));
        const zgMin = Math.min(...zgs), zgMax = Math.max(...zgs), zgMed = medianSorted(zgs);
        const { zFallback } = buildingFallbackZ(props, zgMed, zgMax);
        emitPlanarBuilding(
          poly, poly, (p) => [p], () => zFallback, mntSampler,
          dRoof, null, dWall, e0, n0, z0, exag, outerBbox,
          zgMin - 6, false, false, zgMax
        );
        added = true;
      }
      if (added) result.countDistant++;
    }
    result.distantRoofs = dRoof.build();
    result.distantWalls = dWall.build();
  }

  result.neighborsRoofs = nRoof.build();
  result.neighborsFascia = nFascia.build();
  for (const k of ['enduit', 'pierre', 'bois'] as const) {
    result.neighborsWalls[k] = nWalls[k].build();
    result.neighborsWallsPlain[k] = nWallsPlain[k].build();
  }
  result.parcelRoofs = pRoof.build();
  result.parcelFascia = pFascia.build();
  result.parcelWalls = pWalls.build();
  return result;
}
