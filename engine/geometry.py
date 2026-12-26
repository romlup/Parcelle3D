"""Construction des maillages 3D (terrain double zone cousu, découpe/aplatissement
de parcelle sans fissure, tangentes pour normal map, socle diorama, repères parcelle).

Repère glTF 2.0 (droitier, 1 unité = 1 mètre) :
  - x = E - E0            (+X = Est)
  - y = (Z - Z0) * exag   (+Y = Haut)
  - z = -(N - N0)         (-Z = Nord, +Z = Sud)
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Optional, Tuple

import mapbox_earcut as earcut
import numpy as np
import shapely
from scipy.spatial import Delaunay
from shapely.geometry import MultiPolygon, Polygon, box
from shapely.geometry.polygon import orient

from .glb_writer import MeshCollector, MeshData, compute_smooth_normals


@dataclass
class DualGridSpec:
    e0: float
    n0: float
    inner_size: float
    inner_step: float
    inner_n: int
    inner_bbox: Tuple[float, float, float, float]
    inner_wms_bbox: Tuple[float, float, float, float]
    outer_enabled: bool
    outer_size: float
    outer_step: float
    outer_n: int
    margin_outer: int
    inner_cells_outer: int
    subdiv_k: int
    outer_bbox: Tuple[float, float, float, float]
    outer_wms_bbox: Tuple[float, float, float, float]


def plan_dual_grid(
    center_e: float,
    center_n: float,
    inner_size_req: float,
    inner_step_req: float,
    outer_enabled: bool,
    outer_size_req: float,
    max_inner_n: int = 520,
    target_outer_n: int = 210,
) -> DualGridSpec:
    inner_size_req = float(np.clip(inner_size_req, 100.0, 1200.0))
    inner_step = max(0.5, float(inner_step_req), inner_size_req / float(max_inner_n))

    if not outer_enabled:
        inner_n = min(max_inner_n, max(40, int(round(inner_size_req / inner_step))))
        inner_size = inner_n * inner_step
        ie0, in0 = center_e - inner_size / 2.0, center_n - inner_size / 2.0
        ie1, in1 = center_e + inner_size / 2.0, center_n + inner_size / 2.0
        hs = inner_step / 2.0
        ib = (ie0, in0, ie1, in1)
        iwb = (ie0 - hs, in0 - hs, ie1 + hs, in1 + hs)
        return DualGridSpec(
            e0=center_e, n0=center_n, inner_size=inner_size, inner_step=inner_step,
            inner_n=inner_n, inner_bbox=ib, inner_wms_bbox=iwb,
            outer_enabled=False, outer_size=inner_size, outer_step=inner_step,
            outer_n=inner_n, margin_outer=0, inner_cells_outer=inner_n, subdiv_k=1,
            outer_bbox=ib, outer_wms_bbox=iwb,
        )

    outer_size_req = float(np.clip(max(outer_size_req, inner_size_req * 1.8), 600.0, 20000.0))
    eff_target_outer_n = target_outer_n
    if outer_size_req > 6000.0:
        t_out = min(1.0, (outer_size_req - 6000.0) / 14000.0)
        eff_target_outer_n = max(target_outer_n, int(round(target_outer_n + t_out * 170.0)))
    outer_step_approx = max(outer_size_req / float(eff_target_outer_n), 4.0 * inner_step)
    k = max(2, int(round(outer_step_approx / inner_step)))
    outer_step = k * inner_step

    min_inner_cells = 3 if outer_step >= 40.0 else (4 if outer_step >= 25.0 else 6)
    inner_cells_outer = max(min_inner_cells, int(round(inner_size_req / outer_step)))
    inner_n = inner_cells_outer * k
    while inner_n > max_inner_n and inner_cells_outer > 2:
        inner_cells_outer -= 1
        inner_n = inner_cells_outer * k

    inner_size = inner_cells_outer * outer_step
    margin_outer = max(6, int(round((outer_size_req / outer_step - inner_cells_outer) / 2.0)))
    outer_n = inner_cells_outer + 2 * margin_outer
    outer_size = outer_n * outer_step

    ie0, in0 = center_e - inner_size / 2.0, center_n - inner_size / 2.0
    ie1, in1 = center_e + inner_size / 2.0, center_n + inner_size / 2.0
    oe0, on0 = center_e - outer_size / 2.0, center_n - outer_size / 2.0
    oe1, on1 = center_e + outer_size / 2.0, center_n + outer_size / 2.0
    hi, ho = inner_step / 2.0, outer_step / 2.0
    return DualGridSpec(
        e0=center_e, n0=center_n, inner_size=inner_size, inner_step=inner_step,
        inner_n=inner_n, inner_bbox=(ie0, in0, ie1, in1),
        inner_wms_bbox=(ie0 - hi, in0 - hi, ie1 + hi, in1 + hi),
        outer_enabled=True, outer_size=outer_size, outer_step=outer_step,
        outer_n=outer_n, margin_outer=margin_outer, inner_cells_outer=inner_cells_outer,
        subdiv_k=k, outer_bbox=(oe0, on0, oe1, on1),
        outer_wms_bbox=(oe0 - ho, on0 - ho, oe1 + ho, on1 + ho),
    )


class GridSampler:
    """Échantillonneur bilinéaire rapide sur une grille WMS (row 0 = Nord, col 0 = Ouest)."""

    def __init__(self, data: np.ndarray, e_min: float, n_max: float, step: float, pixel_center_at_edge: bool = True) -> None:
        self.data = np.asarray(data, dtype=np.float32)
        self.h, self.w = self.data.shape
        self.e_min = float(e_min)
        self.n_max = float(n_max)
        self.step = float(step)
        self.offset = 0.0 if pixel_center_at_edge else 0.5
        self.e_max = self.e_min + (self.w - (1 if pixel_center_at_edge else 0)) * self.step
        self.n_min = self.n_max - (self.h - (1 if pixel_center_at_edge else 0)) * self.step

    def sample(self, e: np.ndarray, n: np.ndarray) -> np.ndarray:
        ea = np.asarray(e, dtype=np.float64)
        na = np.asarray(n, dtype=np.float64)
        fc = np.clip((ea - self.e_min) / self.step - self.offset, 0.0, self.w - 1.000001)
        fr = np.clip((self.n_max - na) / self.step - self.offset, 0.0, self.h - 1.000001)
        c0 = np.floor(fc).astype(np.int64)
        r0 = np.floor(fr).astype(np.int64)
        c1 = np.minimum(c0 + 1, self.w - 1)
        r1 = np.minimum(r0 + 1, self.h - 1)
        dc = fc - c0
        dr = fr - r0
        v0 = self.data[r0, c0] * (1.0 - dc) + self.data[r0, c1] * dc
        v1 = self.data[r1, c0] * (1.0 - dc) + self.data[r1, c1] * dc
        return (v0 * (1.0 - dr) + v1 * dr).astype(np.float32)

    def sample_scalar(self, e: float, n: float) -> float:
        return float(self.sample(np.array([e]), np.array([n]))[0])


class MultiGridSampler:
    """Échantillonne le cœur HD à l'intérieur et bascule proprement sur le contexte externe."""

    def __init__(self, inner: GridSampler, outer: Optional[GridSampler] = None) -> None:
        self.inner = inner
        self.outer = outer

    def sample(self, e: np.ndarray, n: np.ndarray) -> np.ndarray:
        ea = np.asarray(e, dtype=np.float64)
        na = np.asarray(n, dtype=np.float64)
        if self.outer is None:
            return self.inner.sample(ea, na)
        inside = (
            (ea >= self.inner.e_min) & (ea <= self.inner.e_max)
            & (na >= self.inner.n_min) & (na <= self.inner.n_max)
        )
        if inside.all():
            return self.inner.sample(ea, na)
        if not inside.any():
            return self.outer.sample(ea, na)
        out = self.outer.sample(ea, na)
        out[inside] = self.inner.sample(ea[inside], na[inside])
        return out


