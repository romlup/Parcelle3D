"""Reconstruction 3D hybride v2 des bâtiments (LOD2 LiDAR HD + RANSAC multi-plans
+ débords de toit / planches de rive + couronne LOD1 lointaine + façades procédurales).
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Callable, Optional, Tuple

import mapbox_earcut as earcut
import numpy as np
import shapely
from scipy import ndimage
from scipy.spatial import Delaunay
from shapely.geometry import LineString, MultiPolygon, Polygon, box, shape
from shapely.geometry.polygon import orient
from shapely.ops import split, unary_union
from shapely.strtree import STRtree

from .geometry import GridSampler
from .glb_writer import MeshCollector, MeshData
from .textures import FACADE_TILE_H_M, FACADE_TILE_W_M


@dataclass
class BuildingBuildResult:
    neighbors_roofs: Optional[MeshData]
    neighbors_fascia: Optional[MeshData]
    neighbors_walls: dict[str, Optional[MeshData]]  # enduit / pierre / bois
    neighbors_walls_plain: dict[str, Optional[MeshData]]  # petits abris sans fenêtres (mode procedural)
    parcel_roofs: Optional[MeshData]
    parcel_fascia: Optional[MeshData]
    parcel_walls: Optional[MeshData]
    distant_roofs: Optional[MeshData] = None
    distant_walls: Optional[MeshData] = None
    emitted_cleabs: set[str] = field(default_factory=set)
    core_geoms: list[Any] = field(default_factory=list)
    count_total: int = 0
    count_on_parcel: int = 0
    count_distant: int = 0
    roof_stats: dict[str, int] = field(default_factory=lambda: {
        "2_pans": 0,
        "4_pans": 0,
        "monopente": 0,
        "plat": 0,
        "multi_plans": 0,
        "complexe_lidar": 0,
        "lod1_bdtopo": 0,
    })


def classify_wall_material(props: dict[str, Any]) -> str:
    raw = str(props.get("materiaux_des_murs") or "").strip()
    digits = [ch for ch in raw if ch.isdigit()]
    if not digits:
        return "enduit"
    if "6" in digits:
        return "bois"
    if digits[0] in ("1", "2") or (len(digits) > 1 and digits[0] == "0" and digits[1] in ("1", "2")):
        return "pierre"
    return "enduit"


def _collect_polys(g, min_area: float = 0.05) -> list[Polygon]:
    res: list[Polygon] = []
    if g is None or g.is_empty:
        return res
    if isinstance(g, Polygon) and g.area > min_area:
        res.append(orient(g, 1.0))
    elif hasattr(g, "geoms"):
        for sub in g.geoms:
            res.extend(_collect_polys(sub, min_area=min_area))
    return res


def _earcut_polygon(poly: Polygon) -> Tuple[np.ndarray, np.ndarray]:
    poly = orient(poly, 1.0)
    ext = np.asarray(poly.exterior.coords, dtype=np.float64)[:-1, :2]
    if ext.shape[0] < 3:
        return np.empty((0, 2)), np.empty((0, 3), dtype=np.int64)
    rings = [ext]
    end_indices = [ext.shape[0]]
    total = ext.shape[0]
    for hole in poly.interiors:
        hc = np.asarray(hole.coords, dtype=np.float64)[:-1, :2]
        if hc.shape[0] >= 3:
            rings.append(hc)
            total += hc.shape[0]
            end_indices.append(total)
    verts = np.vstack(rings)
    try:
        flat = earcut.triangulate_float64(verts, np.array(end_indices, dtype=np.uint32))
    except Exception:
        return np.empty((0, 2)), np.empty((0, 3), dtype=np.int64)
    if flat.size < 3:
        return np.empty((0, 2)), np.empty((0, 3), dtype=np.int64)
    tris = flat.reshape(-1, 3).astype(np.int64)
    p0, p1, p2 = verts[tris[:, 0]], verts[tris[:, 1]], verts[tris[:, 2]]
    area2 = (p1[:, 0] - p0[:, 0]) * (p2[:, 1] - p0[:, 1]) - (p1[:, 1] - p0[:, 1]) * (p2[:, 0] - p0[:, 0])
    valid = np.abs(area2) > 1e-4
    tris, area2 = tris[valid], area2[valid]
    flip = area2 < 0
    if flip.any():
        tris[flip, 1], tris[flip, 2] = tris[flip, 2].copy(), tris[flip, 1].copy()
    return verts, tris


def _huber_lstsq(A: np.ndarray, y: np.ndarray, delta: float = 0.25, iters: int = 3) -> np.ndarray:
    w = np.ones(y.shape[0], dtype=np.float64)
    coef = np.zeros(A.shape[1], dtype=np.float64)
    for _ in range(iters):
        sw = np.sqrt(w)[:, None]
        try:
            coef, _, _, _ = np.linalg.lstsq(A * sw, y * sw[:, 0], rcond=None)
        except np.linalg.LinAlgError:
            break
        r = np.abs(y - A @ coef)
        w = np.where(r <= delta, 1.0, delta / np.maximum(r, 1e-6))
    return coef


def _expand_roof_avoiding_neighbors(
    poly: Polygon,
    overhang_m: float,
    all_polys: list[Polygon],
    tree: Optional[STRtree],
    self_idx: int,
) -> Polygon:
    """Étend l'emprise de toiture d'un débord `overhang_m` sans empiéter sur les murs mitoyens."""
    if overhang_m < 0.05 or tree is None:
        return poly
    try:
        expanded = poly.buffer(overhang_m, join_style="mitre", mitre_limit=2.4)
        if not expanded.is_valid:
            expanded = expanded.buffer(0)
        cand_idxs = tree.query(poly.buffer(overhang_m + 0.4))
        blockers = []
        for ci in cand_idxs:
            ci_int = int(ci)
            if ci_int == self_idx:
                continue
            other = all_polys[ci_int]
            if expanded.intersects(other):
                blockers.append(other.buffer(0.04, join_style="mitre", mitre_limit=2.0))
        if blockers:
            cut = expanded.difference(unary_union(blockers))
            merged = cut.union(poly)
            parts = _collect_polys(merged, min_area=poly.area * 0.5)
            if parts:
                best = max(parts, key=lambda g: g.intersection(poly).area)
                if not best.is_valid:
                    best = best.buffer(0)
                if isinstance(best, Polygon) and best.area >= poly.area * 0.95:
                    return orient(best, 1.0)
            return poly
        if isinstance(expanded, Polygon) and expanded.area >= poly.area:
            return orient(expanded, 1.0)
    except Exception:
        pass
    return poly


def _fit_parametric_roof(
    poly: Polygon,
    pts_e: np.ndarray,
    pts_n: np.ndarray,
    pts_z: np.ndarray,
) -> Optional[Tuple[str, Callable[[Polygon], list[Polygon]], Callable[[np.ndarray, np.ndarray], np.ndarray]]]:
    """Teste Plat / Monopente / 2 pans / 4 pans. Retourne (label, split_fn, fn_z)."""
    if pts_z.size < 8:
        return None
    ombb = poly.minimum_rotated_rectangle
    if not isinstance(ombb, Polygon) or ombb.area < 4.0:
        return None
    rect_ratio = float(poly.area / ombb.area)
    if len(poly.interiors) > 0 or rect_ratio < 0.70:
        return None

    rc = np.asarray(ombb.exterior.coords, dtype=np.float64)[:4, :2]
    center = rc.mean(axis=0)
    d01, d12 = rc[1] - rc[0], rc[2] - rc[1]
    l01, l12 = float(np.linalg.norm(d01)), float(np.linalg.norm(d12))
    if l01 < 1.5 or l12 < 1.5:
        return None

    if l01 >= l12:
        u_hat = d01 / l01
        L, W = l01, l12
    else:
        u_hat = d12 / l12
        L, W = l12, l01
    v_hat = np.array([-u_hat[1], u_hat[0]])

    rel = np.stack([pts_e - center[0], pts_n - center[1]], axis=1)
    u = rel @ u_hat
    v = rel @ v_hat
    z = pts_z.astype(np.float64)

    def to_uv(ea: np.ndarray, na: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        de, dn = ea - center[0], na - center[1]
        return de * u_hat[0] + dn * u_hat[1], de * v_hat[0] + dn * v_hat[1]

    def uv_to_en(uu: float, vv: float) -> Tuple[float, float]:
        return (
            float(center[0] + uu * u_hat[0] + vv * v_hat[0]),
            float(center[1] + uu * u_hat[1] + vv * v_hat[1]),
        )

    def err_metrics(pred: np.ndarray) -> Tuple[float, float]:
        r = np.abs(z - pred)
        p85 = float(np.percentile(r, 85))
        p90 = float(np.percentile(r, 90))
        mae = float(np.mean(r[r <= p90])) if np.any(r <= p90) else float(np.mean(r))
        return mae, p85

    z_flat = float(np.median(z))
    best_mae, best_p85 = err_metrics(np.full_like(z, z_flat))
    best_name, best_score, best_params = "plat", best_mae, z_flat

    # Monopente
    A_shed = np.stack([np.ones_like(u), u, v], axis=1)
    c_shed = _huber_lstsq(A_shed, z)
    if 0.08 <= math.hypot(c_shed[1], c_shed[2]) <= 1.35:
        ms, ps = err_metrics(A_shed @ c_shed)
        if ms + 0.16 < best_score:
            best_name, best_mae, best_p85, best_score, best_params = "monopente", ms, ps, ms + 0.16, c_shed

    # 2 pans longitudinal
    if W >= 3.0 and pts_z.size >= 14:
        best_gl = (1e9, 1e9, 0.0, 0.0, 0.0)
        for frac in (0.0, -0.07, 0.07, -0.14, 0.14, -0.22, 0.22):
            v0 = frac * W
            dv = np.abs(v - v0)
            cg = _huber_lstsq(np.stack([np.ones_like(dv), -dv], axis=1), z, iters=2)
            zr, s = float(cg[0]), float(cg[1])
            if 0.14 <= s <= 1.50:
                mg, pg = err_metrics(zr - s * dv)
                if mg < best_gl[0]:
                    best_gl = (mg, pg, zr, s, v0)
        if best_gl[0] + 0.22 < best_score:
            best_name, best_mae, best_p85, best_score, best_params = "gable_u", best_gl[0], best_gl[1], best_gl[0] + 0.22, best_gl[2:]

    # 2 pans transversal
    if L >= 3.0 and pts_z.size >= 14:
        best_gw = (1e9, 1e9, 0.0, 0.0, 0.0)
        for frac in (0.0, -0.07, 0.07, -0.14, 0.14):
            u0 = frac * L
            du = np.abs(u - u0)
            cg = _huber_lstsq(np.stack([np.ones_like(du), -du], axis=1), z, iters=2)
            zr, s = float(cg[0]), float(cg[1])
            if 0.14 <= s <= 1.50:
                mg, pg = err_metrics(zr - s * du)
                if mg < best_gw[0]:
                    best_gw = (mg, pg, zr, s, u0)
        if best_gw[0] + 0.22 < best_score:
            best_name, best_mae, best_p85, best_score, best_params = "gable_v", best_gw[0], best_gw[1], best_gw[0] + 0.22, best_gw[2:]

    # 4 pans (croupe)
    if W >= 4.5 and L >= 4.5 and rect_ratio >= 0.80 and pts_z.size >= 24:
        best_hp = (1e9, 1e9, 0.0, 0.0, 0.0)
        nat_hr = max(0.0, (L - W) * 0.5)
        av, au = np.abs(v), np.abs(u)
        for hr in sorted({0.0, nat_hr, nat_hr * 0.65, min(L * 0.40, nat_hr * 1.35 + 0.08 * L), max(0.0, (L - 0.7 * W) * 0.5)}):
            d_hip = np.maximum(av, np.maximum(0.0, au - hr))
            ch = _huber_lstsq(np.stack([np.ones_like(d_hip), -d_hip], axis=1), z, iters=2)
            zr, s = float(ch[0]), float(ch[1])
            if 0.16 <= s <= 1.35:
                mh, ph = err_metrics(zr - s * d_hip)
                if mh < best_hp[0]:
                    best_hp = (mh, ph, zr, s, hr)
        if best_hp[0] + 0.32 < best_score:
            best_name, best_mae, best_p85, best_score, best_params = "hip", best_hp[0], best_hp[1], best_hp[0] + 0.32, best_hp[2:]

    max_mae = 0.42 if rect_ratio >= 0.85 else 0.30
    max_p85 = 0.75 if rect_ratio >= 0.85 else 0.55
    if best_mae > max_mae or best_p85 > max_p85:
        return None

    pad = L + W + 12.0
    if best_name == "plat":
        zc = float(best_params)
        return "plat", lambda p: [p], lambda ea, na, _z=zc: np.full(ea.shape, _z, dtype=np.float64)

    if best_name == "monopente":
        c0, cu, cv = float(best_params[0]), float(best_params[1]), float(best_params[2])
        def fn_shed(ea: np.ndarray, na: np.ndarray) -> np.ndarray:
            uu, vv = to_uv(ea, na)
            return c0 + cu * uu + cv * vv
        return "monopente", lambda p: [p], fn_shed

    if best_name == "gable_u":
        zr, s, v0 = best_params
        ridge = LineString([uv_to_en(-pad, v0), uv_to_en(pad, v0)])
        return (
            "2_pans",
            lambda p, _r=ridge: _collect_polys(split(p, _r)) or [p],
            lambda ea, na, _zr=zr, _s=s, _v0=v0: _zr - _s * np.abs(to_uv(ea, na)[1] - _v0),
        )

    if best_name == "gable_v":
        zr, s, u0 = best_params
        ridge = LineString([uv_to_en(u0, -pad), uv_to_en(u0, pad)])
        return (
            "2_pans",
            lambda p, _r=ridge: _collect_polys(split(p, _r)) or [p],
            lambda ea, na, _zr=zr, _s=s, _u0=u0: _zr - _s * np.abs(to_uv(ea, na)[0] - _u0),
        )

    zr, s, hr = best_params
    regions = [
        Polygon([uv_to_en(-hr, 0), uv_to_en(hr, 0), uv_to_en(hr + pad, pad), uv_to_en(-hr - pad, pad)])
        if hr > 1e-3 else Polygon([uv_to_en(0, 0), uv_to_en(pad, pad), uv_to_en(-pad, pad)]),
        Polygon([uv_to_en(hr, 0), uv_to_en(-hr, 0), uv_to_en(-hr - pad, -pad), uv_to_en(hr + pad, -pad)])
        if hr > 1e-3 else Polygon([uv_to_en(0, 0), uv_to_en(-pad, -pad), uv_to_en(pad, -pad)]),
        Polygon([uv_to_en(hr, 0), uv_to_en(hr + pad, -pad), uv_to_en(hr + pad, pad)]),
        Polygon([uv_to_en(-hr, 0), uv_to_en(-hr - pad, pad), uv_to_en(-hr - pad, -pad)]),
    ]
    def split_hip(p: Polygon) -> list[Polygon]:
        out: list[Polygon] = []
        for reg in regions:
            out.extend(_collect_polys(p.intersection(reg)))
        return out or [p]
    return (
        "4_pans",
        split_hip,
        lambda ea, na, _zr=zr, _s=s, _hr=hr: _zr - _s * np.maximum(np.abs(to_uv(ea, na)[1]), np.maximum(0.0, np.abs(to_uv(ea, na)[0]) - _hr)),
    )


def _ransac_multiplane_raster(
    mns_patch: np.ndarray,
    valid_patch: np.ndarray,
    pxx: np.ndarray,
    pyy: np.ndarray,
    max_planes: int = 6,
    dist_thresh: float = 0.24,
) -> Tuple[np.ndarray, bool]:
    """Segmente un toit complexe en plans dominants par RANSAC itératif + Huber IRLS.

    Retourne (raster_nettoye_float32, est_multi_plans).
    """
    filled = mns_patch.astype(np.float32).copy()
    if not valid_patch.all():
        _, indices = ndimage.distance_transform_edt(~valid_patch, return_indices=True)
        filled[~valid_patch] = filled[tuple(indices[:, ~valid_patch])]
    median_ref = ndimage.median_filter(filled, size=3, mode="nearest").astype(np.float32)

    pts_mask = valid_patch.copy()
    n_total = int(pts_mask.sum())
    if n_total < 28:
        return median_ref, False

    cx = float(pxx[pts_mask].mean())
    cy = float(pyy[pts_mask].mean())
    rx_all = (pxx - cx).astype(np.float64)
    ry_all = (pyy - cy).astype(np.float64)

    rem_r, rem_c = np.nonzero(pts_mask)
    rng = np.random.default_rng(1337 + n_total)
    planes: list[Tuple[float, float, float]] = []
    min_inliers = max(12, int(n_total * 0.06))
    covered = 0

    for _ in range(max_planes):
        m = rem_r.size
        if m < min_inliers:
            break
        xs = rx_all[rem_r, rem_c]
        ys = ry_all[rem_r, rem_c]
        zs = mns_patch[rem_r, rem_c].astype(np.float64)

        best_inl = None
        best_cnt = 0
        best_coef = None
        n_trials = min(90, max(35, m // 2))

        for _t in range(n_trials):
            i0, i1, i2 = rng.choice(m, size=3, replace=False)
            dx1, dy1 = xs[i1] - xs[i0], ys[i1] - ys[i0]
            dx2, dy2 = xs[i2] - xs[i0], ys[i2] - ys[i0]
            det = dx1 * dy2 - dy1 * dx2
            if abs(det) < 0.8:
                continue
            dz1, dz2 = zs[i1] - zs[i0], zs[i2] - zs[i0]
            a = (dz1 * dy2 - dz2 * dy1) / det
            b = (dx1 * dz2 - dx2 * dz1) / det
            if a * a + b * b > 1.45 * 1.45:
                continue
            c0 = zs[i0] - a * xs[i0] - b * ys[i0]
            err = np.abs(zs - (a * xs + b * ys + c0))
            inl = err <= dist_thresh
            cnt = int(inl.sum())
            if cnt > best_cnt:
                best_cnt = cnt
                best_inl = inl
                best_coef = (a, b, c0)

        if best_inl is None or best_cnt < min_inliers or best_coef is None:
            break

        # Raffiner sur les inliers (moindres carrés Huber)
        A = np.stack([xs[best_inl], ys[best_inl], np.ones(best_cnt)], axis=1)
        coef = _huber_lstsq(A, zs[best_inl], delta=0.18, iters=2)
        if coef[0] * coef[0] + coef[1] * coef[1] <= 1.50 * 1.50:
            a, b, c0 = float(coef[0]), float(coef[1]), float(coef[2])
        else:
            a, b, c0 = best_coef

        # Re-capturer tous les inliers dans le résidu raffiné
        final_inl = np.abs(zs - (a * xs + b * ys + c0)) <= (dist_thresh * 1.2)
        planes.append((a, b, c0))
        covered += int(final_inl.sum())
        keep = ~final_inl
        rem_r, rem_c = rem_r[keep], rem_c[keep]
        if covered / float(n_total) >= 0.90:
            break

    if len(planes) < 2 or (covered / float(n_total)) < 0.70:
        return median_ref, False

    # Affecter chaque pixel au plan le plus proche du MNS médian, puis lisser les étiquettes (3×3)
    h, w = mns_patch.shape
    preds = np.stack([a * rx_all + b * ry_all + c0 for (a, b, c0) in planes], axis=0)  # (P, H, W)
    errs = np.abs(preds - median_ref[None, :, :])
    labels = np.argmin(errs, axis=0).astype(np.int32)
    if h >= 5 and w >= 5:
        labels = ndimage.median_filter(labels, size=3, mode="nearest")
    min_err = np.take_along_axis(errs, labels[None, :, :], axis=0)[0]
    # Clamping anti-extrapolation sauvage sur les bords lointains
    z_lo, z_hi = float(median_ref[valid_patch].min()) - 0.8, float(median_ref[valid_patch].max()) + 0.8

    out = median_ref.copy()
    rr, cc = np.indices((h, w))
    snapped = np.clip(preds[labels, rr, cc], z_lo, z_hi).astype(np.float32)
    accept = min_err <= 0.65
    out[accept] = snapped[accept]
    return out, True


def _boundary_edges_from_pieces(
    pieces: list[Polygon],
    fn_z: Callable[[np.ndarray, np.ndarray], np.ndarray],
    mnt_sampler,
) -> list[Tuple[Tuple[float, float, float], Tuple[float, float, float]]]:
    directed: dict[Tuple[Tuple[int, int], Tuple[int, int]], Tuple[Tuple[float, float, float], Tuple[float, float, float]]] = {}

    def qkey(e: float, n: float) -> Tuple[int, int]:
        return (int(round(e * 1000.0)), int(round(n * 1000.0)))

    for piece in pieces:
        verts2, tris = _earcut_polygon(piece)
        if tris.size == 0:
            continue
        es, ns = verts2[:, 0], verts2[:, 1]
        zs = np.maximum(fn_z(es, ns), mnt_sampler.sample(es, ns) + 1.6)
        for tri in tris:
            for a, b in ((tri[0], tri[1]), (tri[1], tri[2]), (tri[2], tri[0])):
                ka = qkey(float(es[a]), float(ns[a]))
                kb = qkey(float(es[b]), float(ns[b]))
                if ka == kb:
                    continue
                if (kb, ka) in directed:
                    del directed[(kb, ka)]
                else:
                    directed[(ka, kb)] = (
                        (float(es[a]), float(ns[a]), float(zs[a])),
                        (float(es[b]), float(ns[b]), float(zs[b])),
                    )
    return list(directed.values())


def _emit_fascia_and_soffit(
    roof_tris_pos: list[Tuple[np.ndarray, np.ndarray]],  # list of (v_pos, tris)
    roof_edges: list[Tuple[Tuple[float, float, float], Tuple[float, float, float]]],
    fascia_col: MeshCollector,
    e0: float,
    n0: float,
    z0: float,
    exag: float,
    fascia_m: float = 0.24,
) -> None:
    """Émet la planche de rive verticale et la sous-face (soffite) d'un toit en débord."""
    dy = fascia_m * exag
    # 1. Sous-face (mêmes triangles décalés vers le bas, winding inversé)
    for v_pos, tris in roof_tris_pos:
        b_pos = v_pos.copy()
        b_pos[:, 1] -= dy
        b_tris = tris[:, [0, 2, 1]].astype(np.uint32).ravel()
        fascia_col.add(b_pos, b_tris, normals=None)

    # 2. Planches de rive verticales sur la bordure extérieure du toit
    if not roof_edges:
        return
    n_e = len(roof_edges)
    pos = np.empty((n_e * 4, 3), dtype=np.float32)
    nor = np.empty((n_e * 4, 3), dtype=np.float32)
    idx = np.empty(n_e * 6, dtype=np.uint32)
    for i, ((ea, na, za), (eb, nb, zb)) in enumerate(roof_edges):
        xa, za_g = ea - e0, -(na - n0)
        xb, zb_g = eb - e0, -(nb - n0)
        dx, dz = xb - xa, zb_g - za_g
        ln = max(1e-4, math.hypot(dx, dz))
        nx, nz = -dz / ln, dx / ln
        ya_t, yb_t = (za - z0) * exag, (zb - z0) * exag
        b = i * 4
        pos[b + 0] = (xa, ya_t - dy, za_g)
        pos[b + 1] = (xb, yb_t - dy, zb_g)
        pos[b + 2] = (xb, yb_t, zb_g)
        pos[b + 3] = (xa, ya_t, za_g)
        nor[b : b + 4] = (nx, 0.0, nz)
        k = i * 6
        idx[k : k + 6] = (b, b + 1, b + 2, b, b + 2, b + 3)
    fascia_col.add(pos, idx, normals=nor)


