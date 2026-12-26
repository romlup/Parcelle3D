/**
 * Construction des maillages terrain double zone cousu (jusqu'à 20 km), découpe/aplatissement
 * exact de la parcelle sans fissure, tangentes normal map, socle diorama et repères parcelle.
 */

import {
  type BBox,
  boxesIntersect,
  boxPoly,
  densifyRing,
  earcutPoly,
  type MultiPoly2,
  multiPolyArea,
  multiPolyBBox,
  orientRing,
  polyArea,
  polyBBox,
  polyDifference,
  polyIntersection,
  triangulatePolyWithInterior,
} from './geo2d';
import { computeSmoothNormals, makeMeshData, MeshCollector, type MeshData } from './glbWriter';

export interface DualGridSpec {
  e0: number;
  n0: number;
  innerSize: number;
  innerStep: number;
  innerN: number;
  innerBbox: BBox;
  innerWmsBbox: BBox;
  outerEnabled: boolean;
  outerSize: number;
  outerStep: number;
  outerN: number;
  marginOuter: number;
  innerCellsOuter: number;
  subdivK: number;
  outerBbox: BBox;
  outerWmsBbox: BBox;
}

export function planDualGrid(
  centerE: number,
  centerN: number,
  innerSizeReq: number,
  innerStepReq: number,
  outerEnabled: boolean,
  outerSizeReq: number,
  maxInnerN = 520,
  targetOuterN = 210
): DualGridSpec {
  const iReq = Math.max(100, Math.min(1200, innerSizeReq));
  const innerStep = Math.max(0.5, innerStepReq, iReq / maxInnerN);

  if (!outerEnabled) {
    const innerN = Math.min(maxInnerN, Math.max(40, Math.round(iReq / innerStep)));
    const innerSize = innerN * innerStep;
    const ie0 = centerE - innerSize / 2, in0 = centerN - innerSize / 2;
    const ie1 = centerE + innerSize / 2, in1 = centerN + innerSize / 2;
    const hs = innerStep / 2;
    const ib: BBox = [ie0, in0, ie1, in1];
    const iwb: BBox = [ie0 - hs, in0 - hs, ie1 + hs, in1 + hs];
    return {
      e0: centerE, n0: centerN, innerSize, innerStep, innerN, innerBbox: ib, innerWmsBbox: iwb,
      outerEnabled: false, outerSize: innerSize, outerStep: innerStep, outerN: innerN,
      marginOuter: 0, innerCellsOuter: innerN, subdivK: 1, outerBbox: ib, outerWmsBbox: iwb,
    };
  }

  const oReq = Math.max(600, Math.min(20000, Math.max(outerSizeReq, iReq * 1.8)));
  let effTarget = targetOuterN;
  if (oReq > 6000) {
    const tOut = Math.min(1, (oReq - 6000) / 14000);
    effTarget = Math.max(targetOuterN, Math.round(targetOuterN + tOut * 170));
  }
  const outerStepApprox = Math.max(oReq / effTarget, 4 * innerStep);
  const k = Math.max(2, Math.round(outerStepApprox / innerStep));
  const outerStep = k * innerStep;

  const minInnerCells = outerStep >= 40 ? 3 : outerStep >= 25 ? 4 : 6;
  let innerCellsOuter = Math.max(minInnerCells, Math.round(iReq / outerStep));
  let innerN = innerCellsOuter * k;
  while (innerN > maxInnerN && innerCellsOuter > 2) {
    innerCellsOuter -= 1;
    innerN = innerCellsOuter * k;
  }

  const innerSize = innerCellsOuter * outerStep;
  const marginOuter = Math.max(6, Math.round((oReq / outerStep - innerCellsOuter) / 2));
  const outerN = innerCellsOuter + 2 * marginOuter;
  const outerSize = outerN * outerStep;

  const ie0 = centerE - innerSize / 2, in0 = centerN - innerSize / 2;
  const ie1 = centerE + innerSize / 2, in1 = centerN + innerSize / 2;
  const oe0 = centerE - outerSize / 2, on0 = centerN - outerSize / 2;
  const oe1 = centerE + outerSize / 2, on1 = centerN + outerSize / 2;
  const hi = innerStep / 2, ho = outerStep / 2;
  return {
    e0: centerE, n0: centerN, innerSize, innerStep, innerN,
    innerBbox: [ie0, in0, ie1, in1], innerWmsBbox: [ie0 - hi, in0 - hi, ie1 + hi, in1 + hi],
    outerEnabled: true, outerSize, outerStep, outerN, marginOuter, innerCellsOuter, subdivK: k,
    outerBbox: [oe0, on0, oe1, on1], outerWmsBbox: [oe0 - ho, on0 - ho, oe1 + ho, on1 + ho],
  };
}