def compute_tangents_from_normals(normals: np.ndarray) -> np.ndarray:
    """Calcule les tangentes glTF VEC4 alignées sur +U (+Est = +X), handedness +1."""
    nx = normals[:, 0]
    ny = normals[:, 1]
    nz = normals[:, 2]
    tx = 1.0 - nx * nx
    ty = -nx * ny
    tz = -nx * nz
    ln = np.sqrt(tx * tx + ty * ty + tz * tz + 1e-12)
    w = np.ones_like(nx, dtype=np.float32)
    return np.stack([tx / ln, ty / ln, tz / ln, w], axis=1).astype(np.float32)


def stitch_dual_elevations(
    spec: DualGridSpec,
    mnt_inner: np.ndarray,
    mnt_outer: np.ndarray,
) -> Tuple[np.ndarray, np.ndarray]:
    """Coud sans fissure la bordure partagée entre mnt_inner (HD) et mnt_outer (contexte)."""
    inner = mnt_inner.astype(np.float32).copy()
    outer = mnt_outer.astype(np.float32).copy()
    m = spec.margin_outer
    nc = spec.inner_cells_outer
    k = spec.subdiv_k

    diffs = []
    for jr in (0, nc):
        target = inner[jr * k, 0 : nc * k + 1 : k]
        cur = outer[m + jr, m : m + nc + 1]
        diffs.append(float(np.median(target - cur)))
        outer[m + jr, m : m + nc + 1] = target
    for jc in (0, nc):
        target = inner[0 : nc * k + 1 : k, jc * k]
        cur = outer[m : m + nc + 1, m + jc]
        diffs.append(float(np.median(target - cur)))
        outer[m : m + nc + 1, m + jc] = target

    bias = float(np.median(diffs)) if diffs else 0.0
    if 0.05 < abs(bias) < 8.0:
        for ring, weight in ((1, 0.72), (2, 0.42), (3, 0.18)):
            rt, rb = m - ring, m + nc + ring
            cl, cr = m - ring, m + nc + ring
            if rt >= 0:
                outer[rt, max(0, cl) : min(outer.shape[1], cr + 1)] += bias * weight
            if rb < outer.shape[0]:
                outer[rb, max(0, cl) : min(outer.shape[1], cr + 1)] += bias * weight
            if cl >= 0:
                outer[max(0, rt + 1) : min(outer.shape[0], rb), cl] += bias * weight
            if cr < outer.shape[1]:
                outer[max(0, rt + 1) : min(outer.shape[0], rb), cr] += bias * weight

    t = np.linspace(0.0, 1.0, k + 1, dtype=np.float32)
    taper = np.array([1.0, 0.65, 0.3], dtype=np.float32) if spec.inner_n > 20 else np.array([1.0], dtype=np.float32)
    for j in range(nc):
        i0, i1 = j * k, (j + 1) * k
        line_n = inner[0, i0] * (1.0 - t) + inner[0, i1] * t
        line_s = inner[-1, i0] * (1.0 - t) + inner[-1, i1] * t
        line_w = inner[i0, 0] * (1.0 - t) + inner[i1, 0] * t
        line_e = inner[i0, -1] * (1.0 - t) + inner[i1, -1] * t
        for d, w in enumerate(taper):
            inner[d, i0 : i1 + 1] = inner[d, i0 : i1 + 1] * (1.0 - w) + line_n * w
            inner[-1 - d, i0 : i1 + 1] = inner[-1 - d, i0 : i1 + 1] * (1.0 - w) + line_s * w
            inner[i0 : i1 + 1, d] = inner[i0 : i1 + 1, d] * (1.0 - w) + line_w * w
            inner[i0 : i1 + 1, -1 - d] = inner[i0 : i1 + 1, -1 - d] * (1.0 - w) + line_e * w

    for j in range(nc):
        i0, i1 = j * k, (j + 1) * k
        inner[0, i0 : i1 + 1] = outer[m, m + j] * (1.0 - t) + outer[m, m + j + 1] * t
        inner[-1, i0 : i1 + 1] = outer[m + nc, m + j] * (1.0 - t) + outer[m + nc, m + j + 1] * t
        inner[i0 : i1 + 1, 0] = outer[m + j, m] * (1.0 - t) + outer[m + j + 1, m] * t
        inner[i0 : i1 + 1, -1] = outer[m + j, m + nc] * (1.0 - t) + outer[m + j + 1, m + nc] * t

    return inner, outer


