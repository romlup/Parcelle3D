"""Sources transfrontalières (MNT + imagerie aérienne/satellite + géocodage).

- Relief : Mapterhorn Terrain (WebP Terrarium lossless 512 px, open-data, jusqu'à z16)
           avec repli parent (z-1) et AWS Terrain Tiles (PNG Terrarium 256 px).
- Imagerie (open-data par défaut) : Mapterhorn Imagery (z16 swissIMAGE en Suisse, z13 ailleurs),
           IGN SPOT 2025 (1,5 m proche frontière), IGN España PNOA WMTS (25 cm Pyrénées).
- Imagerie (option) : Esri World Imagery (~0,5–1 m partout en Europe).
- Géocodage étranger : Photon (OpenStreetMap).
"""

from __future__ import annotations

import io
import json
import math
import threading
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Optional, Tuple

import numpy as np
from PIL import Image
from pyproj import Transformer
from scipy import ndimage

from .cache import cache_get, cache_put, get_thread_tracker, make_key, set_thread_tracker
from .territories import find_territory_by_latlon

USER_AGENT = "Parcelle3D/2.1 (IGN + Mapterhorn -> Twinmotion GLB)"
MAPTERHORN_DEM = "https://tiles.mapterhorn.com/{z}/{x}/{y}.webp"
MAPTERHORN_IMG = "https://tiles.mapterhorn.com/imagery/{z}/{x}/{y}.webp"
AWS_TERRARIUM = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"
ESRI_IMG = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
PNOA_WMTS = (
    "https://www.ign.es/wmts/pnoa-ma?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0"
    "&LAYER=OI.OrthoimageCoverage&STYLE=default&TILEMATRIXSET=GoogleMapsCompatible"
    "&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/jpeg"
)
IGN_WMS_R = "https://data.geopf.fr/wms-r/wms"
PHOTON_URL = "https://photon.komoot.io"

_MISSING_LOCK = threading.Lock()
_MISSING_TILES: set[str] = set()
_TR_CACHE: dict[str, Transformer] = {}


def _to_wgs84(crs: str) -> Transformer:
    key = (crs or "EPSG:2154").upper()
    tr = _TR_CACHE.get(key)
    if tr is None:
        tr = Transformer.from_crs(key, "EPSG:4326", always_xy=True)
        _TR_CACHE[key] = tr
    return tr


def _lonlat_to_tile_frac(lon: np.ndarray | float, lat: np.ndarray | float, z: int):
    n = float(2 ** z)
    x = (lon + 180.0) / 360.0 * n
    clamped = np.clip(lat, -85.0511, 85.0511)
    rad = np.radians(clamped)
    y = (1.0 - np.log(np.tan(rad) + 1.0 / np.cos(rad)) / math.pi) * 0.5 * n
    return x, y


def _bbox_to_wgs84(bbox: Tuple[float, float, float, float], crs: str) -> Tuple[float, float, float, float]:
    e0, n0, e1, n1 = bbox
    tr = _to_wgs84(crs)
    xs = [e0, e1, e1, e0, 0.5 * (e0 + e1), 0.5 * (e0 + e1), e0, e1]
    ys = [n0, n0, n1, n1, n0, n1, 0.5 * (n0 + n1), 0.5 * (n0 + n1)]
    lons, lats = tr.transform(xs, ys)
    return float(min(lons)), float(min(lats)), float(max(lons)), float(max(lats))


def _pick_zoom(wgs: Tuple[float, float, float, float], target_mpp: float, tile_sz: int, min_z: int, max_z: int, max_tiles: int) -> int:
    min_lon, min_lat, max_lon, max_lat = wgs
    cos_lat = max(0.2, math.cos(math.radians(0.5 * (min_lat + max_lat))))
    ideal = math.ceil(math.log2((40075016.686 * cos_lat) / (max(0.15, target_mpp) * tile_sz)))
    z = max(min_z, min(max_z, ideal))
    while z > min_z:
        x0, y1 = _lonlat_to_tile_frac(min_lon, min_lat, z)
        x1, y0 = _lonlat_to_tile_frac(max_lon, max_lat, z)
        cnt = (math.floor(float(x1)) - math.floor(float(x0)) + 1) * (math.floor(float(y1)) - math.floor(float(y0)) + 1)
        if cnt <= max_tiles:
            break
        z -= 1
    return z


