"""Traitements raster, textures procédurales, normal maps, heightmaps 16 bits,
masques Twinmotion et détection d'arbres depuis le MNH LiDAR HD.
"""

from __future__ import annotations

import io
import math
from functools import lru_cache
from typing import Any, Optional, Tuple

import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage
from shapely.geometry import LineString, MultiLineString, MultiPolygon, Polygon, shape

from .glb_writer import MeshData, compute_smooth_normals


def harmonize_outer_ortho(
    inner_img: Image.Image,
    outer_img: Image.Image,
    inner_bbox: Tuple[float, float, float, float],
    outer_bbox: Tuple[float, float, float, float],
    strength: float = 0.85,
) -> Image.Image:
    """Aligne en douceur la colorimétrie de l'orthophoto externe sur le cœur HD.

    Compare les deux images sur leur zone exacte de recouvrement (en espace YCbCr)
    avec des bornes de gain/décalage raisonnables, puis atténue doucement la correction
    du bord du cœur HD vers la périphérie lointaine (100% -> 35%).
    """
    ie0, in0, ie1, in1 = inner_bbox
    oe0, on0, oe1, on1 = outer_bbox
    ow_m, oh_m = oe1 - oe0, on1 - on0
    if ow_m <= 1.0 or oh_m <= 1.0:
        return outer_img

    ow_px, oh_px = outer_img.size
    x0 = max(0, int(round((ie0 - oe0) / ow_m * ow_px)))
    x1 = min(ow_px, int(round((ie1 - oe0) / ow_m * ow_px)))
    y0 = max(0, int(round((on1 - in1) / oh_m * oh_px)))
    y1 = min(oh_px, int(round((on1 - in0) / oh_m * oh_px)))
    if (x1 - x0) < 8 or (y1 - y0) < 8:
        return outer_img

    sample_sz = (256, 256)
    ref = np.asarray(inner_img.resize(sample_sz, Image.Resampling.BILINEAR).convert("YCbCr"), dtype=np.float32)
    src_crop = np.asarray(
        outer_img.crop((x0, y0, x1, y1)).resize(sample_sz, Image.Resampling.BILINEAR).convert("YCbCr"),
        dtype=np.float32,
    )

    # Ignorer les pixels saturés / noirs pour un transfert propre
    mask = (ref[:, :, 0] > 18) & (ref[:, :, 0] < 240) & (src_crop[:, :, 0] > 18) & (src_crop[:, :, 0] < 240)
    if mask.mean() < 0.15:
        mask = np.ones((256, 256), dtype=bool)

    out_ycc = np.asarray(outer_img.convert("YCbCr"), dtype=np.float32)
    adj = out_ycc.copy()
    max_shifts = (36.0, 22.0, 22.0)
    gain_bounds = ((0.72, 1.38), (0.78, 1.28), (0.78, 1.28))

    for c in range(3):
        r_vals = ref[:, :, c][mask]
        s_vals = src_crop[:, :, c][mask]
        r_mean, r_std = float(r_vals.mean()), max(4.0, float(r_vals.std()))
        s_mean, s_std = float(s_vals.mean()), max(4.0, float(s_vals.std()))
        gain = float(np.clip(r_std / s_std, gain_bounds[c][0], gain_bounds[c][1]))
        shift = float(np.clip(r_mean - s_mean, -max_shifts[c], max_shifts[c]))
        adj[:, :, c] = (out_ycc[:, :, c] - s_mean) * gain + (s_mean + shift)

    # Masque d'atténuation doux depuis le rectangle interne vers le bord externe
    yy, xx = np.ogrid[:oh_px, :ow_px]
    dx = np.maximum(0.0, np.maximum(x0 - xx, xx - x1)).astype(np.float32)
    dy = np.maximum(0.0, np.maximum(y0 - yy, yy - y1)).astype(np.float32)
    dist = np.hypot(dx, dy)
    max_d = max(1.0, 0.5 * max(ow_px - (x1 - x0), oh_px - (y1 - y0)))
    t = np.clip(dist / max_d, 0.0, 1.0)
    w = (strength * (1.0 - 0.62 * t))[:, :, None]

    blended = np.clip(out_ycc * (1.0 - w) + adj * w, 0.0, 255.0).astype(np.uint8)
    return Image.fromarray(blended, mode="YCbCr").convert("RGB")