def _emit_walls_from_edges(
    edges: list[Tuple[Tuple[float, float, float], Tuple[float, float, float]]],
    wall_col: MeshCollector,
    e0: float,
    n0: float,
    z0: float,
    exag: float,
    z_floor_min: float,
    procedural_uv: bool = False,
    z_uv_ref: float = 0.0,
) -> None:
    if not edges:
        return
    n_e = len(edges)
    pos = np.empty((n_e * 4, 3), dtype=np.float32)
    nor = np.empty((n_e * 4, 3), dtype=np.float32)
    uv = np.empty((n_e * 4, 2), dtype=np.float32)
    idx = np.empty(n_e * 6, dtype=np.uint32)

    u_cursor = 0.0
    for i, ((ea, na, za), (eb, nb, zb)) in enumerate(edges):
        xa, za_g = ea - e0, -(na - n0)
        xb, zb_g = eb - e0, -(nb - n0)
        dx, dz = xb - xa, zb_g - za_g
        seg_len = max(1e-4, math.hypot(dx, dz))
        nx, nz = -dz / seg_len, dx / seg_len
        ya_top = (za - z0) * exag
        yb_top = (zb - z0) * exag
        y_bot = (z_floor_min - z0) * exag

        b = i * 4
        pos[b + 0] = (xa, y_bot, za_g)
        pos[b + 1] = (xb, y_bot, zb_g)
        pos[b + 2] = (xb, yb_top, zb_g)
        pos[b + 3] = (xa, ya_top, za_g)
        nor[b : b + 4] = (nx, 0.0, nz)

        if procedural_uv:
            # v = 0 en haut de la tuile, v croissant vers le bas -> étages strictement horizontaux et droits
            u0 = u_cursor / FACADE_TILE_W_M
            u1 = (u_cursor + seg_len) / FACADE_TILE_W_M
            vb = (z_uv_ref - z_floor_min) / FACADE_TILE_H_M
            vta = (z_uv_ref - za) / FACADE_TILE_H_M
            vtb = (z_uv_ref - zb) / FACADE_TILE_H_M
            uv[b + 0] = (u0, vb)
            uv[b + 1] = (u1, vb)
            uv[b + 2] = (u1, vtb)
            uv[b + 3] = (u0, vta)
        else:
            ha = max(0.0, za - z_floor_min)
            hb = max(0.0, zb - z_floor_min)
            uv[b + 0] = (u_cursor, 0.0)
            uv[b + 1] = (u_cursor + seg_len, 0.0)
            uv[b + 2] = (u_cursor + seg_len, hb)
            uv[b + 3] = (u_cursor, ha)
        u_cursor += seg_len

        k = i * 6
        idx[k : k + 6] = (b, b + 1, b + 2, b, b + 2, b + 3)

    wall_col.add(pos, idx, normals=nor, uvs=uv)