def _fetch_raw_tile(prefix: str, template: str, z: int, x: int, y: int, timeout: float = 16.0) -> Optional[bytes]:
    mk = f"{prefix}:{z}/{x}/{y}"
    with _MISSING_LOCK:
        if mk in _MISSING_TILES:
            return None
    ckey = make_key("tile", prefix, z, x, y)
    cached = cache_get(ckey, max_age_days=30.0)
    if cached is not None:
        return cached
    url = template.format(z=z, x=x, y=y)
    for attempt in range(2):
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                ct = (resp.headers.get("Content-Type") or "").lower()
                if "image" not in ct and "octet-stream" not in ct:
                    with _MISSING_LOCK:
                        _MISSING_TILES.add(mk)
                    return None
                data = resp.read()
                if len(data) < (3800 if prefix == "pnoa_es" else 100):
                    with _MISSING_LOCK:
                        _MISSING_TILES.add(mk)
                    return None
                cache_put(ckey, data)
                return data
        except urllib.error.HTTPError as exc:
            if exc.code in (400, 404, 204):
                with _MISSING_LOCK:
                    _MISSING_TILES.add(mk)
                return None
            if attempt == 0 and exc.code in (429, 500, 502, 503, 504):
                continue
            return None
        except Exception:
            if attempt == 0:
                continue
            return None
    return None


def _build_lut(bbox: Tuple[float, float, float, float], crs: str, z: int, w: int, h: int, g: int = 17) -> Tuple[np.ndarray, np.ndarray]:
    e0, n0, e1, n1 = bbox
    ge = np.linspace(e0, e1, g)
    gn = np.linspace(n1, n0, g)  # row 0 = Nord
    ee, nn = np.meshgrid(ge, gn)
    lons, lats = _to_wgs84(crs).transform(ee, nn)
    xf_g, yf_g = _lonlat_to_tile_frac(np.asarray(lons), np.asarray(lats), z)
    ry = np.linspace(0.0, g - 1.0, h)
    rx = np.linspace(0.0, g - 1.0, w)
    yy, xx = np.meshgrid(ry, rx, indexing="ij")
    xf = ndimage.map_coordinates(xf_g, [yy, xx], order=1, mode="nearest")
    yf = ndimage.map_coordinates(yf_g, [yy, xx], order=1, mode="nearest")
    return xf, yf