export class GridSampler {
  readonly data: Float32Array;
  readonly w: number;
  readonly h: number;
  readonly eMin: number;
  readonly nMax: number;
  readonly step: number;
  readonly offset: number;
  readonly eMax: number;
  readonly nMin: number;

  constructor(data: Float32Array, w: number, h: number, eMin: number, nMax: number, step: number, edgeCenter = true) {
    this.data = data;
    this.w = w;
    this.h = h;
    this.eMin = eMin;
    this.nMax = nMax;
    this.step = step;
    this.offset = edgeCenter ? 0 : 0.5;
    this.eMax = eMin + (w - (edgeCenter ? 1 : 0)) * step;
    this.nMin = nMax - (h - (edgeCenter ? 1 : 0)) * step;
  }

  sampleScalar(e: number, n: number): number {
    const fc = Math.max(0, Math.min(this.w - 1.000001, (e - this.eMin) / this.step - this.offset));
    const fr = Math.max(0, Math.min(this.h - 1.000001, (this.nMax - n) / this.step - this.offset));
    const c0 = Math.floor(fc), r0 = Math.floor(fr);
    const c1 = Math.min(c0 + 1, this.w - 1), r1 = Math.min(r0 + 1, this.h - 1);
    const dc = fc - c0, dr = fr - r0;
    const v0 = this.data[r0 * this.w + c0] * (1 - dc) + this.data[r0 * this.w + c1] * dc;
    const v1 = this.data[r1 * this.w + c0] * (1 - dc) + this.data[r1 * this.w + c1] * dc;
    return v0 * (1 - dr) + v1 * dr;
  }
}

export class MultiGridSampler {
  constructor(private inner: GridSampler, private outer: GridSampler | null = null) {}
  sampleScalar(e: number, n: number): number {
    if (!this.outer) return this.inner.sampleScalar(e, n);
    if (e >= this.inner.eMin && e <= this.inner.eMax && n >= this.inner.nMin && n <= this.inner.nMax) {
      return this.inner.sampleScalar(e, n);
    }
    return this.outer.sampleScalar(e, n);
  }
}

export function computeTangentsFromNormals(normals: Float32Array): Float32Array {
  const n = Math.floor(normals.length / 3);
  const out = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    const nx = normals[i * 3], ny = normals[i * 3 + 1], nz = normals[i * 3 + 2];
    const tx = 1 - nx * nx, ty = -nx * ny, tz = -nx * nz;
    const ln = Math.sqrt(tx * tx + ty * ty + tz * tz + 1e-12);
    out[i * 4] = tx / ln; out[i * 4 + 1] = ty / ln; out[i * 4 + 2] = tz / ln; out[i * 4 + 3] = 1;
  }
  return out;
}