def _emit_planar_building(
    wall_poly: Polygon,
    roof_poly: Polygon,
    split_fn: Callable[[Polygon], list[Polygon]],
    fn_z: Callable[[np.ndarray, np.ndarray], np.ndarray],
    mnt_sampler,
    roof_col: MeshCollector,
    fascia_col: Optional[MeshCollector],
    wall_col: MeshCollector,
    e0: float,
    n0: float,
    z0: float,
    exag: float,
    ortho_bbox: Tuple[float, float, float, float],
    z_floor_min: float,
    has_overhang: bool,
    procedural_uv: bool,
    z_uv_ref: float,
) -> None:
    oe0, on0, oe1, on1 = ortho_bbox
    ow, oh = oe1 - oe0, on1 - on0

    roof_pieces = split_fn(roof_poly)
    wall_pieces = split_fn(wall_poly) if has_overhang else roof_pieces

    roof_tris_pos: list[Tuple[np.ndarray, np.ndarray]] = []
    for piece in roof_pieces:
        verts2, tris = _earcut_polygon(piece)
        if tris.size == 0:
            continue
        es, ns = verts2[:, 0], verts2[:, 1]
        zs = np.maximum(fn_z(es, ns), mnt_sampler.sample(es, ns) + 1.6)
        v_pos = np.stack([
            (es - e0).astype(np.float32),
            ((zs - z0) * exag).astype(np.float32),
            (-(ns - n0)).astype(np.float32),
        ], axis=1)
        v_uv = np.stack([
            np.clip((es - oe0) / ow, 0.0, 1.0).astype(np.float32),
            np.clip((on1 - ns) / oh, 0.0, 1.0).astype(np.float32),
        ], axis=1)
        t0, t1, t2 = v_pos[tris[:, 0]], v_pos[tris[:, 1]], v_pos[tris[:, 2]]
        fn = np.cross(t1 - t0, t2 - t0).sum(axis=0)
        ln = float(np.linalg.norm(fn))
        fn = (fn / ln if fn[1] >= 0 else -fn / ln) if ln > 1e-8 else np.array([0.0, 1.0, 0.0], dtype=np.float32)
        roof_col.add(v_pos, tris.astype(np.uint32).ravel(), normals=np.tile(fn.astype(np.float32), (v_pos.shape[0], 1)), uvs=v_uv)
        if has_overhang:
            roof_tris_pos.append((v_pos, tris))

    if has_overhang and fascia_col is not None and roof_tris_pos:
        roof_edges = _boundary_edges_from_pieces(roof_pieces, fn_z, mnt_sampler)
        _emit_fascia_and_soffit(roof_tris_pos, roof_edges, fascia_col, e0, n0, z0, exag)

    wall_edges = _boundary_edges_from_pieces(wall_pieces, fn_z, mnt_sampler)
    _emit_walls_from_edges(wall_edges, wall_col, e0, n0, z0, exag, z_floor_min, procedural_uv=procedural_uv, z_uv_ref=z_uv_ref)