def _grid_normal_samplers(elev: np.ndarray, bbox: Tuple[float, float, float, float], exag: float):
    """Prépare les échantillonneurs bilinéaires des 3 composantes de normale continue du MNT."""
    h, w = elev.shape
    e0, n0, e1, n1 = bbox
    step = (e1 - e0) / float(w - 1)
    z = elev.astype(np.float32) * float(exag)
    dz_dz = np.gradient(z, step, axis=0)
    dz_dx = np.gradient(z, step, axis=1)
    nx = -dz_dx
    ny = np.ones_like(z, dtype=np.float32)
    nz = -dz_dz
    inv = 1.0 / np.sqrt(nx * nx + ny * ny + nz * nz + 1e-12)
    return (
        GridSampler(nx * inv, e0, n1, step, True),
        GridSampler(ny * inv, e0, n1, step, True),
        GridSampler(nz * inv, e0, n1, step, True),
    )


def _sample_normals(nsamplers, es: np.ndarray, ns: np.ndarray) -> np.ndarray:
    nx = nsamplers[0].sample(es, ns)
    ny = nsamplers[1].sample(es, ns)
    nz = nsamplers[2].sample(es, ns)
    inv = 1.0 / np.sqrt(nx * nx + ny * ny + nz * nz + 1e-12)
    return np.stack([nx * inv, ny * inv, nz * inv], axis=1).astype(np.float32)