export function stitchDualElevations(spec: DualGridSpec, inner: Float32Array, outer: Float32Array): void {
  const iw = spec.innerN + 1;
  const ow = spec.outerN + 1;
  const m = spec.marginOuter;
  const nc = spec.innerCellsOuter;
  const k = spec.subdivK;

  const diffs: number[] = [];
  for (const jr of [0, nc]) {
    const d: number[] = [];
    for (let j = 0; j <= nc; j++) {
      const target = inner[jr * k * iw + j * k];
      d.push(target - outer[(m + jr) * ow + (m + j)]);
      outer[(m + jr) * ow + (m + j)] = target;
    }
    d.sort((a, b) => a - b);
    diffs.push(d[d.length >> 1]);
  }
  for (const jc of [0, nc]) {
    const d: number[] = [];
    for (let j = 0; j <= nc; j++) {
      const target = inner[j * k * iw + jc * k];
      d.push(target - outer[(m + j) * ow + (m + jc)]);
      outer[(m + j) * ow + (m + jc)] = target;
    }
    d.sort((a, b) => a - b);
    diffs.push(d[d.length >> 1]);
  }
  diffs.sort((a, b) => a - b);
  const bias = diffs.length > 0 ? diffs[diffs.length >> 1] : 0;
  if (Math.abs(bias) > 0.05 && Math.abs(bias) < 8) {
    for (const [ring, w] of [[1, 0.72], [2, 0.42], [3, 0.18]] as const) {
      const rt = m - ring, rb = m + nc + ring, cl = m - ring, cr = m + nc + ring;
      const bw = bias * w;
      if (rt >= 0) for (let c = Math.max(0, cl); c <= Math.min(ow - 1, cr); c++) outer[rt * ow + c] += bw;
      if (rb < ow) for (let c = Math.max(0, cl); c <= Math.min(ow - 1, cr); c++) outer[rb * ow + c] += bw;
      if (cl >= 0) for (let r = Math.max(0, rt + 1); r < Math.min(ow, rb); r++) outer[r * ow + cl] += bw;
      if (cr < ow) for (let r = Math.max(0, rt + 1); r < Math.min(ow, rb); r++) outer[r * ow + cr] += bw;
    }
  }

  const taper = spec.innerN > 20 ? [1.0, 0.65, 0.3] : [1.0];
  for (let j = 0; j < nc; j++) {
    const i0 = j * k, i1 = (j + 1) * k;
    for (let s = 0; s <= k; s++) {
      const t = s / k;
      const lnN = inner[i0] * (1 - t) + inner[i1] * t;
      const lnS = inner[(iw - 1) * iw + i0] * (1 - t) + inner[(iw - 1) * iw + i1] * t;
      const lnW = inner[i0 * iw] * (1 - t) + inner[i1 * iw] * t;
      const lnE = inner[i0 * iw + (iw - 1)] * (1 - t) + inner[i1 * iw + (iw - 1)] * t;
      for (let d = 0; d < taper.length; d++) {
        const w = taper[d];
        const aN = d * iw + i0 + s; inner[aN] = inner[aN] * (1 - w) + lnN * w;
        const aS = (iw - 1 - d) * iw + i0 + s; inner[aS] = inner[aS] * (1 - w) + lnS * w;
        const aW = (i0 + s) * iw + d; inner[aW] = inner[aW] * (1 - w) + lnW * w;
        const aE = (i0 + s) * iw + (iw - 1 - d); inner[aE] = inner[aE] * (1 - w) + lnE * w;
      }
    }
  }
  for (let j = 0; j < nc; j++) {
    const i0 = j * k;
    const oN0 = outer[m * ow + m + j], oN1 = outer[m * ow + m + j + 1];
    const oS0 = outer[(m + nc) * ow + m + j], oS1 = outer[(m + nc) * ow + m + j + 1];
    const oW0 = outer[(m + j) * ow + m], oW1 = outer[(m + j + 1) * ow + m];
    const oE0 = outer[(m + j) * ow + m + nc], oE1 = outer[(m + j + 1) * ow + m + nc];
    for (let s = 0; s <= k; s++) {
      const t = s / k;
      inner[i0 + s] = oN0 * (1 - t) + oN1 * t;
      inner[(iw - 1) * iw + i0 + s] = oS0 * (1 - t) + oS1 * t;
      inner[(i0 + s) * iw] = oW0 * (1 - t) + oW1 * t;
      inner[(i0 + s) * iw + (iw - 1)] = oE0 * (1 - t) + oE1 * t;
    }
  }
}