def _densify_coords(coords: np.ndarray, max_seg: float) -> list[Tuple[float, float]]:
    out: list[Tuple[float, float]] = []
    for i in range(coords.shape[0] - 1):
        x0, y0 = float(coords[i, 0]), float(coords[i, 1])
        x1, y1 = float(coords[i + 1, 0]), float(coords[i + 1, 1])
        steps = max(1, int(math.ceil(math.hypot(x1 - x0, y1 - y0) / max_seg)))
        for s in range(steps):
            t = s / steps
            out.append((x0 + (x1 - x0) * t, y0 + (y1 - y0) * t))
    return out


def _triangulate_poly_with_interior(poly: Polygon, step: float) -> Tuple[np.ndarray, np.ndarray]:
    pts = _densify_coords(np.asarray(poly.exterior.coords), max_seg=step)
    for hole in poly.interiors:
        pts.extend(_densify_coords(np.asarray(hole.coords), max_seg=step))
    minx, miny, maxx, maxy = poly.bounds
    gx = np.arange(minx + step * 0.4, maxx, step)
    gy = np.arange(miny + step * 0.4, maxy, step)
    if gx.size > 0 and gy.size > 0:
        xx, yy = np.meshgrid(gx, gy)
        inner_p = poly.buffer(-step * 0.3)
        if not inner_p.is_empty:
            shapely.prepare(inner_p)
            mask = shapely.contains_xy(inner_p, xx.ravel(), yy.ravel())
            if mask.any():
                pts.extend(zip(xx.ravel()[mask].tolist(), yy.ravel()[mask].tolist()))
    coords = np.array(pts, dtype=np.float64)
    _, uniq = np.unique(np.round(coords * 1000.0).astype(np.int64), axis=0, return_index=True)
    coords = coords[np.sort(uniq)]
    if coords.shape[0] < 3:
        return np.empty((0, 2)), np.empty((0, 3), dtype=np.int64)
    try:
        tris = Delaunay(coords).simplices.astype(np.int64)
    except Exception:
        return np.empty((0, 2)), np.empty((0, 3), dtype=np.int64)
    centroids = coords[tris].mean(axis=1)
    shapely.prepare(poly)
    tris = tris[shapely.contains_xy(poly, centroids[:, 0], centroids[:, 1])]
    if tris.size == 0:
        return np.empty((0, 2)), np.empty((0, 3), dtype=np.int64)
    p0, p1, p2 = coords[tris[:, 0]], coords[tris[:, 1]], coords[tris[:, 2]]
    a2 = (p1[:, 0] - p0[:, 0]) * (p2[:, 1] - p0[:, 1]) - (p1[:, 1] - p0[:, 1]) * (p2[:, 0] - p0[:, 0])
    ok = np.abs(a2) > 1e-4
    tris, a2 = tris[ok], a2[ok]
    flip = a2 < 0
    if flip.any():
        tris[flip, 1], tris[flip, 2] = tris[flip, 2].copy(), tris[flip, 1].copy()
    used = np.unique(tris)
    remap = np.full(coords.shape[0], -1, dtype=np.int32)
    remap[used] = np.arange(used.size, dtype=np.int32)
    return coords[used], remap[tris]