def build_grid_mesh(
    elev: np.ndarray,
    bbox: Tuple[float, float, float, float],
    e0: float,
    n0: float,
    z0: float,
    exag: float,
    hole_range: Optional[Tuple[int, int]] = None,
    with_tangents: bool = False,
) -> MeshData:
    h, w = elev.shape
    nc_r, nc_c = h - 1, w - 1
    b_e0, b_n0, b_e1, b_n1 = bbox

    xs = np.linspace(b_e0 - e0, b_e1 - e0, w, dtype=np.float32)
    zs = np.linspace(-(b_n1 - n0), -(b_n0 - n0), h, dtype=np.float32)
    xx, zz = np.meshgrid(xs, zs)
    yy = ((elev - z0) * exag).astype(np.float32)

    us = np.linspace(0.0, 1.0, w, dtype=np.float32)
    vs = np.linspace(0.0, 1.0, h, dtype=np.float32)
    uu, vv = np.meshgrid(us, vs)

    keep = np.ones((nc_r, nc_c), dtype=bool)
    if hole_range is not None:
        hs, he = hole_range
        keep[hs:he, hs:he] = False

    r_idx, c_idx = np.nonzero(keep)
    r_idx = r_idx.astype(np.uint32)
    c_idx = c_idx.astype(np.uint32)
    wu = np.uint32(w)
    p00 = r_idx * wu + c_idx
    p01 = p00 + np.uint32(1)
    p10 = p00 + wu
    p11 = p10 + np.uint32(1)

    indices = np.concatenate([
        np.stack([p00, p10, p01], axis=1),
        np.stack([p01, p10, p11], axis=1),
    ], axis=0).ravel()

    positions = np.stack([xx.ravel(), yy.ravel(), zz.ravel()], axis=1)
    uvs = np.stack([uu.ravel(), vv.ravel()], axis=1)

    if hole_range is not None:
        used = np.unique(indices)
        remap = np.full(positions.shape[0], -1, dtype=np.int32)
        remap[used] = np.arange(used.size, dtype=np.int32)
        positions = positions[used]
        uvs = uvs[used]
        indices = remap[indices].astype(np.uint32)

    normals = compute_smooth_normals(positions, indices)
    tangents = compute_tangents_from_normals(normals) if with_tangents else None
    return MeshData(positions=positions, indices=indices, normals=normals, uvs=uvs, tangents=tangents)


def _earcut_poly_2d(poly: Polygon) -> Tuple[np.ndarray, np.ndarray]:
    poly = orient(poly, 1.0)
    ext = np.asarray(poly.exterior.coords, dtype=np.float64)[:-1, :2]
    if ext.shape[0] < 3:
        return np.empty((0, 2)), np.empty((0, 3), dtype=np.int64)
    rings = [ext]
    ends = [ext.shape[0]]
    total = ext.shape[0]
    for hole in poly.interiors:
        hc = np.asarray(hole.coords, dtype=np.float64)[:-1, :2]
        if hc.shape[0] >= 3:
            rings.append(hc)
            total += hc.shape[0]
            ends.append(total)
    verts = np.vstack(rings)
    try:
        flat = earcut.triangulate_float64(verts, np.array(ends, dtype=np.uint32))
    except Exception:
        return np.empty((0, 2)), np.empty((0, 3), dtype=np.int64)
    if flat.size < 3:
        return np.empty((0, 2)), np.empty((0, 3), dtype=np.int64)
    tris = flat.reshape(-1, 3).astype(np.int64)
    p0, p1, p2 = verts[tris[:, 0]], verts[tris[:, 1]], verts[tris[:, 2]]
    a2 = (p1[:, 0] - p0[:, 0]) * (p2[:, 1] - p0[:, 1]) - (p1[:, 1] - p0[:, 1]) * (p2[:, 0] - p0[:, 0])
    ok = np.abs(a2) > 1e-6
    tris, a2 = tris[ok], a2[ok]
    flip = a2 < 0
    if flip.any():
        tris[flip, 1], tris[flip, 2] = tris[flip, 2].copy(), tris[flip, 1].copy()
    return verts, tris


def _iter_polygons(geom):
    if geom is None or geom.is_empty:
        return
    if isinstance(geom, Polygon):
        if geom.area > 1e-4:
            yield orient(geom, 1.0)
    elif isinstance(geom, MultiPolygon):
        for g in geom.geoms:
            if not g.is_empty and g.area > 1e-4:
                yield orient(g, 1.0)
    elif hasattr(geom, "geoms"):
        for g in geom.geoms:
            yield from _iter_polygons(g)