export function buildGridMesh(
  elev: Float32Array,
  w: number,
  h: number,
  bbox: BBox,
  e0: number,
  n0: number,
  z0: number,
  exag: number,
  holeRange: [number, number] | null = null,
  withTangents = false
): MeshData {
  const [be0, bn0, be1, bn1] = bbox;
  const ncR = h - 1, ncC = w - 1;
  const fullPos = new Float32Array(w * h * 3);
  const fullUv = new Float32Array(w * h * 2);
  for (let r = 0; r < h; r++) {
    const v = r / ncR;
    const z = -(bn1 - v * (bn1 - bn0) - n0);
    for (let c = 0; c < w; c++) {
      const u = c / ncC;
      const x = be0 + u * (be1 - be0) - e0;
      const i = r * w + c;
      fullPos[i * 3] = x;
      fullPos[i * 3 + 1] = (elev[i] - z0) * exag;
      fullPos[i * 3 + 2] = z;
      fullUv[i * 2] = u;
      fullUv[i * 2 + 1] = v;
    }
  }

  const idxList: number[] = [];
  for (let r = 0; r < ncR; r++) {
    for (let c = 0; c < ncC; c++) {
      if (holeRange && r >= holeRange[0] && r < holeRange[1] && c >= holeRange[0] && c < holeRange[1]) continue;
      const p00 = r * w + c;
      idxList.push(p00, p00 + w, p00 + 1, p00 + 1, p00 + w, p00 + w + 1);
    }
  }

  let pos = fullPos;
  let uv = fullUv;
  let indices = Uint32Array.from(idxList);

  if (holeRange) {
    const remap = new Int32Array(w * h).fill(-1);
    let next = 0;
    for (let i = 0; i < indices.length; i++) {
      const vi = indices[i];
      if (remap[vi] < 0) remap[vi] = next++;
      indices[i] = remap[vi];
    }
    pos = new Float32Array(next * 3);
    uv = new Float32Array(next * 2);
    for (let i = 0; i < w * h; i++) {
      const ni = remap[i];
      if (ni >= 0) {
        pos[ni * 3] = fullPos[i * 3]; pos[ni * 3 + 1] = fullPos[i * 3 + 1]; pos[ni * 3 + 2] = fullPos[i * 3 + 2];
        uv[ni * 2] = fullUv[i * 2]; uv[ni * 2 + 1] = fullUv[i * 2 + 1];
      }
    }
  }
  const normals = computeSmoothNormals(pos, indices);
  const tangents = withTangents ? computeTangentsFromNormals(normals) : null;
  return makeMeshData(pos, indices, normals, uv, tangents);
}

function makeNormalSamplers(elev: Float32Array, w: number, h: number, bbox: BBox, exag: number) {
  const step = (bbox[2] - bbox[0]) / (w - 1);
  const nx = new Float32Array(w * h), ny = new Float32Array(w * h), nz = new Float32Array(w * h);
  for (let r = 0; r < h; r++) {
    const r0 = r > 0 ? r - 1 : 0, r1 = r + 1 < h ? r + 1 : h - 1;
    const dr = (r1 - r0) * step;
    for (let c = 0; c < w; c++) {
      const c0 = c > 0 ? c - 1 : 0, c1 = c + 1 < w ? c + 1 : w - 1;
      const dc = (c1 - c0) * step;
      const gx = ((elev[r * w + c1] - elev[r * w + c0]) * exag) / dc;
      const gz = ((elev[r1 * w + c] - elev[r0 * w + c]) * exag) / dr;
      const inv = 1 / Math.sqrt(gx * gx + 1 + gz * gz + 1e-12);
      const i = r * w + c;
      nx[i] = -gx * inv; ny[i] = inv; nz[i] = -gz * inv;
    }
  }
  const sx = new GridSampler(nx, w, h, bbox[0], bbox[3], step, true);
  const sy = new GridSampler(ny, w, h, bbox[0], bbox[3], step, true);
  const sz = new GridSampler(nz, w, h, bbox[0], bbox[3], step, true);
  return (e: number, n: number): [number, number, number] => {
    const a = sx.sampleScalar(e, n), b = sy.sampleScalar(e, n), c = sz.sampleScalar(e, n);
    const inv = 1 / Math.sqrt(a * a + b * b + c * c + 1e-12);
    return [a * inv, b * inv, c * inv];
  };
}