def _surface_normals_from_grid(elev: np.ndarray, step: float, exag: float) -> np.ndarray:
    """Calcule la normale monde (x=Est, y=Haut, z=Sud) par pixel d'une grille row 0=Nord."""
    z = elev.astype(np.float32) * float(exag)
    # np.gradient : axis 0 = +Sud (+z glTF), axis 1 = +Est (+x glTF)
    dz_dz = np.gradient(z, float(step), axis=0)
    dz_dx = np.gradient(z, float(step), axis=1)
    nx = -dz_dx
    ny = np.ones_like(z, dtype=np.float32)
    nz = -dz_dz
    inv = 1.0 / np.sqrt(nx * nx + ny * ny + nz * nz + 1e-12)
    return np.stack([nx * inv, ny * inv, nz * inv], axis=-1)


def build_residual_normal_map_png(
    mnt_hi: np.ndarray,
    mnt_lo_mesh: np.ndarray,
    step_hi: float,
    exag: float,
    max_px: int = 1024,
) -> bytes:
    """Calcule une normal map espace tangent RÉSIDUELLE (détail 50 cm par rapport au maillage).

    Évite de doubler les pentes : si le maillage est déjà plat ou suit exactement mnt_hi,
    la texture vaut (128, 128, 255). Convention glTF 2.0 : +R = +T (+Est), +G = +B (+Sud), +B = +N.
    """
    n_hi = _surface_normals_from_grid(mnt_hi, step_hi, exag)
    h_hi, w_hi = mnt_hi.shape
    h_lo, w_lo = mnt_lo_mesh.shape
    step_lo = step_hi * float(w_hi) / max(1.0, float(w_lo - 1))

    n_lo_small = _surface_normals_from_grid(mnt_lo_mesh, step_lo, exag)
    # Rééchantillonner n_lo vers la résolution de mnt_hi
    zoom_y = h_hi / float(h_lo)
    zoom_x = w_hi / float(w_lo)
    n_lo = np.stack([
        ndimage.zoom(n_lo_small[:, :, c], (zoom_y, zoom_x), order=1)
        for c in range(3)
    ], axis=-1)
    n_lo_len = np.linalg.norm(n_lo, axis=-1, keepdims=True)
    n_lo /= np.maximum(n_lo_len, 1e-8)

    # Repère tangent identique au maillage : T = normalize(proj_N((1,0,0))), B = N × T
    tx = 1.0 - n_lo[:, :, 0] * n_lo[:, :, 0]
    ty = -n_lo[:, :, 0] * n_lo[:, :, 1]
    tz = -n_lo[:, :, 0] * n_lo[:, :, 2]
    T = np.stack([tx, ty, tz], axis=-1)
    T /= np.maximum(np.linalg.norm(T, axis=-1, keepdims=True), 1e-8)
    B = np.cross(n_lo, T)

    rx = np.sum(n_hi * T, axis=-1)
    ry = np.sum(n_hi * B, axis=-1)
    rz = np.clip(np.sum(n_hi * n_lo, axis=-1), 0.1, 1.0)
    rlen = np.sqrt(rx * rx + ry * ry + rz * rz + 1e-12)
    rx /= rlen
    ry /= rlen
    rz /= rlen

    rgb = np.stack([
        np.clip((rx * 0.5 + 0.5) * 255.0, 0, 255),
        np.clip((ry * 0.5 + 0.5) * 255.0, 0, 255),
        np.clip((rz * 0.5 + 0.5) * 255.0, 0, 255),
    ], axis=-1).astype(np.float32)

    # Atténuer les 2% de bordure vers le neutre (128, 128, 255) pour masquer le lissage de couture
    bh, bw = rgb.shape[:2]
    pad = max(4, min(18, int(round(min(bh, bw) * 0.025))))
    yy, xx = np.ogrid[:bh, :bw]
    d_edge = np.minimum(np.minimum(yy, bh - 1 - yy), np.minimum(xx, bw - 1 - xx)).astype(np.float32)
    fade = np.clip(d_edge / float(pad), 0.0, 1.0)[:, :, None]
    neutral = np.array([[[128.0, 128.0, 255.0]]], dtype=np.float32)
    rgb = np.clip(neutral * (1.0 - fade) + rgb * fade, 0, 255).astype(np.uint8)

    img = Image.fromarray(rgb, mode="RGB")
    if max(img.size) > max_px:
        img = img.resize((max_px, max_px), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def build_heightmap_16bit_png(elev: np.ndarray, target_size: int = 1009) -> Tuple[bytes, float, float]:
    """Exporte un MNT float32 en PNG niveaux de gris 16 bits normalisé (Twinmotion Landscape).

    Retourne (png_bytes, z_min_m, z_max_m).
    """
    arr = np.asarray(elev, dtype=np.float32)
    z_min = float(arr.min())
    z_max = float(arr.max())
    span = max(z_max - z_min, 0.01)

    if arr.shape != (target_size, target_size):
        pil_f = Image.fromarray(arr, mode="F")
        pil_f = pil_f.resize((target_size, target_size), Image.Resampling.BICUBIC)
        arr = np.asarray(pil_f, dtype=np.float32)

    norm = np.clip((arr - z_min) / span, 0.0, 1.0)
    u16 = np.round(norm * 65535.0).astype("<u2")
    h_out, w_out = u16.shape
    img = Image.frombuffer("I;16", (w_out, h_out), u16.tobytes(), "raw", "I;16", 0, 1)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue(), round(z_min, 3), round(z_max, 3)


def _en_to_px(e: float, n: float, bbox: Tuple[float, float, float, float], w: int, h: int) -> Tuple[float, float]:
    e0, n0, e1, n1 = bbox
    return (e - e0) / (e1 - e0) * w, (n1 - n) / (n1 - n0) * h


def _draw_geom_polys(draw: ImageDraw.ImageDraw, geom, bbox, w: int, h: int, fill: int = 255) -> None:
    if geom is None or geom.is_empty:
        return
    if isinstance(geom, Polygon):
        pts = [_en_to_px(c[0], c[1], bbox, w, h) for c in geom.exterior.coords]
        if len(pts) >= 3:
            draw.polygon(pts, fill=fill)
        for hole in geom.interiors:
            hpts = [_en_to_px(c[0], c[1], bbox, w, h) for c in hole.coords]
            if len(hpts) >= 3:
                draw.polygon(hpts, fill=0)
    elif isinstance(geom, MultiPolygon):
        for g in geom.geoms:
            _draw_geom_polys(draw, g, bbox, w, h, fill=fill)


def _draw_geom_lines(draw: ImageDraw.ImageDraw, geom, bbox, w: int, h: int, width_px: int, fill: int = 255) -> None:
    if geom is None or geom.is_empty:
        return
    if isinstance(geom, LineString):
        pts = [_en_to_px(c[0], c[1], bbox, w, h) for c in geom.coords]
        if len(pts) >= 2:
            draw.line(pts, fill=fill, width=max(1, width_px), joint="curve")
    elif isinstance(geom, MultiLineString):
        for g in geom.geoms:
            _draw_geom_lines(draw, g, bbox, w, h, width_px, fill=fill)


def rasterize_building_mask(
    building_geoms: list[Any],
    bbox: Tuple[float, float, float, float],
    width: int,
    height: int,
    buffer_m: float = 1.0,
) -> np.ndarray:
    """Renvoie un masque booléen (H, W) True sur les bâtiments (+ marge de sécurité)."""
    img = Image.new("L", (width, height), 0)
    draw = ImageDraw.Draw(img)
    for g in building_geoms:
        if g is None or g.is_empty:
            continue
        gb = g.buffer(buffer_m) if buffer_m > 0 else g
        _draw_geom_polys(draw, gb, bbox, width, height, fill=255)
    return np.asarray(img, dtype=np.uint8) > 127


def _road_width_m(props: dict[str, Any]) -> float:
    w = props.get("largeur_de_chaussee")
    if w is not None:
        try:
            wf = float(w)
            if 0.8 <= wf <= 30.0:
                return wf
        except (TypeError, ValueError):
            pass
    nat = str(props.get("nature") or "").lower()
    if "autoroute" in nat or "2 chauss" in nat:
        return 11.0
    if "1 chauss" in nat or "rond-point" in nat or "bretelle" in nat:
        return 5.8
    if "empierr" in nat:
        return 3.4
    if "chemin" in nat or "cyclable" in nat:
        return 2.4
    if "sentier" in nat or "escalier" in nat:
        return 1.3
    return 4.0


def _png_bytes(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def build_masks_png(
    inner_bbox: Tuple[float, float, float, float],
    parcel_union,
    roads_features: list[dict[str, Any]],
    water_features: list[dict[str, Any]],
    mnh_clean: Optional[np.ndarray],
    size_px: int = 1024,
) -> dict[str, bytes]:
    """Génère les masques PNG (routes, eau, canopée MNH, parcelle) alignés sur le cœur HD."""
    ie0, in0, ie1, in1 = inner_bbox
    px_per_m = size_px / max(1.0, ie1 - ie0)
    out: dict[str, bytes] = {}

    # 1. Parcelle
    im_p = Image.new("L", (size_px, size_px), 0)
    _draw_geom_polys(ImageDraw.Draw(im_p), parcel_union, inner_bbox, size_px, size_px, fill=255)
    out["masque_parcelle.png"] = _png_bytes(im_p)

    # 2. Routes & chemins
    im_r = Image.new("L", (size_px, size_px), 0)
    dr = ImageDraw.Draw(im_r)
    for feat in roads_features:
        g_raw = feat.get("geometry")
        if not g_raw:
            continue
        try:
            g = shape(g_raw)
        except Exception:
            continue
        wm = _road_width_m(feat.get("properties", {}))
        _draw_geom_lines(dr, g, inner_bbox, size_px, size_px, int(round(wm * px_per_m)), fill=255)
    out["masque_routes.png"] = _png_bytes(im_r)

    # 3. Cours d'eau
    im_w = Image.new("L", (size_px, size_px), 0)
    dw = ImageDraw.Draw(im_w)
    for feat in water_features:
        g_raw = feat.get("geometry")
        if not g_raw:
            continue
        try:
            g = shape(g_raw)
        except Exception:
            continue
        pers = str(feat.get("properties", {}).get("persistance") or "").lower()
        wm = 3.2 if "permanent" in pers else 1.8
        _draw_geom_lines(dw, g, inner_bbox, size_px, size_px, int(round(wm * px_per_m)), fill=255)
    out["masque_eau.png"] = _png_bytes(im_w)

    # 4. Canopée MNH (hors bâtiments, 0..255 -> 0..30 m)
    if mnh_clean is not None:
        u8 = np.clip(mnh_clean / 30.0 * 255.0, 0, 255).astype(np.uint8)
        im_c = Image.fromarray(u8, mode="L")
        if im_c.size != (size_px, size_px):
            im_c = im_c.resize((size_px, size_px), Image.Resampling.BILINEAR)
        out["masque_canopee.png"] = _png_bytes(im_c)

    return out


def detect_trees_from_mnh(
    mnh_clean: np.ndarray,
    mnh_bbox: Tuple[float, float, float, float],
    mnt_sampler,
    parcel_union=None,
    min_height_m: float = 3.0,
    min_spacing_m: float = 4.0,
    max_trees: int = 1600,
) -> list[Tuple[float, float, float, float, float]]:
    """Détecte les cimes d'arbres individuels par maxima locaux sur le MNH nettoyé.

    Retourne une liste de tuples (E, N, Z_sol, hauteur_m, rayon_houppier_m).
    """
    h, w = mnh_clean.shape
    e0, n0, e1, n1 = mnh_bbox
    step = (e1 - e0) / max(1.0, float(w))

    smoothed = ndimage.gaussian_filter(mnh_clean.astype(np.float32), sigma=max(0.7, 0.65 / step))
    # Éliminer les fins liserés isolés (bords de toits décalés / câbles) par ouverture morphologique
    canopy_solid = ndimage.binary_opening(mnh_clean >= (min_height_m * 0.75), structure=np.ones((3, 3), dtype=bool))
    win = max(3, int(round(min_spacing_m / step)))
    if win % 2 == 0:
        win += 1
    local_max = ndimage.maximum_filter(smoothed, size=win)
    peaks = (smoothed == local_max) & canopy_solid & (mnh_clean >= min_height_m) & (smoothed >= min_height_m * 0.85)
    # Exclure les 2 pixels tout au bord
    peaks[:2, :] = False
    peaks[-2:, :] = False
    peaks[:, :2] = False
    peaks[:, -2:] = False

    rs, cs = np.nonzero(peaks)
    if rs.size == 0:
        return []

    heights = mnh_clean[rs, cs]
    # Garder les arbres les plus grands si au-delà du plafond
    if heights.size > max_trees:
        top = np.argpartition(heights, -max_trees)[-max_trees:]
        rs, cs, heights = rs[top], cs[top], heights[top]

    es = e0 + (cs + 0.5) * step
    ns = n1 - (rs + 0.5) * step
    zs = mnt_sampler.sample(es, ns)

    import shapely
    if parcel_union is not None and not parcel_union.is_empty:
        shapely.prepare(parcel_union)
        on_p = shapely.contains_xy(parcel_union, es, ns)
    else:
        on_p = np.zeros(es.size, dtype=bool)

    trees: list[Tuple[float, float, float, float, float]] = []
    for i in range(es.size):
        ht = float(np.clip(heights[i], 2.5, 42.0))
        crown = float(np.clip(0.24 * ht, 1.1, 4.8))
        # On conserve aussi les arbres sur parcelle (ils seront filtrables via leur groupe ou Replace Object)
        _ = on_p[i]
        trees.append((float(es[i]), float(ns[i]), float(zs[i]), ht, crown))
    return trees


def build_tree_marker_unit_mesh() -> MeshData:
    """Maillage repère unitaire (hauteur 1 m, rayon 1 m, pivot exactement au pied y=0).

    Instancié une fois par arbre détecté pour le 'Replace Object' dans Twinmotion.
    """
    segs = 8
    verts = [[0.0, 1.0, 0.0]]  # apex
    y_base_crown = 0.22
    for i in range(segs):
        a = 2.0 * math.pi * i / segs
        verts.append([math.cos(a), y_base_crown, math.sin(a)])
    verts.append([0.0, 0.0, 0.0])  # pied (pivot)

    pos = np.array(verts, dtype=np.float32)
    idx = []
    for i in range(segs):
        a = 1 + i
        b = 1 + ((i + 1) % segs)
        idx.extend([0, b, a])          # cône supérieur (+extérieur)
        idx.extend([segs + 1, a, b])   # cône inférieur vers le pied
    indices = np.array(idx, dtype=np.uint32)
    normals = compute_smooth_normals(pos, indices)
    return MeshData(positions=pos, indices=indices, normals=normals)


# Dimensions métriques d'une tuile de façade procédurale (4 travées × 3 m, 4 niveaux × 2,8 m)
FACADE_TILE_W_M = 12.0
FACADE_TILE_H_M = 11.2


@lru_cache(maxsize=1)
def generate_procedural_facade_textures() -> dict[str, bytes]:
    """Génère 3 textures JPEG sobres et répétables (enduit, pierre, bois) pour les façades alpines.

    Tuile 512×512 représentant 12,0 m de large × 11,2 m de haut (4 étages × 2,8 m).
    Style maquette architecturale soignée (pas de reflets bleus criards).
    """
    sz = 512
    rng = np.random.default_rng(2026)

    def _encode(arr: np.ndarray) -> bytes:
        img = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), mode="RGB")
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=86, optimize=True, progressive=False)
        return buf.getvalue()

    def _draw_windows(
        arr: np.ndarray,
        cols: int,
        rows: int,
        win_w_frac: float,
        win_h_frac: float,
        frame_col: Tuple[int, int, int],
        sill_col: Tuple[int, int, int],
        with_balcony: bool = False,
    ) -> np.ndarray:
        img = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), mode="RGB")
        draw = ImageDraw.Draw(img)
        cw = sz / cols
        rh = sz / rows
        for r in range(rows):
            for c in range(cols):
                cx = (c + 0.5) * cw
                cy = (r + 0.52) * rh
                ww = cw * win_w_frac
                wh = rh * win_h_frac
                x0, y0 = int(round(cx - ww / 2)), int(round(cy - wh / 2))
                x1, y1 = int(round(cx + ww / 2)), int(round(cy + wh / 2))

                # Léger encadrement / embrasure
                draw.rectangle([x0 - 3, y0 - 3, x1 + 3, y1 + 2], fill=frame_col)
                # Vitrage mat ardoise avec légère variation de teinte par pièce
                tint = int(rng.integers(-6, 10))
                glass = (44 + tint, 53 + tint, 63 + tint)
                draw.rectangle([x0, y0, x1, y1], fill=glass)
                # Ombre haute sous linteau
                draw.rectangle([x0, y0, x1, y0 + 5], fill=(28, 34, 42))
                # Meneau vertical fin
                mx = (x0 + x1) // 2
                draw.rectangle([mx - 1, y0, mx + 1, y1], fill=frame_col)
                # Appui de fenêtre
                draw.rectangle([x0 - 4, y1 + 1, x1 + 4, y1 + 5], fill=sill_col)

                if with_balcony and r < rows - 1:
                    bx0, bx1 = int(round(cx - cw * 0.44)), int(round(cx + cw * 0.44))
                    by0, by1 = y1 + 2, y1 + 16
                    # Lisse bois discrète
                    draw.rectangle([bx0, by0 + 10, bx1, by1], fill=(78, 56, 38))
                    draw.rectangle([bx0, by0, bx1, by0 + 3], fill=(92, 66, 44))
        return np.asarray(img, dtype=np.float32)

    # 1. Enduit alpin chaud (crépi fin + joints de niveaux très légers)
    noise = rng.normal(0, 4.5, (sz, sz, 1)).astype(np.float32)
    base_enduit = np.tile(np.array([[[221.0, 214.0, 202.0]]], dtype=np.float32), (sz, sz, 1)) + noise
    for r in range(4):
        y = int(r * (sz / 4))
        base_enduit[max(0, y - 1) : y + 1, :, :] -= 9.0
    enduit = _draw_windows(base_enduit, cols=4, rows=4, win_w_frac=0.40, win_h_frac=0.50, frame_col=(182, 174, 162), sill_col=(165, 158, 148))

    # 2. Bois mélèze savoyard (bardage horizontal + balcons discrets)
    base_bois = np.tile(np.array([[[142.0, 108.0, 76.0]]], dtype=np.float32), (sz, sz, 1))
    plank_h = 8
    for y in range(0, sz, plank_h):
        delta = float(rng.uniform(-10.0, 10.0))
        base_bois[y : y + plank_h, :, 0] += delta
        base_bois[y : y + plank_h, :, 1] += delta * 0.82
        base_bois[y : y + plank_h, :, 2] += delta * 0.65
        base_bois[y : y + 1, :, :] -= 22.0
    base_bois += rng.normal(0, 2.5, (sz, sz, 1)).astype(np.float32)
    bois = _draw_windows(base_bois, cols=4, rows=4, win_w_frac=0.42, win_h_frac=0.50, frame_col=(90, 66, 46), sill_col=(80, 58, 40), with_balcony=True)

    # 3. Pierre alpine (assises régulières grises-beiges + petites ouvertures)
    base_pierre = np.tile(np.array([[[158.0, 154.0, 147.0]]], dtype=np.float32), (sz, sz, 1))
    course_h = 16
    for ri, y in enumerate(range(0, sz, course_h)):
        x = (ri % 2) * 18
        while x < sz + 40:
            bw = int(rng.integers(24, 52))
            x0, x1 = max(0, x), min(sz, x + bw)
            if x1 > x0:
                dv = float(rng.uniform(-14.0, 14.0))
                base_pierre[y : min(sz, y + course_h), x0:x1, :] += dv
                base_pierre[y : min(sz, y + course_h), x0 : min(sz, x0 + 2), :] -= 18.0
            x += bw
        base_pierre[y : min(sz, y + 2), :, :] -= 18.0
    base_pierre += rng.normal(0, 3.0, (sz, sz, 1)).astype(np.float32)
    pierre = _draw_windows(base_pierre, cols=4, rows=4, win_w_frac=0.34, win_h_frac=0.44, frame_col=(186, 182, 174), sill_col=(172, 168, 160))

    return {
        "enduit": _encode(enduit),
        "bois": _encode(bois),
        "pierre": _encode(pierre),
    }