def build_split_core_terrain(
    elev: np.ndarray,
    bbox: Tuple[float, float, float, float],
    parcel_geom_l93,
    mode: str,  # 'merged' | 'separate' | 'cutout' | 'flatten'
    pad_z_m: Optional[float],
    e0: float,
    n0: float,
    z0: float,
    exag: float,
    with_tangents: bool = False,
) -> Tuple[MeshData, Optional[MeshData]]:
    """Découpe proprement l'emprise cadastrale hors du maillage cœur HD sans fissure.

    Utilise un découpage exact quad par quad uniquement sur les cellules traversées
    par la bordure cadastrale. Comme l'interpolation bilinéaire est exactement linéaire
    sur chaque arête de grille, le raccord est sans fente (0 T-junction) et les normales
    continues rendent la couture invisible sous l'éclairage.
    """
    if mode == "merged" or parcel_geom_l93 is None or parcel_geom_l93.is_empty:
        return build_grid_mesh(elev, bbox, e0, n0, z0, exag, with_tangents=with_tangents), None

    h, w = elev.shape
    nc_r, nc_c = h - 1, w - 1
    b_e0, b_n0, b_e1, b_n1 = bbox
    bw, bh = b_e1 - b_e0, b_n1 - b_n0
    step = bw / float(nc_c)

    # Limiter la découpe à l'intérieur du cœur HD (marge 1 cellule pour garder la couture externe intacte)
    safe_box = box(b_e0 + step, b_n0 + step, b_e1 - step, b_n1 - step)
    p_clip = parcel_geom_l93.intersection(safe_box)
    if p_clip.is_empty or p_clip.area < 1.0:
        return build_grid_mesh(elev, bbox, e0, n0, z0, exag, with_tangents=with_tangents), None
    if not p_clip.is_valid:
        p_clip = p_clip.buffer(0)

    sampler = GridSampler(elev, b_e0, b_n1, step, True)
    nsamplers = _grid_normal_samplers(elev, bbox, exag)

    xs_e = np.linspace(b_e0, b_e1, w, dtype=np.float64)
    ys_n = np.linspace(b_n1, b_n0, h, dtype=np.float64)
    ee, nn = np.meshgrid(xs_e, ys_n)

    # Évaluer les 4 coins de chaque quad
    shapely.prepare(p_clip)
    pminx, pminy, pmaxx, pmaxy = p_clip.bounds
    c_start = max(1, int(math.floor((pminx - b_e0) / step)) - 1)
    c_end = min(nc_c - 1, int(math.ceil((pmaxx - b_e0) / step)) + 1)
    r_start = max(1, int(math.floor((b_n1 - pmaxy) / step)) - 1)
    r_end = min(nc_r - 1, int(math.ceil((b_n1 - pminy) / step)) + 1)

    # Statut par quad : 0 = extérieur complet, 1 = intérieur complet, 2 = traversé par la bordure
    quad_state = np.zeros((nc_r, nc_c), dtype=np.uint8)
    for r in range(r_start, r_end):
        qn1 = ys_n[r]
        qn0 = ys_n[r + 1]
        for c in range(c_start, c_end):
            qe0 = xs_e[c]
            qe1 = xs_e[c + 1]
            q = box(qe0, qn0, qe1, qn1)
            if not p_clip.intersects(q):
                continue
            if p_clip.contains(q):
                quad_state[r, c] = 1
            else:
                quad_state[r, c] = 2

    # Positions / normales / UVs de la grille complète
    grid_pos = np.stack([
        (ee - e0).astype(np.float32).ravel(),
        ((elev - z0) * exag).astype(np.float32).ravel(),
        (-(nn - n0)).astype(np.float32).ravel(),
    ], axis=1)
    grid_nor = _sample_normals(nsamplers, ee.ravel(), nn.ravel())
    grid_uv = np.stack([
        ((ee - b_e0) / bw).astype(np.float32).ravel(),
        ((b_n1 - nn) / bh).astype(np.float32).ravel(),
    ], axis=1)
    grid_tan = compute_tangents_from_normals(grid_nor) if with_tangents else None

    def _emit_quads_subset(mask_2d: np.ndarray, col: MeshCollector, flat_z: Optional[float] = None) -> None:
        ri, ci = np.nonzero(mask_2d)
        if ri.size == 0:
            return
        ri_u = ri.astype(np.uint32)
        ci_u = ci.astype(np.uint32)
        wu = np.uint32(w)
        p00 = ri_u * wu + ci_u
        idx = np.concatenate([
            np.stack([p00, p00 + wu, p00 + 1], axis=1),
            np.stack([p00 + 1, p00 + wu, p00 + wu + 1], axis=1),
        ], axis=0).ravel()
        used = np.unique(idx)
        remap = np.full(grid_pos.shape[0], -1, dtype=np.int32)
        remap[used] = np.arange(used.size, dtype=np.int32)
        pos_s = grid_pos[used].copy()
        nor_s = grid_nor[used].copy()
        tan_s = grid_tan[used].copy() if grid_tan is not None else None
        if flat_z is not None:
            pos_s[:, 1] = float((flat_z - z0) * exag)
            nor_s[:] = (0.0, 1.0, 0.0)
            if tan_s is not None:
                tan_s[:] = (1.0, 0.0, 0.0, 1.0)
        col.add(pos_s, remap[idx].astype(np.uint32), normals=nor_s, uvs=grid_uv[used], tangents=tan_s)

    outer_col = MeshCollector(with_tangents=with_tangents)
    parcel_col = MeshCollector(with_tangents=with_tangents)
    want_parcel = mode in ("separate", "flatten")
    flat_target = float(pad_z_m) if (mode == "flatten" and pad_z_m is not None) else None

    _emit_quads_subset(quad_state == 0, outer_col)
    if want_parcel:
        _emit_quads_subset(quad_state == 1, parcel_col, flat_z=flat_target)

    def _emit_geom_piece(geom, col: MeshCollector, flat_z: Optional[float] = None) -> None:
        for poly in _iter_polygons(geom):
            verts, tris = _earcut_poly_2d(poly)
            if tris.size == 0:
                continue
            es, ns = verts[:, 0], verts[:, 1]
            if flat_z is not None:
                zs = np.full(es.shape, flat_z, dtype=np.float32)
                nor = np.tile(np.array([0.0, 1.0, 0.0], dtype=np.float32), (es.size, 1))
            else:
                zs = sampler.sample(es, ns)
                nor = _sample_normals(nsamplers, es, ns)
            pos = np.stack([
                (es - e0).astype(np.float32),
                ((zs - z0) * exag).astype(np.float32),
                (-(ns - n0)).astype(np.float32),
            ], axis=1)
            uv = np.stack([
                ((es - b_e0) / bw).astype(np.float32),
                ((b_n1 - ns) / bh).astype(np.float32),
            ], axis=1)
            tan = compute_tangents_from_normals(nor) if with_tangents else None
            col.add(pos, tris.astype(np.uint32).ravel(), normals=nor, uvs=uv, tangents=tan)

    br, bc = np.nonzero(quad_state == 2)
    for r, c in zip(br.tolist(), bc.tolist()):
        q = box(xs_e[c], ys_n[r + 1], xs_e[c + 1], ys_n[r])
        out_part = q.difference(p_clip)
        if not out_part.is_empty:
            _emit_geom_piece(out_part, outer_col)
        if want_parcel:
            in_part = q.intersection(p_clip)
            if not in_part.is_empty:
                _emit_geom_piece(in_part, parcel_col, flat_z=flat_target)

    # En mode 'flatten', ajouter la jupe de raccord déblai/remblai le long du contour cadastral
    if flat_target is not None:
        for poly in _iter_polygons(p_clip):
            rings = [list(poly.exterior.coords)] + [list(r.coords) for r in poly.interiors]
            for raw_ring in rings:
                pts = _densify_ring(raw_ring, max_seg=max(0.5, step * 0.5))
                m = len(pts)
                if m < 3:
                    continue
                es = np.array([p[0] for p in pts], dtype=np.float64)
                ns = np.array([p[1] for p in pts], dtype=np.float64)
                z_nat = sampler.sample(es, ns)
                y_nat = (z_nat - z0) * exag
                y_pad = np.full(m, (flat_target - z0) * exag, dtype=np.float32)
                xs_g = (es - e0).astype(np.float32)
                zs_g = (-(ns - n0)).astype(np.float32)
                us_g = ((es - b_e0) / bw).astype(np.float32)
                vs_g = ((b_n1 - ns) / bh).astype(np.float32)
                s_pos = []
                s_nor = []
                s_uv = []
                s_idx = []
                off = 0
                for i in range(m):
                    j = (i + 1) % m
                    dx = float(xs_g[j] - xs_g[i])
                    dz = float(zs_g[j] - zs_g[i])
                    ln = max(1e-4, math.hypot(dx, dz))
                    nx_o, nz_o = -dz / ln, dx / ln
                    # Si déblai (pad < nat), la face visible regarde vers l'intérieur
                    avg_diff = 0.5 * ((y_pad[i] - y_nat[i]) + (y_pad[j] - y_nat[j]))
                    if abs(avg_diff) < 1e-3:
                        continue
                    s_pos.extend([
                        [xs_g[i], y_nat[i], zs_g[i]],
                        [xs_g[j], y_nat[j], zs_g[j]],
                        [xs_g[j], y_pad[j], zs_g[j]],
                        [xs_g[i], y_pad[i], zs_g[i]],
                    ])
                    sgn = 1.0 if avg_diff > 0 else -1.0
                    s_nor.extend([[nx_o * sgn, 0.0, nz_o * sgn]] * 4)
                    s_uv.extend([[us_g[i], vs_g[i]], [us_g[j], vs_g[j]], [us_g[j], vs_g[j]], [us_g[i], vs_g[i]]])
                    if avg_diff > 0:
                        s_idx.extend([off, off + 1, off + 2, off, off + 2, off + 3])
                    else:
                        s_idx.extend([off, off + 2, off + 1, off, off + 3, off + 2])
                    off += 4
                if off > 0:
                    sn = np.array(s_nor, dtype=np.float32)
                    st = compute_tangents_from_normals(sn) if with_tangents else None
                    parcel_col.add(
                        np.array(s_pos, dtype=np.float32),
                        np.array(s_idx, dtype=np.uint32),
                        normals=sn,
                        uvs=np.array(s_uv, dtype=np.float32),
                        tangents=st,
                    )

    outer_mesh = outer_col.build()
    assert outer_mesh is not None
    parcel_mesh = parcel_col.build() if want_parcel else None
    return outer_mesh, parcel_mesh