def _emit_with_crease_normals(
    v_pos: np.ndarray,
    v_uv: np.ndarray,
    tris: np.ndarray,
    col: MeshCollector,
    crease_deg: float = 22.0,
) -> None:
    """Émet un maillage avec arêtes vives (hard edges) lorsque l'angle dièdre > crease_deg."""
    n_t = tris.shape[0]
    t0, t1, t2 = v_pos[tris[:, 0]], v_pos[tris[:, 1]], v_pos[tris[:, 2]]
    fn = np.cross(t1 - t0, t2 - t0)
    fl = np.linalg.norm(fn, axis=1, keepdims=True)
    fn_unit = fn / np.maximum(fl, 1e-10)
    cos_thr = math.cos(math.radians(crease_deg))

    # Grouper les triangles incidents à chaque sommet
    vert_tris: list[list[int]] = [[] for _ in range(v_pos.shape[0])]
    for ti in range(n_t):
        vert_tris[int(tris[ti, 0])].append(ti)
        vert_tris[int(tris[ti, 1])].append(ti)
        vert_tris[int(tris[ti, 2])].append(ti)

    out_pos = np.empty((n_t * 3, 3), dtype=np.float32)
    out_uv = np.empty((n_t * 3, 2), dtype=np.float32)
    out_nor = np.empty((n_t * 3, 3), dtype=np.float32)
    out_idx = np.arange(n_t * 3, dtype=np.uint32)

    for ti in range(n_t):
        ni = fn_unit[ti]
        for k in range(3):
            vi = int(tris[ti, k])
            slot = ti * 3 + k
            out_pos[slot] = v_pos[vi]
            out_uv[slot] = v_uv[vi]
            acc = np.zeros(3, dtype=np.float32)
            for tj in vert_tris[vi]:
                if float(np.dot(ni, fn_unit[tj])) >= cos_thr:
                    acc += fn[tj]
            ln = float(np.linalg.norm(acc))
            out_nor[slot] = acc / ln if ln > 1e-10 else ni

    col.add(out_pos, out_idx, normals=out_nor, uvs=out_uv)