export function buildSplitCoreTerrain(
  elev: Float32Array,
  w: number,
  h: number,
  bbox: BBox,
  parcelMp: MultiPoly2,
  mode: 'merged' | 'separate' | 'cutout' | 'flatten',
  padZM: number | null,
  e0: number,
  n0: number,
  z0: number,
  exag: number,
  withTangents: boolean
): { outer: MeshData; parcel: MeshData | null } {
  if (mode === 'merged' || parcelMp.length === 0) {
    return { outer: buildGridMesh(elev, w, h, bbox, e0, n0, z0, exag, null, withTangents), parcel: null };
  }
  const [be0, bn0, be1, bn1] = bbox;
  const bw = be1 - be0, bh = bn1 - bn0;
  const ncR = h - 1, ncC = w - 1;
  const step = bw / ncC;
  const safeBox = boxPoly(be0 + step, bn0 + step, be1 - step, bn1 - step);
  const pClip = polyIntersection(parcelMp, [safeBox], 1e-3);
  if (pClip.length === 0 || multiPolyArea(pClip) < 1) {
    return { outer: buildGridMesh(elev, w, h, bbox, e0, n0, z0, exag, null, withTangents), parcel: null };
  }

  const sampler = new GridSampler(elev, w, h, be0, bn1, step, true);
  const sampleNor = makeNormalSamplers(elev, w, h, bbox, exag);
  const pBbox = multiPolyBBox(pClip);
  const cStart = Math.max(1, Math.floor((pBbox[0] - be0) / step) - 1);
  const cEnd = Math.min(ncC - 1, Math.ceil((pBbox[2] - be0) / step) + 1);
  const rStart = Math.max(1, Math.floor((bn1 - pBbox[3]) / step) - 1);
  const rEnd = Math.min(ncR - 1, Math.ceil((bn1 - pBbox[1]) / step) + 1);

  const qState = new Uint8Array(ncR * ncC); // 0 ext, 1 int, 2 border
  const borderPieces: { out: MultiPoly2; inside: MultiPoly2 }[] = [];
  const wantParcel = mode === 'separate' || mode === 'flatten';
  const cellArea = step * step;

  for (let r = rStart; r < rEnd; r++) {
    const qn1 = bn1 - r * step, qn0 = bn1 - (r + 1) * step;
    for (let c = cStart; c < cEnd; c++) {
      const qe0 = be0 + c * step, qe1 = be0 + (c + 1) * step;
      if (!boxesIntersect([qe0, qn0, qe1, qn1], pBbox)) continue;
      const qPoly = [boxPoly(qe0, qn0, qe1, qn1)];
      const inter = polyIntersection(qPoly, pClip, 1e-4);
      const ia = multiPolyArea(inter);
      if (ia <= 1e-4) continue;
      if (ia >= cellArea - 1e-4) {
        qState[r * ncC + c] = 1;
      } else {
        qState[r * ncC + c] = 2;
        const diff = polyDifference(qPoly, pClip, 1e-4);
        borderPieces.push({ out: diff, inside: wantParcel ? inter : [] });
      }
    }
  }

  const emitQuads = (targetState: number, col: MeshCollector, flatZ: number | null) => {
    const remap = new Int32Array(w * h).fill(-1);
    const idxArr: number[] = [];
    let next = 0;
    const use = (vi: number) => { if (remap[vi] < 0) remap[vi] = next++; return remap[vi]; };
    for (let r = 0; r < ncR; r++) {
      for (let c = 0; c < ncC; c++) {
        if (qState[r * ncC + c] !== targetState) continue;
        const p00 = use(r * w + c), p01 = use(r * w + c + 1);
        const p10 = use((r + 1) * w + c), p11 = use((r + 1) * w + c + 1);
        idxArr.push(p00, p10, p01, p01, p10, p11);
      }
    }
    if (idxArr.length === 0) return;
    const pos = new Float32Array(next * 3);
    const nor = new Float32Array(next * 3);
    const uv = new Float32Array(next * 2);
    for (let r = 0; r < h; r++) {
      const nn = bn1 - r * step;
      const v = r / ncR;
      for (let c = 0; c < w; c++) {
        const ni = remap[r * w + c];
        if (ni < 0) continue;
        const ee = be0 + c * step;
        const zz = flatZ !== null ? flatZ : elev[r * w + c];
        pos[ni * 3] = ee - e0; pos[ni * 3 + 1] = (zz - z0) * exag; pos[ni * 3 + 2] = -(nn - n0);
        if (flatZ !== null) { nor[ni * 3] = 0; nor[ni * 3 + 1] = 1; nor[ni * 3 + 2] = 0; }
        else { const [a, b, g] = sampleNor(ee, nn); nor[ni * 3] = a; nor[ni * 3 + 1] = b; nor[ni * 3 + 2] = g; }
        uv[ni * 2] = c / ncC; uv[ni * 2 + 1] = v;
      }
    }
    col.add(pos, Uint32Array.from(idxArr), nor, uv, withTangents ? computeTangentsFromNormals(nor) : null);
  };

  const emitMp = (mp: MultiPoly2, col: MeshCollector, flatZ: number | null) => {
    for (const poly of mp) {
      const { verts, tris } = earcutPoly(poly);
      if (tris.length === 0) continue;
      const nv = verts.length / 2;
      const pos = new Float32Array(nv * 3);
      const nor = new Float32Array(nv * 3);
      const uv = new Float32Array(nv * 2);
      for (let i = 0; i < nv; i++) {
        const ee = verts[i * 2], nn = verts[i * 2 + 1];
        const zz = flatZ !== null ? flatZ : sampler.sampleScalar(ee, nn);
        pos[i * 3] = ee - e0; pos[i * 3 + 1] = (zz - z0) * exag; pos[i * 3 + 2] = -(nn - n0);
        if (flatZ !== null) { nor[i * 3] = 0; nor[i * 3 + 1] = 1; nor[i * 3 + 2] = 0; }
        else { const [a, b, g] = sampleNor(ee, nn); nor[i * 3] = a; nor[i * 3 + 1] = b; nor[i * 3 + 2] = g; }
        uv[i * 2] = (ee - be0) / bw; uv[i * 2 + 1] = (bn1 - nn) / bh;
      }
      col.add(pos, Uint32Array.from(tris), nor, uv, withTangents ? computeTangentsFromNormals(nor) : null);
    }
  };

  const outerCol = new MeshCollector(withTangents);
  const parcelCol = new MeshCollector(withTangents);
  const flatTarget = mode === 'flatten' && padZM !== null ? padZM : null;

  emitQuads(0, outerCol, null);
  if (wantParcel) emitQuads(1, parcelCol, flatTarget);
  for (const bp of borderPieces) {
    if (bp.out.length > 0) emitMp(bp.out, outerCol, null);
    if (wantParcel && bp.inside.length > 0) emitMp(bp.inside, parcelCol, flatTarget);
  }

  // Jupe de raccord déblai/remblai en mode flatten
  if (flatTarget !== null) {
    const yPad = (flatTarget - z0) * exag;
    for (const poly of pClip) {
      for (let ri = 0; ri < poly.length; ri++) {
        const ring = orientRing(poly[ri], ri === 0);
        const pts = densifyRing(ring, Math.max(0.5, step * 0.5));
        const m = pts.length;
        if (m < 3) continue;
        const sPos: number[] = [], sNor: number[] = [], sUv: number[] = [], sIdx: number[] = [];
        let off = 0;
        for (let i = 0; i < m; i++) {
          const j = (i + 1) % m;
          const [ea, na] = pts[i], [eb, nb] = pts[j];
          const xa = ea - e0, za = -(na - n0), xb = eb - e0, zb = -(nb - n0);
          const yaN = (sampler.sampleScalar(ea, na) - z0) * exag;
          const ybN = (sampler.sampleScalar(eb, nb) - z0) * exag;
          const avg = 0.5 * (yPad - yaN + (yPad - ybN));
          if (Math.abs(avg) < 1e-3) continue;
          const dx = xb - xa, dz = zb - za, ln = Math.max(1e-4, Math.hypot(dx, dz));
          const sgn = avg > 0 ? 1 : -1;
          const nxo = (-dz / ln) * sgn, nzo = (dx / ln) * sgn;
          const ua = (ea - be0) / bw, va = (bn1 - na) / bh;
          const ub = (eb - be0) / bw, vb = (bn1 - nb) / bh;
          sPos.push(xa, yaN, za, xb, ybN, zb, xb, yPad, zb, xa, yPad, za);
          sNor.push(nxo, 0, nzo, nxo, 0, nzo, nxo, 0, nzo, nxo, 0, nzo);
          sUv.push(ua, va, ub, vb, ub, vb, ua, va);
          if (avg > 0) sIdx.push(off, off + 1, off + 2, off, off + 2, off + 3);
          else sIdx.push(off, off + 2, off + 1, off, off + 3, off + 2);
          off += 4;
        }
        if (off > 0) {
          const sn = Float32Array.from(sNor);
          parcelCol.add(Float32Array.from(sPos), Uint32Array.from(sIdx), sn, Float32Array.from(sUv), withTangents ? computeTangentsFromNormals(sn) : null);
        }
      }
    }
  }

  return { outer: outerCol.build()!, parcel: wantParcel ? parcelCol.build() : null };
}