def build_diorama_plinth(
    elev: np.ndarray,
    bbox: Tuple[float, float, float, float],
    e0: float,
    n0: float,
    z0: float,
    exag: float,
) -> MeshData:
    h, w = elev.shape
    b_e0, b_n0, b_e1, b_n1 = bbox
    xs = np.linspace(b_e0 - e0, b_e1 - e0, w, dtype=np.float32)
    zs = np.linspace(-(b_n1 - n0), -(b_n0 - n0), h, dtype=np.float32)
    yy = ((elev - z0) * exag).astype(np.float32)

    span = b_e1 - b_e0
    y_min, y_max = float(yy.min()), float(yy.max())
    depth = max(span * 0.04, (y_max - y_min) * 0.08, 12.0)
    y_bot = y_min - depth
    col = MeshCollector()

    def add_wall(ring_x: np.ndarray, ring_y: np.ndarray, ring_z: np.ndarray, normal: Tuple[float, float, float]) -> None:
        n_pts = ring_x.size
        pos = np.empty((n_pts * 2, 3), dtype=np.float32)
        pos[0::2, 0], pos[0::2, 1], pos[0::2, 2] = ring_x, ring_y, ring_z
        pos[1::2, 0], pos[1::2, 1], pos[1::2, 2] = ring_x, y_bot, ring_z
        nor = np.tile(np.array(normal, dtype=np.float32), (n_pts * 2, 1))
        idx = []
        for i in range(n_pts - 1):
            t0, b0, t1, b1 = 2 * i, 2 * i + 1, 2 * i + 2, 2 * i + 3
            idx.extend([b0, b1, t1, b0, t1, t0])
        col.add(pos, np.array(idx, dtype=np.uint32), normals=nor)

    add_wall(xs, yy[-1, :], np.full(w, zs[-1], dtype=np.float32), (0.0, 0.0, 1.0))
    add_wall(np.full(h, xs[-1], dtype=np.float32), yy[::-1, -1], zs[::-1], (1.0, 0.0, 0.0))
    add_wall(xs[::-1], yy[0, ::-1], np.full(w, zs[0], dtype=np.float32), (0.0, 0.0, -1.0))
    add_wall(np.full(h, xs[0], dtype=np.float32), yy[:, 0], zs, (-1.0, 0.0, 0.0))

    bot_pos = np.array([
        [xs[0], y_bot, zs[0]], [xs[-1], y_bot, zs[0]],
        [xs[-1], y_bot, zs[-1]], [xs[0], y_bot, zs[-1]],
    ], dtype=np.float32)
    col.add(bot_pos, np.array([0, 1, 2, 0, 2, 3], dtype=np.uint32), normals=np.tile([0.0, -1.0, 0.0], (4, 1)))
    mesh = col.build()
    assert mesh is not None
    return mesh