def _fetch_mosaic(
    prefix: str,
    template: str,
    tile_sz: int,
    wgs: Tuple[float, float, float, float],
    z: int,
    min_fb_z: int,
) -> Optional[dict[str, Any]]:
    min_lon, min_lat, max_lon, max_lat = wgs
    fx0, fy1 = _lonlat_to_tile_frac(min_lon, min_lat, z)
    fx1, fy0 = _lonlat_to_tile_frac(max_lon, max_lat, z)
    n_max = 2 ** z
    tx0 = max(0, math.floor(float(fx0)))
    tx1 = min(n_max - 1, math.floor(float(fx1)))
    ty0 = max(0, math.floor(float(fy0)))
    ty1 = min(n_max - 1, math.floor(float(fy1)))
    cols = tx1 - tx0 + 1
    rows = ty1 - ty0 + 1
    tracker = get_thread_tracker()

    decoded_lock = threading.Lock()
    decoded: dict[str, Optional[np.ndarray]] = {}

    def get_dec(tz: int, tx: int, ty: int) -> Optional[np.ndarray]:
        k = f"{tz}/{tx}/{ty}"
        with decoded_lock:
            if k in decoded:
                return decoded[k]
        raw = _fetch_raw_tile(prefix, template, tz, tx, ty)
        arr = None
        if raw is not None:
            try:
                im = Image.open(io.BytesIO(raw)).convert("RGB")
                if im.size != (tile_sz, tile_sz):
                    im = im.resize((tile_sz, tile_sz), Image.Resampling.BILINEAR)
                arr = np.asarray(im, dtype=np.uint8)
                if prefix == "pnoa_es":
                    # Rejette les tuiles PNOA Blue Marble / blanches hors Espagne (ex. Andorre, France)
                    dx = float(np.abs(arr[::4, 1:, :].astype(np.float32) - arr[::4, :-1, :].astype(np.float32)).mean())
                    if dx < 1.5:
                        arr = None
            except Exception:
                arr = None
        with decoded_lock:
            decoded[k] = arr
        return arr

    tiles: list[Optional[Tuple[np.ndarray, int, int, int]]] = [None] * (cols * rows)

    # Pré-sondage des 4 coins + centre pour Mapterhorn afin d'éviter des dizaines de 404
    eff_start_z = z
    if prefix in ("mh_img", "mh_dem", "pnoa_es") and z > 13 and cols * rows >= 6:
        pts = [(tx0, ty0), (tx1, ty0), (tx0, ty1), (tx1, ty1), ((tx0 + tx1) // 2, (ty0 + ty1) // 2)]
        floor_z = 13 if prefix == "pnoa_es" else 12
        while eff_start_z > floor_z:
            sh = z - eff_start_z
            uniq = list({(tx >> sh, ty >> sh) for tx, ty in pts})
            def _probe(xy: Tuple[int, int]) -> bool:
                set_thread_tracker(tracker)
                return _fetch_raw_tile(prefix, template, eff_start_z, xy[0], xy[1], timeout=8.0) is not None
            with ThreadPoolExecutor(max_workers=len(uniq)) as pp:
                if any(pp.map(_probe, uniq)):
                    break
            if prefix == "pnoa_es":
                return None
            eff_start_z -= 1

    def _work(item: Tuple[int, int, int]) -> int:
        set_thread_tracker(tracker)
        idx, tx, ty = item
        for tz in range(eff_start_z, min_fb_z - 1, -1):
            sh = z - tz
            arr = get_dec(tz, tx >> sh, ty >> sh)
            if arr is not None:
                tiles[idx] = (arr, tz, tx, ty)
                return tz
        return 0

    items = [((ty - ty0) * cols + (tx - tx0), tx, ty) for ty in range(ty0, ty1 + 1) for tx in range(tx0, tx1 + 1)]
    with ThreadPoolExecutor(max_workers=8) as pool:
        zs = list(pool.map(_work, items))
    max_z = max(zs) if zs else 0
    if max_z == 0:
        return None
    return {"z": z, "tx0": tx0, "ty0": ty0, "cols": cols, "rows": rows, "tiles": tiles, "size": tile_sz, "max_z": max_z}


def _sample_mosaic_channels(
    mosaic: dict[str, Any],
    xf: np.ndarray,
    yf: np.ndarray,
    is_terrarium: bool,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    h, w = xf.shape
    z = mosaic["z"]
    tx0, ty0, cols, rows, sz = mosaic["tx0"], mosaic["ty0"], mosaic["cols"], mosaic["rows"], mosaic["size"]
    mh, mw = rows * sz, cols * sz
    tile_z = np.zeros((rows, cols), dtype=np.uint8)

    # Assemble la mosaïque entière pour un rééchantillonnage bilinéaire 100 % continu sans couture de tuile
    if is_terrarium:
        canvas = np.zeros((mh, mw), dtype=np.float32)
    else:
        canvas = np.zeros((mh, mw, 3), dtype=np.uint8)

    for ly in range(rows):
        for lx in range(cols):
            entry = mosaic["tiles"][ly * cols + lx]
            if entry is None:
                continue
            arr, tz, tx, ty = entry
            tile_z[ly, lx] = tz
            sh = z - tz
            sub = 1 << sh
            if is_terrarium:
                hf = arr[:, :, 0].astype(np.float32) * 256.0 + arr[:, :, 1].astype(np.float32) + arr[:, :, 2].astype(np.float32) / 256.0 - 32768.0
                if sub == 1:
                    patch = hf
                else:
                    step = sz / float(sub)
                    ox = (tx & (sub - 1)) * step
                    oy = (ty & (sub - 1)) * step
                    gy = np.clip(oy + (np.arange(sz, dtype=np.float32) + 0.5) / sub - 0.5, 0.0, sz - 1.0001)
                    gx = np.clip(ox + (np.arange(sz, dtype=np.float32) + 0.5) / sub - 0.5, 0.0, sz - 1.0001)
                    yy, xx = np.meshgrid(gy, gx, indexing="ij")
                    patch = ndimage.map_coordinates(hf, [yy, xx], order=1, mode="nearest").astype(np.float32)
                canvas[ly * sz : (ly + 1) * sz, lx * sz : (lx + 1) * sz] = patch
            else:
                if sub == 1:
                    patch = arr
                else:
                    step = sz / float(sub)
                    ox = (tx & (sub - 1)) * step
                    oy = (ty & (sub - 1)) * step
                    gy = np.clip(oy + (np.arange(sz, dtype=np.float32) + 0.5) / sub - 0.5, 0.0, sz - 1.0001)
                    gx = np.clip(ox + (np.arange(sz, dtype=np.float32) + 0.5) / sub - 0.5, 0.0, sz - 1.0001)
                    yy, xx = np.meshgrid(gy, gx, indexing="ij")
                    patch = np.empty((sz, sz, 3), dtype=np.uint8)
                    for ch in range(3):
                        patch[:, :, ch] = np.clip(ndimage.map_coordinates(arr[:, :, ch].astype(np.float32), [yy, xx], order=1, mode="nearest") + 0.5, 0, 255).astype(np.uint8)
                canvas[ly * sz : (ly + 1) * sz, lx * sz : (lx + 1) * sz] = patch

    lx_i = np.floor(xf).astype(np.int32) - tx0
    ly_i = np.floor(yf).astype(np.int32) - ty0
    inb = (lx_i >= 0) & (lx_i < cols) & (ly_i >= 0) & (ly_i < rows)
    zmap = np.zeros((h, w), dtype=np.uint8)
    zmap[inb] = tile_z[ly_i[inb], lx_i[inb]]
    valid = zmap > 0

    mx = np.clip((xf - tx0) * sz - 0.5, 0.0, mw - 1.0001)
    my = np.clip((yf - ty0) * sz - 0.5, 0.0, mh - 1.0001)

    if is_terrarium:
        vals = ndimage.map_coordinates(canvas, [my, mx], order=1, mode="nearest").astype(np.float32)
        ok = valid & np.isfinite(vals) & (vals < 6000.0)
        out = np.where(vals < -2.5, 0.0, vals).astype(np.float32)
        out[~ok] = 0.0
        return out, ok, zmap

    out = np.zeros((h, w, 3), dtype=np.uint8)
    for ch in range(3):
        out[:, :, ch] = np.clip(ndimage.map_coordinates(canvas[:, :, ch].astype(np.float32), [my, mx], order=1, mode="nearest") + 0.5, 0, 255).astype(np.uint8)
    return out, valid, zmap


def fetch_border_elev_grid(
    bbox: Tuple[float, float, float, float],
    w: int,
    h: int,
    crs: str,
) -> Optional[Tuple[np.ndarray, np.ndarray, str]]:
    wgs = _bbox_to_wgs84(bbox, crs)
    span_m = max(bbox[2] - bbox[0], bbox[3] - bbox[1])
    mpp = span_m / max(1, max(w, h) - 1)
    for prefix, tpl, sz, min_z, max_z, label in (
        ("mh_dem", MAPTERHORN_DEM, 512, 10, 16, "Mapterhorn"),
        ("aws_dem", AWS_TERRARIUM, 256, 9, 14, "AWS Terrain"),
    ):
        z = _pick_zoom(wgs, mpp, sz, min_z, max_z, 36)
        mosaic = _fetch_mosaic(prefix, tpl, sz, wgs, z, min_z)
        if mosaic is None:
            continue
        xf, yf = _build_lut(bbox, crs, z, w, h)
        grid, valid, _ = _sample_mosaic_channels(mosaic, xf, yf, True)
        if valid.any():
            mid_lat = 0.5 * (wgs[1] + wgs[3])
            approx = max(0.5, round(156543.0 * math.cos(math.radians(mid_lat)) / (2 ** mosaic["max_z"]) / (sz / 256.0), 1))
            src = f"{label} (~{approx} m)" if approx <= 2 else f"{label} (~{int(round(approx))} m)"
            return grid, valid, src
    return None


def probe_border_elevation(lon: float, lat: float) -> Optional[dict[str, Any]]:
    for prefix, tpl, sz, z_start, z_min, label in (
        ("mh_dem", MAPTERHORN_DEM, 512, 15, 11, "Mapterhorn HD"),
        ("aws_dem", AWS_TERRARIUM, 256, 13, 10, "AWS Terrain"),
    ):
        for z in range(z_start, z_min - 1, -1):
            fx, fy = _lonlat_to_tile_frac(lon, lat, z)
            tx, ty = math.floor(float(fx)), math.floor(float(fy))
            raw = _fetch_raw_tile(prefix, tpl, z, tx, ty, timeout=10.0)
            if raw is None:
                continue
            try:
                im = Image.open(io.BytesIO(raw)).convert("RGB")
                arr = np.asarray(im, dtype=np.float32)
                px = min(arr.shape[1] - 1, int((float(fx) - tx) * arr.shape[1]))
                py = min(arr.shape[0] - 1, int((float(fy) - ty) * arr.shape[0]))
                elev = float(arr[py, px, 0] * 256.0 + arr[py, px, 1] + arr[py, px, 2] / 256.0 - 32768.0)
                if math.isfinite(elev) and elev < 6000.0:
                    if elev < -2.5:
                        elev = 0.0
                    return {"elevation_m": round(elev, 1), "source": label}
            except Exception:
                continue
    return None


def _detect_missing_ortho_mask(rgb: np.ndarray, ign_valid: Optional[np.ndarray]) -> Tuple[np.ndarray, float]:
    h, w, _ = rgb.shape
    step = max(1, math.ceil(max(w, h) / 512))
    sub = rgb[step // 2 :: step, step // 2 :: step]
    sh, sw, _ = sub.shape
    near_w = (sub[:, :, 0] >= 249) & (sub[:, :, 1] >= 249) & (sub[:, :, 2] >= 249)
    near_soft = (sub[:, :, 0] >= 232) & (sub[:, :, 1] >= 232) & (sub[:, :, 2] >= 232)
    flat_w = ndimage.binary_erosion(near_soft, border_value=1) & near_w

    labels, _ = ndimage.label(near_w)
    border_seeds = np.concatenate([
        labels[0, flat_w[0, :]], labels[-1, flat_w[-1, :]],
        labels[:, 0][flat_w[:, 0]], labels[:, -1][flat_w[:, -1]],
    ])
    border_small = np.zeros((sh, sw), dtype=bool)
    min_sz = max(16, int(round(sh * sw * 0.0005)))
    for lbl in np.unique(border_seeds):
        if lbl <= 0:
            continue
        comp = labels == lbl
        if int(comp.sum()) >= min_sz:
            border_small |= comp

    if ign_valid is not None and ign_valid.size > 0:
        iv = ign_valid.astype(np.float32)
        iv_s = ndimage.zoom(iv, (sh / iv.shape[0], sw / iv.shape[1]), order=0) < 0.5
        border_small |= iv_s

    for _ in range(2):
        border_small |= ndimage.binary_dilation(border_small) & near_soft

    mask = np.repeat(np.repeat(border_small, step, axis=0), step, axis=1)[:h, :w]
    return mask, float(mask.mean())


def _fetch_ign_spot(bbox: Tuple[float, float, float, float], crs: str, target_px: int) -> Optional[np.ndarray]:
    if crs != "EPSG:2154":
        return None
    span_m = max(bbox[2] - bbox[0], bbox[3] - bbox[1])
    sz = max(256, min(2048, target_px, int(math.ceil(span_m / 1.0))))
    for year in ("2025", "2024"):
        ckey = make_key("wms_spot", year, f"{bbox[0]:.1f},{bbox[1]:.1f},{bbox[2]:.1f},{bbox[3]:.1f}", sz)
        raw = cache_get(ckey, max_age_days=30.0)
        if raw is None:
            url = f"{IGN_WMS_R}?" + urllib.parse.urlencode({
                "SERVICE": "WMS", "VERSION": "1.3.0", "REQUEST": "GetMap",
                "LAYERS": f"ORTHOIMAGERY.ORTHO-SAT.SPOT.{year}", "STYLES": "", "CRS": crs,
                "BBOX": f"{bbox[0]:.4f},{bbox[1]:.4f},{bbox[2]:.4f},{bbox[3]:.4f}",
                "WIDTH": str(sz), "HEIGHT": str(sz), "FORMAT": "image/jpeg",
            })
            for attempt in range(2):
                try:
                    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
                    with urllib.request.urlopen(req, timeout=16.0) as r:
                        if "image" in (r.headers.get("Content-Type") or "").lower():
                            raw = r.read()
                            cache_put(ckey, raw)
                            break
                except Exception:
                    if attempt == 0:
                        continue
        if raw is not None:
            try:
                im = Image.open(io.BytesIO(raw)).convert("RGB")
                if im.size != (target_px, target_px):
                    im = im.resize((target_px, target_px), Image.Resampling.BILINEAR)
                return np.asarray(im, dtype=np.uint8)
            except Exception:
                continue
    return None


def fill_ortho_border_image(
    img: Image.Image,
    bbox: Tuple[float, float, float, float],
    crs: str,
    use_esri: bool,
    ign_valid: Optional[np.ndarray] = None,
    force_full: bool = False,
) -> Tuple[Image.Image, list[str], float]:
    rgb = np.asarray(img.convert("RGB"), dtype=np.uint8).copy()
    h, w, _ = rgb.shape
    if force_full:
        mask = np.ones((h, w), dtype=bool)
        ratio = 1.0
    else:
        mask, ratio = _detect_missing_ortho_mask(rgb, ign_valid)
    if ratio < 0.001:
        return img, [], 0.0

    wgs = _bbox_to_wgs84(bbox, crs)
    mpp = max(bbox[2] - bbox[0], bbox[3] - bbox[1]) / max(1, max(w, h))
    out_rgb = np.zeros((h, w, 3), dtype=np.uint8)
    out_has = np.zeros((h, w), dtype=bool)
    out_z = np.zeros((h, w), dtype=np.uint8)
    sources: list[str] = []

    if use_esri:
        z = _pick_zoom(wgs, mpp, 256, 10, 17, 49)
        m = _fetch_mosaic("esri_img", ESRI_IMG, 256, wgs, z, 10)
        if m is not None:
            xf, yf = _build_lut(bbox, crs, z, w, h)
            s_rgb, s_ok, s_z = _sample_mosaic_channels(m, xf, yf, False)
            out_rgb[s_ok] = s_rgb[s_ok]
            out_has |= s_ok
            out_z[s_ok] = s_z[s_ok]
            if s_ok.any():
                sources.append("Esri World Imagery")
    else:
        z_mh = _pick_zoom(wgs, mpp, 512, 11, 16, 36)
        m_mh = _fetch_mosaic("mh_img", MAPTERHORN_IMG, 512, wgs, z_mh, 11)
        if m_mh is not None:
            xf, yf = _build_lut(bbox, crs, z_mh, w, h)
            s_rgb, s_ok, s_z = _sample_mosaic_channels(m_mh, xf, yf, False)
            out_rgb[s_ok] = s_rgb[s_ok]
            out_has |= s_ok
            out_z[s_ok] = s_z[s_ok]
            if s_ok.any():
                sources.append("Mapterhorn Imagery HD" if m_mh["max_z"] >= 15 else "Mapterhorn Imagery")

        if wgs[1] < 43.65 and wgs[3] > 40.5 and wgs[0] < 3.6 and wgs[2] > -3.5 and mpp < 12.0:
            z_es = _pick_zoom(wgs, mpp, 256, 12, 17, 49)
            m_es = _fetch_mosaic("pnoa_es", PNOA_WMTS, 256, wgs, z_es, 12)
            if m_es is not None:
                xf, yf = _build_lut(bbox, crs, z_es, w, h)
                s_rgb, s_ok, s_z = _sample_mosaic_channels(m_es, xf, yf, False)
                not_w = ~((s_rgb[:, :, 0] >= 251) & (s_rgb[:, :, 1] >= 251) & (s_rgb[:, :, 2] >= 251))
                take = s_ok & not_w & ~(out_has & (out_z >= 15)) & (s_z > out_z)
                if int(take.sum()) > w * h * 0.002:
                    out_rgb[take] = s_rgb[take]
                    out_has[take] = True
                    out_z[take] = s_z[take]
                    sources.append("IGN España PNOA")

        if crs == "EPSG:2154" and mpp < 12.0:
            need_spot = float((mask & ~(out_has & (out_z >= 15))).mean())
            if need_spot > 0.01:
                spot = _fetch_ign_spot(bbox, crs, w)
                if spot is not None:
                    not_w = ~((spot[:, :, 0] >= 248) & (spot[:, :, 1] >= 248) & (spot[:, :, 2] >= 248))
                    take = not_w & ~(out_has & (out_z >= 15))
                    if int(take.sum()) > w * h * 0.002:
                        out_rgb[take] = spot[take]
                        out_has[take] = True
                        out_z[take] = 14
                        sources.append("IGN SPOT 2025 (1,5 m)")

    if not sources:
        return img, [], 0.0

    border_f = out_rgb.astype(np.float32)
    alpha = mask.astype(np.float32)
    if 0.001 < ratio < 0.98:
        dist = ndimage.distance_transform_edt(~mask)
        feather = 6.0
        alpha = np.where(mask, 1.0, np.clip((feather + 1.0 - dist) / (feather + 1.0), 0.0, 1.0))
        ring = (~mask) & out_has & (dist >= 4.0) & (dist <= 24.0)
        if int(ring.sum()) >= 120:
            rf = rgb[ring].astype(np.float32)
            sf = border_f[ring]
            yr = 0.299 * rf[:, 0] + 0.587 * rf[:, 1] + 0.114 * rf[:, 2]
            ok = (yr > 12.0) & (yr < 235.0)
            if int(ok.sum()) >= 120:
                rf, sf, yr = rf[ok], sf[ok], yr[ok]
                ys = 0.299 * sf[:, 0] + 0.587 * sf[:, 1] + 0.114 * sf[:, 2]
                g_y = float(np.clip(np.std(yr) / max(1.0, np.std(ys)), 0.8, 1.25))
                o_y = float(np.clip(np.mean(yr) - np.mean(ys) * g_y, -26.0, 26.0))
                cbr = -0.1687 * rf[:, 0] - 0.3313 * rf[:, 1] + 0.5 * rf[:, 2]
                cbs = -0.1687 * sf[:, 0] - 0.3313 * sf[:, 1] + 0.5 * sf[:, 2]
                crr = 0.5 * rf[:, 0] - 0.4187 * rf[:, 1] - 0.0813 * rf[:, 2]
                crs_v = 0.5 * sf[:, 0] - 0.4187 * sf[:, 1] - 0.0813 * sf[:, 2]
                o_cb = float(np.clip(np.mean(cbr - cbs), -14.0, 14.0))
                o_cr = float(np.clip(np.mean(crr - crs_v), -14.0, 14.0))
                yy = (0.299 * border_f[:, :, 0] + 0.587 * border_f[:, :, 1] + 0.114 * border_f[:, :, 2]) * g_y + o_y
                cb = -0.1687 * border_f[:, :, 0] - 0.3313 * border_f[:, :, 1] + 0.5 * border_f[:, :, 2] + o_cb
                cr = 0.5 * border_f[:, :, 0] - 0.4187 * border_f[:, :, 1] - 0.0813 * border_f[:, :, 2] + o_cr
                border_f[:, :, 0] = np.clip(yy + 1.402 * cr, 0, 255)
                border_f[:, :, 1] = np.clip(yy - 0.34414 * cb - 0.71414 * cr, 0, 255)
                border_f[:, :, 2] = np.clip(yy + 1.772 * cb, 0, 255)

    alpha = np.where(out_has, alpha, 0.0)[:, :, None]
    blended = np.clip(rgb.astype(np.float32) * (1.0 - alpha) + border_f * alpha + 0.5, 0, 255).astype(np.uint8)
    return Image.fromarray(blended, mode="RGB"), sources, ratio


def photon_geocode_search(query: str, limit: int = 5) -> list[dict[str, Any]]:
    q = query.strip()
    if len(q) < 2:
        return []
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for bbox_str in ("-6.6,40.5,11.4,52.1", "-55.30,1.45,-50.90,6.55"):
        url = f"{PHOTON_URL}/api/?" + urllib.parse.urlencode({"q": q, "limit": str(limit), "lang": "fr", "bbox": bbox_str})
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=7.0) as r:
                data = json.loads(r.read())
        except Exception:
            continue
        for f in data.get("features", []):
            p = f.get("properties", {}) or {}
            cc = str(p.get("countrycode", "")).upper()
            if cc == "FR":
                continue
            coords = (f.get("geometry") or {}).get("coordinates") or []
            if len(coords) < 2:
                continue
            lon, lat = float(coords[0]), float(coords[1])
            if not find_territory_by_latlon(lat, lon):
                continue
            name = str(p.get("name") or p.get("city") or q)
            ctx = ", ".join(x for x in (p.get("city") if p.get("city") != name else "", p.get("state") or p.get("county") or "", p.get("country") or cc) if x)
            context = ctx or "Frontière"
            dk = f"{name.lower()}|{context.lower()}"
            if dk in seen:
                continue
            seen.add(dk)
            out.append({"label": name, "context": context, "city": p.get("city") or name, "postcode": p.get("postcode") or "", "is_foreign": True, "lon": lon, "lat": lat})
        if out:
            break
    return out


def photon_reverse_city(lon: float, lat: float) -> Optional[str]:
    url = f"{PHOTON_URL}/reverse?" + urllib.parse.urlencode({"lon": f"{lon:.5f}", "lat": f"{lat:.5f}", "limit": "1", "lang": "fr"})
    try:
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=6.0) as r:
            feats = json.loads(r.read()).get("features", [])
        if not feats:
            return None
        p = feats[0].get("properties", {}) or {}
        cc = str(p.get("countrycode", "")).upper()
        name = str(p.get("city") or p.get("town") or p.get("village") or p.get("municipality") or p.get("name") or "")
        if not name:
            return None
        return f"{name} ({cc})" if cc and cc != "FR" else name
    except Exception:
        return None