export function buildDioramaPlinth(elev: Float32Array, w: number, h: number, bbox: BBox, e0: number, n0: number, z0: number, exag: number): MeshData {
  const [be0, bn0, be1, bn1] = bbox;
  const xs = Array.from({ length: w }, (_, c) => be0 + (c / (w - 1)) * (be1 - be0) - e0);
  const zs = Array.from({ length: h }, (_, r) => -(bn1 - (r / (h - 1)) * (bn1 - bn0) - n0));
  let yMin = Infinity, yMax = -Infinity;
  for (let i = 0; i < elev.length; i++) {
    const y = (elev[i] - z0) * exag;
    if (y < yMin) yMin = y; if (y > yMax) yMax = y;
  }
  const yBot = yMin - Math.max((be1 - be0) * 0.04, (yMax - yMin) * 0.08, 12);
  const col = new MeshCollector();
  const addWall = (pts: [number, number, number][], nor: [number, number, number]) => {
    const n = pts.length;
    const pos = new Float32Array(n * 6), nr = new Float32Array(n * 6);
    const idx = new Uint32Array((n - 1) * 6);
    for (let i = 0; i < n; i++) {
      pos[i * 6 + 0] = pts[i][0]; pos[i * 6 + 1] = pts[i][1]; pos[i * 6 + 2] = pts[i][2];
      pos[i * 6 + 3] = pts[i][0]; pos[i * 6 + 4] = yBot; pos[i * 6 + 5] = pts[i][2];
      nr[i * 6 + 0] = nor[0]; nr[i * 6 + 1] = nor[1]; nr[i * 6 + 2] = nor[2];
      nr[i * 6 + 3] = nor[0]; nr[i * 6 + 4] = nor[1]; nr[i * 6 + 5] = nor[2];
    }
    for (let i = 0; i < n - 1; i++) {
      const t0 = 2 * i, b0 = 2 * i + 1, t1 = 2 * i + 2, b1 = 2 * i + 3;
      idx.set([b0, b1, t1, b0, t1, t0], i * 6);
    }
    col.add(pos, idx, nr);
  };
  addWall(xs.map((x, c) => [x, (elev[(h - 1) * w + c] - z0) * exag, zs[h - 1]]), [0, 0, 1]);
  addWall(zs.slice().reverse().map((z, k) => [xs[w - 1], (elev[(h - 1 - k) * w + (w - 1)] - z0) * exag, z]), [1, 0, 0]);
  addWall(xs.slice().reverse().map((x, k) => [x, (elev[w - 1 - k] - z0) * exag, zs[0]]), [0, 0, -1]);
  addWall(zs.map((z, r) => [xs[0], (elev[r * w] - z0) * exag, z]), [-1, 0, 0]);
  col.add(
    Float32Array.from([xs[0], yBot, zs[0], xs[w - 1], yBot, zs[0], xs[w - 1], yBot, zs[h - 1], xs[0], yBot, zs[h - 1]]),
    Uint32Array.from([0, 1, 2, 0, 2, 3]),
    Float32Array.from([0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0])
  );
  return col.build()!;
}