def _densify_ring(coords: list[Tuple[float, float]], max_seg: float) -> list[Tuple[float, float]]:
    out: list[Tuple[float, float]] = []
    for i in range(len(coords) - 1):
        x0, y0 = coords[i][0], coords[i][1]
        x1, y1 = coords[i + 1][0], coords[i + 1][1]
        dist = math.hypot(x1 - x0, y1 - y0)
        steps = max(1, int(math.ceil(dist / max_seg)))
        for s in range(steps):
            t = s / steps
            out.append((x0 + (x1 - x0) * t, y0 + (y1 - y0) * t))
    return out


def build_parcel_contour_mesh(
    parcel_geom_l93,
    sampler,
    e0: float,
    n0: float,
    z0: float,
    exag: float,
    flat_z_m: Optional[float] = None,
    width_m: float = 0.36,
    height_m: float = 0.28,
    lift_m: float = 0.08,
) -> Optional[MeshData]:
    col = MeshCollector()
    hw = width_m * 0.5
    for poly in _iter_polygons(parcel_geom_l93):
        if poly.area < 0.1:
            continue
        rings = [list(poly.exterior.coords)] + [list(r.coords) for r in poly.interiors]
        for raw_ring in rings:
            pts = _densify_ring(raw_ring, max_seg=1.0)
            m = len(pts)
            if m < 3:
                continue
            es = np.array([p[0] for p in pts], dtype=np.float64)
            ns = np.array([p[1] for p in pts], dtype=np.float64)
            zs_g = np.full(m, flat_z_m, dtype=np.float32) if flat_z_m is not None else sampler.sample(es, ns)

            de = np.roll(es, -1) - np.roll(es, 1)
            dn = np.roll(ns, -1) - np.roll(ns, 1)
            ln = np.where(np.hypot(de, dn) > 1e-6, np.hypot(de, dn), 1.0)
            nx, ny = dn / ln, -de / ln

            pos = np.empty((m * 4, 3), dtype=np.float32)
            y_bot = (zs_g + lift_m - z0) * exag
            y_top = (zs_g + lift_m + height_m - z0) * exag
            in_x, in_z = (es - nx * hw - e0).astype(np.float32), (-(ns - ny * hw - n0)).astype(np.float32)
            out_x, out_z = (es + nx * hw - e0).astype(np.float32), (-(ns + ny * hw - n0)).astype(np.float32)
            pos[0::4, 0], pos[0::4, 1], pos[0::4, 2] = in_x, y_bot, in_z
            pos[1::4, 0], pos[1::4, 1], pos[1::4, 2] = out_x, y_bot, out_z
            pos[2::4, 0], pos[2::4, 1], pos[2::4, 2] = out_x, y_top, out_z
            pos[3::4, 0], pos[3::4, 1], pos[3::4, 2] = in_x, y_top, in_z

            idx = []
            for i in range(m):
                j = (i + 1) % m
                a, b = 4 * i, 4 * j
                idx.extend([
                    a + 1, b + 1, b + 2, a + 1, b + 2, a + 2,
                    a + 2, b + 2, b + 3, a + 2, b + 3, a + 3,
                    a + 3, b + 3, b + 0, a + 3, b + 0, a + 0,
                    a + 0, b + 0, b + 1, a + 0, b + 1, a + 1,
                ])
            col.add(pos, np.array(idx, dtype=np.uint32))
    return col.build()