def _emit_complex_mns_building(
    wall_poly: Polygon,
    roof_poly: Polygon,
    has_overhang: bool,
    mns_patch: np.ndarray,
    valid_patch: np.ndarray,
    pxx: np.ndarray,
    pyy: np.ndarray,
    patch_e0: float,
    patch_n1: float,
    mns_step: float,
    mnt_sampler,
    roof_col: MeshCollector,
    fascia_col: Optional[MeshCollector],
    wall_col: MeshCollector,
    e0: float,
    n0: float,
    z0: float,
    exag: float,
    ortho_bbox: Tuple[float, float, float, float],
    z_floor_min: float,
    procedural_uv: bool,
    z_uv_ref: float,
) -> Optional[str]:
    """Reconstruit un toit complexe (RANSAC multi-plans prioritaire + repli médian) + arêtes vives."""
    if valid_patch.sum() < 6:
        return None

    clean_raster, is_multi = _ransac_multiplane_raster(mns_patch, valid_patch, pxx, pyy)
    sampler_mns = GridSampler(clean_raster, patch_e0, patch_n1, mns_step, pixel_center_at_edge=False)

    area = float(wall_poly.area)
    step = 0.80 if area <= 450.0 else (1.10 if area <= 1500.0 else 1.45)

    r_vc, r_tris = _triangulate_poly_with_interior(roof_poly, step)
    if r_tris.size == 0:
        return None
    r_es, r_ns = r_vc[:, 0], r_vc[:, 1]
    r_zs = np.maximum(sampler_mns.sample(r_es, r_ns).astype(np.float64), mnt_sampler.sample(r_es, r_ns).astype(np.float64) + 1.6)

    oe0, on0, oe1, on1 = ortho_bbox
    ow, oh = oe1 - oe0, on1 - on0
    v_pos = np.stack([
        (r_es - e0).astype(np.float32),
        ((r_zs - z0) * exag).astype(np.float32),
        (-(r_ns - n0)).astype(np.float32),
    ], axis=1)
    v_uv = np.stack([
        np.clip((r_es - oe0) / ow, 0.0, 1.0).astype(np.float32),
        np.clip((on1 - r_ns) / oh, 0.0, 1.0).astype(np.float32),
    ], axis=1)

    _emit_with_crease_normals(v_pos, v_uv, r_tris, roof_col, crease_deg=22.0)

    def _extract_edges(vc: np.ndarray, zs: np.ndarray, tris: np.ndarray):
        directed: dict[Tuple[int, int], Tuple[Tuple[float, float, float], Tuple[float, float, float]]] = {}
        for t in tris:
            for a, b in ((int(t[0]), int(t[1])), (int(t[1]), int(t[2])), (int(t[2]), int(t[0]))):
                if (b, a) in directed:
                    del directed[(b, a)]
                else:
                    directed[(a, b)] = (
                        (float(vc[a, 0]), float(vc[a, 1]), float(zs[a])),
                        (float(vc[b, 0]), float(vc[b, 1]), float(zs[b])),
                    )
        return list(directed.values())

    if has_overhang and fascia_col is not None:
        roof_edges = _extract_edges(r_vc, r_zs, r_tris)
        _emit_fascia_and_soffit([(v_pos, r_tris)], roof_edges, fascia_col, e0, n0, z0, exag)
        w_vc, w_tris = _triangulate_poly_with_interior(wall_poly, step)
        if w_tris.size > 0:
            w_zs = np.maximum(
                sampler_mns.sample(w_vc[:, 0], w_vc[:, 1]).astype(np.float64),
                mnt_sampler.sample(w_vc[:, 0], w_vc[:, 1]).astype(np.float64) + 1.6,
            )
            wall_edges = _extract_edges(w_vc, w_zs, w_tris)
        else:
            wall_edges = roof_edges
    else:
        wall_edges = _extract_edges(r_vc, r_zs, r_tris)

    _emit_walls_from_edges(wall_edges, wall_col, e0, n0, z0, exag, z_floor_min, procedural_uv=procedural_uv, z_uv_ref=z_uv_ref)
    return "multi_plans" if is_multi else "complexe_lidar"


def _building_fallback_z(props: dict[str, Any], z_g_med: float, z_g_max: float) -> Tuple[float, Optional[float], Optional[float], Optional[float]]:
    h_bd = props.get("hauteur")
    h_bd = float(h_bd) if h_bd is not None and float(h_bd) > 0.5 else None
    z_t_max = props.get("altitude_maximale_toit")
    z_t_max = float(z_t_max) if z_t_max is not None and float(z_t_max) > -200 else None
    z_t_min = props.get("altitude_minimale_toit")
    z_t_min = float(z_t_min) if z_t_min is not None and float(z_t_min) > -200 else None

    if z_t_max is not None:
        zf = z_t_max
    elif z_t_min is not None:
        zf = z_t_min
    elif h_bd is not None:
        zf = z_g_med + h_bd
    else:
        zf = z_g_med + 5.5
    return max(zf, z_g_max + 2.0), h_bd, z_t_min, z_t_max