export function buildParcelContourMesh(
  parcelMp: MultiPoly2,
  sampleMnt: (e: number, n: number) => number,
  e0: number,
  n0: number,
  z0: number,
  exag: number,
  flatZM: number | null = null,
  widthM = 0.36,
  heightM = 0.28,
  liftM = 0.08
): MeshData | null {
  const col = new MeshCollector();
  const hw = widthM * 0.5;
  for (const poly of parcelMp) {
    if (polyArea(poly) < 0.1) continue;
    for (let ri = 0; ri < poly.length; ri++) {
      const pts = densifyRing(orientRing(poly[ri], ri === 0), 1.0);
      const m = pts.length;
      if (m < 3) continue;
      const pos = new Float32Array(m * 12);
      for (let i = 0; i < m; i++) {
        const prev = pts[(i - 1 + m) % m], next = pts[(i + 1) % m];
        const de = next[0] - prev[0], dn = next[1] - prev[1];
        const ln = Math.max(1e-6, Math.hypot(de, dn));
        const nx = dn / ln, ny = -de / ln;
        const [e, n] = pts[i];
        const zg = flatZM !== null ? flatZM : sampleMnt(e, n);
        const yb = (zg + liftM - z0) * exag, yt = (zg + liftM + heightM - z0) * exag;
        const ix = e - nx * hw - e0, iz = -(n - ny * hw - n0);
        const ox = e + nx * hw - e0, oz = -(n + ny * hw - n0);
        const k = i * 12;
        pos.set([ix, yb, iz, ox, yb, oz, ox, yt, oz, ix, yt, iz], k);
      }
      const idx = new Uint32Array(m * 24);
      for (let i = 0; i < m; i++) {
        const j = (i + 1) % m, a = 4 * i, b = 4 * j;
        idx.set([
          a + 1, b + 1, b + 2, a + 1, b + 2, a + 2,
          a + 2, b + 2, b + 3, a + 2, b + 3, a + 3,
          a + 3, b + 3, b + 0, a + 3, b + 0, a + 0,
          a + 0, b + 0, b + 1, a + 0, b + 1, a + 1,
        ], i * 24);
      }
      col.add(pos, idx);
    }
  }
  return col.build();
}