def build_parcel_surface_mesh(
    parcel_geom_l93,
    sampler,
    e0: float,
    n0: float,
    z0: float,
    exag: float,
    inner_bbox: Tuple[float, float, float, float],
    flat_z_m: Optional[float] = None,
    lift_m: float = 0.06,
) -> Optional[MeshData]:
    col = MeshCollector()
    ie0, in0, ie1, in1 = inner_bbox
    iw, ih = ie1 - ie0, in1 - in0
    for poly in _iter_polygons(parcel_geom_l93):
        if poly.area < 1.0:
            continue
        step = max(1.0, min(3.5, math.sqrt(poly.area / 600.0)))
        pts = _densify_ring(list(poly.exterior.coords), max_seg=step)
        for hole in poly.interiors:
            pts.extend(_densify_ring(list(hole.coords), max_seg=step))
        if flat_z_m is None:
            minx, miny, maxx, maxy = poly.bounds
            gx = np.arange(minx + step * 0.5, maxx, step)
            gy = np.arange(miny + step * 0.5, maxy, step)
            if gx.size > 0 and gy.size > 0:
                xx, yy = np.meshgrid(gx, gy)
                eroded = poly.buffer(-step * 0.2)
                if not eroded.is_empty:
                    shapely.prepare(eroded)
                    mask = shapely.contains_xy(eroded, xx.ravel(), yy.ravel())
                    if mask.any():
                        pts.extend(zip(xx.ravel()[mask].tolist(), yy.ravel()[mask].tolist()))
        coords = np.array(pts, dtype=np.float64)
        _, uniq = np.unique(np.round(coords * 1000.0).astype(np.int64), axis=0, return_index=True)
        coords = coords[np.sort(uniq)]
        if coords.shape[0] < 3:
            continue
        try:
            simplices = Delaunay(coords).simplices
        except Exception:
            continue
        centroids = coords[simplices].mean(axis=1)
        shapely.prepare(poly)
        simplices = simplices[shapely.contains_xy(poly, centroids[:, 0], centroids[:, 1])]
        if simplices.size == 0:
            continue
        p0, p1, p2 = coords[simplices[:, 0]], coords[simplices[:, 1]], coords[simplices[:, 2]]
        a2 = (p1[:, 0] - p0[:, 0]) * (p2[:, 1] - p0[:, 1]) - (p1[:, 1] - p0[:, 1]) * (p2[:, 0] - p0[:, 0])
        flip = a2 < 0
        if flip.any():
            simplices[flip, 1], simplices[flip, 2] = simplices[flip, 2].copy(), simplices[flip, 1].copy()
        used = np.unique(simplices)
        remap = np.full(coords.shape[0], -1, dtype=np.int32)
        remap[used] = np.arange(used.size, dtype=np.int32)
        vc = coords[used]
        zs = np.full(vc.shape[0], flat_z_m, dtype=np.float32) if flat_z_m is not None else sampler.sample(vc[:, 0], vc[:, 1])
        pos = np.stack([
            (vc[:, 0] - e0).astype(np.float32),
            ((zs + lift_m - z0) * exag).astype(np.float32),
            (-(vc[:, 1] - n0)).astype(np.float32),
        ], axis=1)
        uv = np.stack([
            ((vc[:, 0] - ie0) / iw).astype(np.float32),
            ((in1 - vc[:, 1]) / ih).astype(np.float32),
        ], axis=1)
        col.add(pos, remap[simplices].astype(np.uint32).ravel(), uvs=uv)
    return col.build()