def build_buildings(
    features_l93: list[dict[str, Any]],
    parcel_geom_l93,
    inner_bbox: Tuple[float, float, float, float],
    outer_enabled: bool,
    outer_bbox: Tuple[float, float, float, float],
    mnt_sampler,
    mns_grid: Optional[np.ndarray],
    mns_valid: Optional[np.ndarray],
    mns_bbox: Tuple[float, float, float, float],
    ortho_bbox: Tuple[float, float, float, float],
    e0: float,
    n0: float,
    z0: float,
    exag: float,
    lod_mode: str = "lod2",
    buildings_style: str = "textured",  # 'textured' | 'procedural' | 'maquette'
    parcel_buildings_mode: str = "separate",  # 'separate' | 'exclude'
    roof_overhang_m: float = 0.45,
    distant_features_l93: Optional[list[dict[str, Any]]] = None,
    distant_radius_m: float = 1200.0,
) -> BuildingBuildResult:
    result = BuildingBuildResult(
        neighbors_roofs=None,
        neighbors_fascia=None,
        neighbors_walls={"enduit": None, "pierre": None, "bois": None},
        neighbors_walls_plain={"enduit": None, "pierre": None, "bois": None},
        parcel_roofs=None,
        parcel_fascia=None,
        parcel_walls=None,
    )

    inner_box = box(*inner_bbox)
    solo_clip = inner_box.buffer(-0.4)
    shapely.prepare(inner_box)
    shapely.prepare(solo_clip)
    shapely.prepare(parcel_geom_l93)

    # Passe 1 : collecter tous les polygones du cœur HD (entiers si leur centroïde est dedans et outer actif)
    parsed: list[Tuple[dict[str, Any], Polygon, bool, str]] = []
    all_polys: list[Polygon] = []

    for feat in features_l93:
        raw_geom = feat.get("geometry")
        if not raw_geom:
            continue
        try:
            geom = shape(raw_geom)
        except Exception:
            continue
        if geom.is_empty:
            continue
        if not geom.is_valid:
            geom = geom.buffer(0)
        if geom.area < 4.0:
            continue

        props = feat.get("properties", {})
        cleabs = str(props.get("cleabs") or "")

        if outer_enabled:
            # Ne plus trancher les bâtiments à cheval : garder entier si le centre est dans le cœur HD
            c = geom.centroid
            if not inner_box.contains(c):
                continue
        else:
            if not solo_clip.intersects(geom):
                continue
            if not solo_clip.contains(geom):
                geom = geom.intersection(solo_clip)
                if geom.is_empty or geom.area < 4.0:
                    continue

        on_parcel = False
        if parcel_geom_l93.intersects(geom):
            if parcel_geom_l93.intersection(geom).area / max(geom.area, 1e-3) >= 0.35:
                on_parcel = True

        result.core_geoms.append(geom)
        if cleabs:
            result.emitted_cleabs.add(cleabs)

        for poly in _collect_polys(geom, min_area=4.0):
            simp = poly.simplify(0.05, preserve_topology=True)
            if isinstance(simp, Polygon) and simp.is_valid and simp.area >= 3.5:
                poly = orient(simp, 1.0)
            parsed.append((props, poly, on_parcel, cleabs))
            all_polys.append(poly)

    tree = STRtree(all_polys) if (all_polys and roof_overhang_m >= 0.05) else None
    use_mns = lod_mode == "lod2" and mns_grid is not None and mns_valid is not None
    me0, mn0, me1, mn1 = mns_bbox
    if use_mns and mns_grid is not None:
        mh, mw = mns_grid.shape
        mns_step = (me1 - me0) / float(mw)
    else:
        mh = mw = 0
        mns_step = 0.5

    n_roof = MeshCollector()
    n_fascia = MeshCollector()
    n_walls = {"enduit": MeshCollector(), "pierre": MeshCollector(), "bois": MeshCollector()}
    n_walls_plain = {"enduit": MeshCollector(), "pierre": MeshCollector(), "bois": MeshCollector()}
    p_roof = MeshCollector()
    p_fascia = MeshCollector()
    p_walls = MeshCollector()

    is_procedural = buildings_style == "procedural"
    counted_cleabs: set[str] = set()
    overhang_clamped = float(np.clip(roof_overhang_m, 0.0, 0.9))

    for idx, (props, poly, on_parcel, cleabs) in enumerate(parsed):
        if on_parcel and parcel_buildings_mode == "exclude":
            continue

        mat_key = classify_wall_material(props)
        ext_xy = np.asarray(poly.exterior.coords, dtype=np.float64)[:, :2]
        z_g_ext = mnt_sampler.sample(ext_xy[:, 0], ext_xy[:, 1])
        z_g_min = float(z_g_ext.min())
        z_g_max = float(z_g_ext.max())
        z_g_med = float(np.median(z_g_ext))
        z_floor_min = z_g_min - 2.5

        z_fallback, h_bd, z_t_min, z_t_max = _building_fallback_z(props, z_g_med, z_g_max)
        est_height = max(2.0, z_fallback - z_g_med)
        use_proc_uv = is_procedural and (not on_parcel) and est_height >= 3.8

        target_roof = p_roof if on_parcel else n_roof
        target_fascia = p_fascia if on_parcel else n_fascia
        if on_parcel:
            target_wall = p_walls
        elif use_proc_uv:
            target_wall = n_walls[mat_key]
        else:
            target_wall = n_walls_plain[mat_key]

        emitted = False
        if use_mns and mns_grid is not None and mns_valid is not None:
            minx, miny, maxx, maxy = poly.bounds
            pad_px = max(2, int(math.ceil(overhang_clamped / mns_step)) + 2)
            c0 = max(0, int(math.floor((minx - me0) / mns_step)) - pad_px)
            c1 = min(mw, int(math.ceil((maxx - me0) / mns_step)) + pad_px)
            r0 = max(0, int(math.floor((mn1 - maxy) / mns_step)) - pad_px)
            r1 = min(mh, int(math.ceil((mn1 - miny) / mns_step)) + pad_px)

            if c1 - c0 >= 2 and r1 - r0 >= 2:
                sub_mns = mns_grid[r0:r1, c0:c1]
                sub_val = mns_valid[r0:r1, c0:c1]
                pe = me0 + (np.arange(c0, c1) + 0.5) * mns_step
                pn = mn1 - (np.arange(r0, r1) + 0.5) * mns_step
                pxx, pyy = np.meshgrid(pe, pn)
                sub_mnt = mnt_sampler.sample(pxx, pyy)

                shapely.prepare(poly)
                in_poly = shapely.contains_xy(poly, pxx.ravel(), pyy.ravel()).reshape(pxx.shape)
                eroded = poly.buffer(-0.45)
                if not eroded.is_empty and eroded.area >= 4.0:
                    shapely.prepare(eroded)
                    in_core = shapely.contains_xy(eroded, pxx.ravel(), pyy.ravel()).reshape(pxx.shape)
                else:
                    in_core = in_poly
                if in_core.sum() < 8:
                    in_core = in_poly

                z_upper = z_fallback + 5.5
                if z_t_max is not None and z_t_min is not None and z_t_max > z_t_min + 0.5:
                    z_upper = z_t_max + 4.0
                elif h_bd is not None:
                    z_upper = max(z_upper, z_g_max + h_bd + 7.0)

                good_core = in_core & sub_val & (sub_mns >= sub_mnt + 1.5) & (sub_mns <= z_upper)
                good_all = in_poly & sub_val & (sub_mns >= sub_mnt + 1.5) & (sub_mns <= z_upper)
                fit_mask = good_core if good_core.sum() >= 8 else good_all

                if fit_mask.sum() >= 8:
                    pts_e = pxx[fit_mask]
                    pts_n = pyy[fit_mask]
                    pts_z = sub_mns[fit_mask]
                    med = float(np.median(pts_z))
                    mad = float(np.median(np.abs(pts_z - med)))
                    if mad > 0.05:
                        hi_cut = med + max(4.5, 4.0 * 1.4826 * mad)
                        lo_cut = med - max(5.0, 4.5 * 1.4826 * mad)
                        kp = (pts_z <= hi_cut) & (pts_z >= lo_cut)
                        if kp.sum() >= 6:
                            pts_e, pts_n, pts_z = pts_e[kp], pts_n[kp], pts_z[kp]
                        good_clean = fit_mask & (sub_mns <= hi_cut) & (sub_mns >= lo_cut)
                    else:
                        good_clean = fit_mask

                    fitted = _fit_parametric_roof(poly, pts_e, pts_n, pts_z)
                    if fitted is not None:
                        label, split_fn, fn_z = fitted
                        want_ov = overhang_clamped >= 0.05 and label in ("2_pans", "4_pans", "monopente")
                        roof_poly = _expand_roof_avoiding_neighbors(poly, overhang_clamped, all_polys, tree, idx) if want_ov else poly
                        has_ov = want_ov and (roof_poly.area > poly.area + 0.1)
                        _emit_planar_building(
                            poly, roof_poly, split_fn, fn_z, mnt_sampler,
                            target_roof, target_fascia, target_wall,
                            e0, n0, z0, exag, ortho_bbox, z_floor_min,
                            has_overhang=has_ov, procedural_uv=use_proc_uv, z_uv_ref=z_g_max,
                        )
                        result.roof_stats[label] = result.roof_stats.get(label, 0) + 1
                        emitted = True
                    else:
                        is_pitched_complex = float(np.std(pts_z)) > 0.65
                        want_ov = overhang_clamped >= 0.05 and is_pitched_complex
                        ov_val = min(overhang_clamped, 0.45) if want_ov else 0.0
                        roof_poly = _expand_roof_avoiding_neighbors(poly, ov_val, all_polys, tree, idx) if want_ov else poly
                        has_ov = want_ov and (roof_poly.area > poly.area + 0.1)
                        kind = _emit_complex_mns_building(
                            poly, roof_poly, has_ov, sub_mns, good_clean, pxx, pyy,
                            me0 + c0 * mns_step, mn1 - r0 * mns_step, mns_step,
                            mnt_sampler, target_roof, target_fascia, target_wall,
                            e0, n0, z0, exag, ortho_bbox, z_floor_min,
                            procedural_uv=use_proc_uv, z_uv_ref=z_g_max,
                        )
                        if kind is not None:
                            result.roof_stats[kind] = result.roof_stats.get(kind, 0) + 1
                            emitted = True
                elif good_all.sum() >= 2:
                    z_fallback = max(float(np.median(sub_mns[good_all])), z_g_max + 2.0)

        if not emitted:
            _emit_planar_building(
                poly, poly, lambda p: [p],
                lambda ea, na, _z=z_fallback: np.full(ea.shape, _z, dtype=np.float64),
                mnt_sampler, target_roof, None, target_wall,
                e0, n0, z0, exag, ortho_bbox, z_floor_min,
                has_overhang=False, procedural_uv=use_proc_uv, z_uv_ref=z_g_max,
            )
            result.roof_stats["lod1_bdtopo"] += 1

        cid = cleabs or f"idx_{idx}"
        if cid not in counted_cleabs:
            counted_cleabs.add(cid)
            result.count_total += 1
            if on_parcel:
                result.count_on_parcel += 1

    # Couronne lointaine LOD1 (au-delà du cœur HD)
    if outer_enabled and distant_features_l93:
        d_roof = MeshCollector()
        d_wall = MeshCollector()
        safe_outer = box(*outer_bbox).buffer(-12.0)
        shapely.prepare(safe_outer)
        r_sq = float(distant_radius_m) ** 2
        for feat in distant_features_l93:
            props = feat.get("properties", {})
            cleabs = str(props.get("cleabs") or "")
            if cleabs and cleabs in result.emitted_cleabs:
                continue
            raw_geom = feat.get("geometry")
            if not raw_geom:
                continue
            try:
                geom = shape(raw_geom)
            except Exception:
                continue
            if geom.is_empty or geom.area < 18.0:
                continue
            c = geom.centroid
            if inner_box.contains(c) or not safe_outer.contains(c):
                continue
            if (c.x - e0) ** 2 + (c.y - n0) ** 2 > r_sq:
                continue
            if not geom.is_valid:
                geom = geom.buffer(0)
            added_any = False
            for poly in _collect_polys(geom, min_area=18.0):
                simp = poly.simplify(0.25, preserve_topology=True)
                if isinstance(simp, Polygon) and simp.is_valid and simp.area >= 16.0:
                    poly = orient(simp, 1.0)
                ext_xy = np.asarray(poly.exterior.coords, dtype=np.float64)[:, :2]
                z_g = mnt_sampler.sample(ext_xy[:, 0], ext_xy[:, 1])
                z_g_min, z_g_max, z_g_med = float(z_g.min()), float(z_g.max()), float(np.median(z_g))
                zf, _, _, _ = _building_fallback_z(props, z_g_med, z_g_max)
                # Ancrage profond (6 m) sur la grille externe plus grossière
                _emit_planar_building(
                    poly, poly, lambda p: [p],
                    lambda ea, na, _z=zf: np.full(ea.shape, _z, dtype=np.float64),
                    mnt_sampler, d_roof, None, d_wall,
                    e0, n0, z0, exag, outer_bbox, z_g_min - 6.0,
                    has_overhang=False, procedural_uv=False, z_uv_ref=z_g_max,
                )
                added_any = True
            if added_any:
                result.count_distant += 1
        result.distant_roofs = d_roof.build()
        result.distant_walls = d_wall.build()

    result.neighbors_roofs = n_roof.build()
    result.neighbors_fascia = n_fascia.build()
    for k in ("enduit", "pierre", "bois"):
        result.neighbors_walls[k] = n_walls[k].build()
        result.neighbors_walls_plain[k] = n_walls_plain[k].build()
    result.parcel_roofs = p_roof.build()
    result.parcel_fascia = p_fascia.build()
    result.parcel_walls = p_walls.build()
    return result