export function buildParcelSurfaceMesh(
  parcelMp: MultiPoly2,
  sampleMnt: (e: number, n: number) => number,
  e0: number,
  n0: number,
  z0: number,
  exag: number,
  innerBbox: BBox,
  flatZM: number | null = null,
  liftM = 0.06
): MeshData | null {
  const col = new MeshCollector();
  const [ie0, in0, ie1, in1] = innerBbox;
  const iw = ie1 - ie0, ih = in1 - in0;
  for (const poly of parcelMp) {
    const a = polyArea(poly);
    if (a < 1) continue;
    const step = Math.max(1, Math.min(3.5, Math.sqrt(a / 600)));
    const { verts, tris } = triangulatePolyWithInterior(poly, step, flatZM === null);
    if (tris.length === 0) continue;
    const nv = verts.length / 2;
    const pos = new Float32Array(nv * 3), uv = new Float32Array(nv * 2);
    for (let i = 0; i < nv; i++) {
      const ee = verts[i * 2], nn = verts[i * 2 + 1];
      const z = flatZM !== null ? flatZM : sampleMnt(ee, nn);
      pos[i * 3] = ee - e0; pos[i * 3 + 1] = (z + liftM - z0) * exag; pos[i * 3 + 2] = -(nn - n0);
      uv[i * 2] = (ee - ie0) / iw; uv[i * 2 + 1] = (in1 - nn) / ih;
    }
    col.add(pos, Uint32Array.from(tris), null, uv);
  }
  return col.build();
}

export { polyBBox };
