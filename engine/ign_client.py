"""Client HTTP pour les flux ouverts de la Géoplateforme IGN (data.geopf.fr).

v2 : cache disque LRU local, tuilage parallèle 2×2 pour BD ORTHO 4K/6K,
MNH LiDAR HD (canopée), voirie, hydrographie, géocodage inverse et zones libres.
"""

from __future__ import annotations

import io
import json
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Optional, Tuple

import numpy as np
from PIL import Image
from pyproj import Transformer
from scipy import ndimage
from shapely.geometry import Point, box, mapping, shape
from shapely.ops import transform as shp_transform

from .border_sources import (
    fetch_border_elev_grid,
    photon_geocode_search,
    photon_reverse_city,
    probe_border_elevation,
)
from .cache import (
    cache_get,
    cache_put,
    get_thread_tracker,
    make_key,
    set_thread_tracker,
)
from .territories import (
    DEFAULT_TERRITORY,
    Territory,
    find_territory_by_latlon,
    get_territory_by_idu,
)

USER_AGENT = "Parcelle3D/2.0 (IGN Geoplateforme -> Twinmotion GLB)"

WMS_R_URL = "https://data.geopf.fr/wms-r/wms"
WFS_URL = "https://data.geopf.fr/wfs/ows"
GEOCODE_URL = "https://data.geopf.fr/geocodage/search"
REVERSE_URL = "https://data.geopf.fr/geocodage/reverse"

LAYER_RGE_MNT = "ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES"
LAYER_CORREL_MNS = "ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES.MNS"
LAYER_ORTHO_HR = "HR.ORTHOIMAGERY.ORTHOPHOTOS"
LAYER_PARCELLE = "CADASTRALPARCELS.PARCELLAIRE_EXPRESS:parcelle"
LAYER_BATIMENT = "BDTOPO_V3:batiment"
LAYER_ROUTE = "BDTOPO_V3:troncon_de_route"
LAYER_EAU = "BDTOPO_V3:troncon_hydrographique"

_TRANSFORMERS: dict[str, Tuple[Transformer, Transformer]] = {}


def _get_transformers(crs: str = "EPSG:2154") -> Tuple[Transformer, Transformer]:
    key = (crs or "EPSG:2154").upper()
    pair = _TRANSFORMERS.get(key)
    if pair is None:
        pair = (
            Transformer.from_crs("EPSG:4326", key, always_xy=True),
            Transformer.from_crs(key, "EPSG:4326", always_xy=True),
        )
        _TRANSFORMERS[key] = pair
    return pair


def wgs84_to_proj(lon: float, lat: float, crs: str = "EPSG:2154") -> Tuple[float, float]:
    return _get_transformers(crs)[0].transform(lon, lat)


def proj_to_wgs84(e: float, n: float, crs: str = "EPSG:2154") -> Tuple[float, float]:
    return _get_transformers(crs)[1].transform(e, n)


def wgs84_to_l93(lon: float, lat: float) -> Tuple[float, float]:
    return wgs84_to_proj(lon, lat, "EPSG:2154")


def l93_to_wgs84(e: float, n: float) -> Tuple[float, float]:
    return proj_to_wgs84(e, n, "EPSG:2154")


def geom_proj_to_wgs84(geom, crs: str = "EPSG:2154"):
    return shp_transform(_get_transformers(crs)[1].transform, geom)


def geom_l93_to_wgs84(geom):
    return geom_proj_to_wgs84(geom, "EPSG:2154")


def geom_wgs84_to_l93(geom):
    return shp_transform(_get_transformers("EPSG:2154")[0].transform, geom)


def _http_get(url: str, timeout: float = 50.0, retries: int = 3) -> Tuple[bytes, str]:
    last_err: Optional[Exception] = None
    for attempt in range(retries):
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                ct = resp.headers.get("Content-Type", "")
                return resp.read(), ct
        except urllib.error.HTTPError as exc:
            last_err = exc
            if exc.code in (429, 500, 502, 503, 504) and attempt < retries - 1:
                time.sleep(0.8 * (2 ** attempt))
                continue
            raise
        except Exception as exc:
            last_err = exc
            if attempt < retries - 1:
                time.sleep(0.8 * (2 ** attempt))
                continue
            raise
    assert last_err is not None
    raise last_err


def _bbox_key(bbox: Tuple[float, float, float, float]) -> str:
    return ",".join(f"{v:.2f}" for v in bbox)


def geocode_search(query: str, limit: int = 6) -> list[dict[str, Any]]:
    q = query.strip()
    if not q:
        return []
    ign_res: list[dict[str, Any]] = []
    try:
        url = f"{GEOCODE_URL}?" + urllib.parse.urlencode({"q": q, "limit": str(limit), "autocomplete": "1"})
        raw, _ = _http_get(url, timeout=12.0)
        data = json.loads(raw)
        for feat in data.get("features", []):
            props = feat.get("properties", {})
            coords = feat.get("geometry", {}).get("coordinates", [0, 0])
            ign_res.append({
                "label": props.get("label") or props.get("name") or q,
                "context": props.get("context", ""),
                "city": props.get("city", ""),
                "postcode": props.get("postcode", ""),
                "citycode": props.get("citycode", ""),
                "type": props.get("type", ""),
                "is_foreign": False,
                "lon": float(coords[0]),
                "lat": float(coords[1]),
            })
    except Exception:
        pass
    ph_res = photon_geocode_search(q, limit=4) if len(q) >= 3 else []
    q_low = q.lower()
    ign_exact = any(r.get("type") in ("municipality", "locality") and str(r.get("label", "")).lower() == q_low for r in ign_res)
    ph_exact = [r for r in ph_res if str(r.get("label", "")).lower() == q_low]
    ph_rest = [r for r in ph_res if str(r.get("label", "")).lower() != q_low]
    combined = (ign_res[:4] + ph_exact + ph_rest) if ign_exact else (ph_exact + ign_res[:4] + ph_rest)
    return combined[: max(limit, 7)]


def reverse_geocode_city(lon: float, lat: float) -> str:
    try:
        url = f"{REVERSE_URL}?" + urllib.parse.urlencode({"lon": f"{lon:.5f}", "lat": f"{lat:.5f}", "limit": "1"})
        raw, _ = _http_get(url, timeout=8.0, retries=1)
        feats = json.loads(raw).get("features", [])
        if feats:
            p = feats[0].get("properties", {})
            return str(p.get("city") or p.get("municipality") or p.get("label") or "Secteur libre")
    except Exception:
        pass
    return photon_reverse_city(lon, lat) or "Secteur libre"


def build_free_zone_feature(geom_l93, label_prefix: str = "Zone libre", territory: Territory = DEFAULT_TERRITORY) -> dict[str, Any]:
    if not geom_l93.is_valid:
        geom_l93 = geom_l93.buffer(0)
    geom_wgs = geom_proj_to_wgs84(geom_l93, territory.crs)
    c_l93 = geom_l93.centroid
    c_lon, c_lat = proj_to_wgs84(c_l93.x, c_l93.y, territory.crs)
    minx, miny, maxx, maxy = geom_l93.bounds
    w = max(1.0, maxx - minx)
    h = max(1.0, maxy - miny)
    city = reverse_geocode_city(c_lon, c_lat)
    info = probe_point_info(c_l93.x, c_l93.y, territory)
    return {
        "idu": f"ZONE-{territory.code}-{int(round(c_l93.x))}-{int(round(c_l93.y))}",
        "section": "LIBRE",
        "numero": f"{int(round(w))}x{int(round(h))}",
        "label": f"{label_prefix} {int(round(w))}×{int(round(h))} m",
        "nom_com": city,
        "code_insee": "",
        "code_dep": territory.code,
        "territory_id": territory.id,
        "territory_name": territory.name,
        "crs": territory.crs,
        "crs_short": territory.crs_short,
        "vertical_crs": territory.vertical_crs,
        "is_free_zone": True,
        "contenance": round(float(geom_l93.area), 1),
        "area_geom_m2": round(float(geom_l93.area), 1),
        "span_m": round(max(w, h), 1),
        "centroid_l93": [round(c_l93.x, 3), round(c_l93.y, 3)],
        "centroid_wgs84": [round(c_lon, 6), round(c_lat, 6)],
        "geometry_l93": mapping(geom_l93),
        "geometry_wgs84": mapping(geom_wgs),
        **info,
    }


def make_square_free_zone(lon: float, lat: float, size_m: float = 40.0) -> dict[str, Any]:
    territory = find_territory_by_latlon(lat, lon) or DEFAULT_TERRITORY
    e, n = wgs84_to_proj(lon, lat, territory.crs)
    hs = max(10.0, min(600.0, float(size_m))) * 0.5
    return build_free_zone_feature(box(e - hs, n - hs, e + hs, n + hs), "Zone", territory)


def make_rect_free_zone(lat1: float, lon1: float, lat2: float, lon2: float) -> dict[str, Any]:
    territory = find_territory_by_latlon(0.5 * (lat1 + lat2), 0.5 * (lon1 + lon2)) or DEFAULT_TERRITORY
    e1, n1 = wgs84_to_proj(lon1, lat1, territory.crs)
    e2, n2 = wgs84_to_proj(lon2, lat2, territory.crs)
    emin, emax = min(e1, e2), max(e1, e2)
    nmin, nmax = min(n1, n2), max(n1, n2)
    if (emax - emin) < 8.0:
        mid = 0.5 * (emin + emax)
        emin, emax = mid - 10.0, mid + 10.0
    if (nmax - nmin) < 8.0:
        mid = 0.5 * (nmin + nmax)
        nmin, nmax = mid - 10.0, mid + 10.0
    return build_free_zone_feature(box(emin, nmin, emax, nmax), "Rect.", territory)


def fetch_parcel_by_idu(idu: str) -> Optional[dict[str, Any]]:
    clean = "".join(ch for ch in idu.strip().upper() if ch.isalnum())
    if len(clean) < 10:
        return None
    territory = get_territory_by_idu(clean)
    if not territory.has_cadastre:
        return None
    url = f"{WFS_URL}?" + urllib.parse.urlencode({
        "SERVICE": "WFS",
        "VERSION": "2.0.0",
        "REQUEST": "GetFeature",
        "TYPENAMES": LAYER_PARCELLE,
        "OUTPUTFORMAT": "application/json",
        "SRSNAME": territory.crs,
        "CQL_FILTER": f"idu='{clean}'",
        "COUNT": "2",
    })
    raw, _ = _http_get(url, timeout=15.0)
    feats = json.loads(raw).get("features", [])
    return _format_parcel_feature(feats[0], territory) if feats else None


def fetch_parcels_by_point(lon: float, lat: float) -> Optional[dict[str, Any]]:
    territory = find_territory_by_latlon(lat, lon) or DEFAULT_TERRITORY
    if not territory.has_cadastre:
        return None
    e, n = wgs84_to_proj(lon, lat, territory.crs)
    pad = 8.0
    url = f"{WFS_URL}?" + urllib.parse.urlencode({
        "SERVICE": "WFS",
        "VERSION": "2.0.0",
        "REQUEST": "GetFeature",
        "TYPENAMES": LAYER_PARCELLE,
        "OUTPUTFORMAT": "application/json",
        "SRSNAME": territory.crs,
        "BBOX": f"{e - pad},{n - pad},{e + pad},{n + pad},{territory.crs}",
        "COUNT": "20",
    })
    raw, _ = _http_get(url, timeout=15.0)
    gj = json.loads(raw)
    pt = Point(e, n)
    best = None
    best_dist = float("inf")
    for feat in gj.get("features", []):
        geom = shape(feat["geometry"])
        if not geom.is_valid:
            geom = geom.buffer(0)
        if geom.contains(pt):
            return _format_parcel_feature(feat, territory)
        d = geom.distance(pt)
        if d < best_dist and d < 3.0:
            best_dist = d
            best = feat
    return _format_parcel_feature(best, territory) if best is not None else None


def fetch_parcels_in_bbox(min_lon: float, min_lat: float, max_lon: float, max_lat: float, limit: int = 250) -> dict[str, Any]:
    url = f"{WFS_URL}?" + urllib.parse.urlencode({
        "SERVICE": "WFS",
        "VERSION": "2.0.0",
        "REQUEST": "GetFeature",
        "TYPENAMES": LAYER_PARCELLE,
        "OUTPUTFORMAT": "application/json",
        "SRSNAME": "EPSG:4326",
        "BBOX": f"{min_lat},{min_lon},{max_lat},{max_lon},urn:ogc:def:crs:EPSG::4326",
        "COUNT": str(limit),
    })
    raw, _ = _http_get(url, timeout=15.0)
    return json.loads(raw)


def _format_parcel_feature(feat_l93: dict[str, Any], territory: Territory = DEFAULT_TERRITORY) -> dict[str, Any]:
    props = feat_l93.get("properties", {})
    geom_l93 = shape(feat_l93["geometry"])
    if not geom_l93.is_valid:
        geom_l93 = geom_l93.buffer(0)
    geom_wgs = geom_proj_to_wgs84(geom_l93, territory.crs)
    c_l93 = geom_l93.centroid
    c_lon, c_lat = proj_to_wgs84(c_l93.x, c_l93.y, territory.crs)
    minx, miny, maxx, maxy = geom_l93.bounds
    contenance = props.get("contenance")
    area_m2 = round(float(contenance), 1) if contenance else round(float(geom_l93.area), 1)
    section = str(props.get("section", "")).strip()
    numero = str(props.get("numero", "")).strip()
    return {
        "idu": str(props.get("idu", "")),
        "section": section,
        "numero": numero,
        "label": f"{section} {numero}".strip() or str(props.get("idu", "")),
        "nom_com": str(props.get("nom_com", "")),
        "code_insee": str(props.get("code_insee", "")),
        "code_dep": str(props.get("code_dep", "")),
        "territory_id": territory.id,
        "territory_name": territory.name,
        "crs": territory.crs,
        "crs_short": territory.crs_short,
        "vertical_crs": territory.vertical_crs,
        "is_free_zone": False,
        "contenance": area_m2,
        "area_geom_m2": round(float(geom_l93.area), 1),
        "span_m": round(max(maxx - minx, maxy - miny), 1),
        "centroid_l93": [round(c_l93.x, 3), round(c_l93.y, 3)],
        "centroid_wgs84": [round(c_lon, 6), round(c_lat, 6)],
        "geometry_l93": mapping(geom_l93),
        "geometry_wgs84": mapping(geom_wgs),
    }


def _valid_elev_mask(arr: np.ndarray, is_island: bool = False) -> np.ndarray:
    min_z = -3.0 if is_island else -15.0
    mask = np.isfinite(arr) & (arr >= min_z) & (arr < 6000.0)
    if is_island and arr.ndim == 2 and mask.any() and not mask.all():
        deep = np.isfinite(arr) & (arr < -100.0)
        if deep.any():
            near_deep = ndimage.binary_dilation(deep, structure=np.array([[0, 1, 0], [1, 1, 1], [0, 1, 0]], dtype=bool))
            mask = mask & ~((arr < 0.0) & near_deep)
    return mask


def probe_point_info(e: float, n: float, territory: Territory = DEFAULT_TERRITORY) -> dict[str, Any]:
    has_lidar = False
    elev = None
    try:
        arr = fetch_wms_elevation_grid(territory.lidar_layer("MNT"), (e - 2.0, n - 2.0, e + 2.0, n + 2.0), 4, 4, timeout=10.0, use_cache=False, crs=territory.crs)
        valid = arr[_valid_elev_mask(arr, territory.is_island)]
        if valid.size >= 4:
            has_lidar = True
            elev = float(np.median(valid))
    except Exception:
        pass

    if elev is None:
        try:
            arr = fetch_wms_elevation_grid(LAYER_RGE_MNT, (e - 3.0, n - 3.0, e + 3.0, n + 3.0), 4, 4, timeout=10.0, use_cache=False, crs=territory.crs)
            valid = arr[_valid_elev_mask(arr, territory.is_island)]
            if valid.size > 0:
                elev = float(np.median(valid))
        except Exception:
            pass

    if elev is None and territory.has_borders and not territory.is_island:
        try:
            lon, lat = proj_to_wgs84(e, n, territory.crs)
            b = probe_border_elevation(lon, lat)
            if b:
                return {"lidar_hd": False, "source": b["source"], "elevation_m": b["elevation_m"]}
        except Exception:
            pass

    return {
        "lidar_hd": has_lidar,
        "source": "LiDAR HD (50 cm)" if has_lidar else "RGE ALTI (1 m)",
        "elevation_m": round(elev, 1) if elev is not None else None,
    }


def fetch_wms_elevation_grid(
    layer: str,
    bbox_l93: Tuple[float, float, float, float],
    width: int,
    height: int,
    timeout: float = 55.0,
    use_cache: bool = True,
    crs: str = "EPSG:2154",
) -> np.ndarray:
    """Télécharge une grille float32 (H, W) en BIL depuis WMS-R (row 0 = Nord, col 0 = Ouest)."""
    expected = width * height * 4
    ckey = make_key("wms_bil", layer, crs, _bbox_key(bbox_l93), width, height) if use_cache else ""
    if use_cache:
        cached = cache_get(ckey, max_age_days=30.0)
        if cached is not None and len(cached) == expected:
            return np.frombuffer(cached, dtype="<f4").reshape((height, width)).copy()

    e0, n0, e1, n1 = bbox_l93
    url = f"{WMS_R_URL}?" + urllib.parse.urlencode({
        "SERVICE": "WMS",
        "VERSION": "1.3.0",
        "REQUEST": "GetMap",
        "LAYERS": layer,
        "STYLES": "",
        "CRS": crs,
        "BBOX": f"{e0:.6f},{n0:.6f},{e1:.6f},{n1:.6f}",
        "WIDTH": str(width),
        "HEIGHT": str(height),
        "FORMAT": "image/x-bil;bits=32",
    })
    raw, ct = _http_get(url, timeout=timeout)
    if len(raw) != expected:
        snippet = raw[:300].decode("utf-8", errors="replace")
        raise RuntimeError(f"WMS-R {layer} a renvoyé {len(raw)} octets (attendu {expected}, ct={ct}): {snippet}")
    if use_cache:
        cache_put(ckey, raw)
    return np.frombuffer(raw, dtype="<f4").reshape((height, width)).copy()


def _fill_nodata_coastal(arr: np.ndarray, valid_mask: np.ndarray, is_island: bool = False) -> np.ndarray:
    if valid_mask.all():
        return arr.copy()
    if not valid_mask.any():
        return np.zeros_like(arr, dtype=np.float32)
    invalid = ~valid_mask
    dist, indices = ndimage.distance_transform_edt(invalid, return_distances=True, return_indices=True)
    nearest = arr[tuple(indices)]

    # Composantes invalides 4-connexes touchant les bords de la grille (océan vs trous intérieurs)
    labels, _ = ndimage.label(invalid)
    border_labels = np.unique(np.concatenate([labels[0, :], labels[-1, :], labels[:, 0], labels[:, -1]]))
    border_labels = border_labels[border_labels > 0]
    border_inv = np.isin(labels, border_labels) if border_labels.size > 0 else np.zeros_like(invalid)

    out = arr.copy()
    ocean = border_inv & (True if is_island else (nearest < 20.0))
    other_inv = invalid & ~ocean
    out[other_inv] = nearest[other_inv]
    if ocean.any():
        t = np.clip(1.0 - dist[ocean] / 2.2, 0.0, 1.0)
        out[ocean] = np.maximum(0.0, nearest[ocean]) * t
    return out.astype(np.float32)


def fetch_mnt_with_fallback(
    bbox_l93: Tuple[float, float, float, float],
    width: int,
    height: int,
    prefer_lidar: bool = True,
    territory: Territory = DEFAULT_TERRITORY,
    allow_border: bool = True,
) -> Tuple[np.ndarray, str, float, np.ndarray, float, Optional[str]]:
    lidar_arr = None
    lidar_valid = None
    lidar_ratio = 0.0

    if prefer_lidar:
        try:
            lidar_arr = fetch_wms_elevation_grid(territory.lidar_layer("MNT"), bbox_l93, width, height, crs=territory.crs)
            lidar_valid = _valid_elev_mask(lidar_arr, territory.is_island)
            lidar_ratio = float(lidar_valid.mean())
            if lidar_ratio >= 0.995:
                return _fill_nodata_coastal(lidar_arr, lidar_valid, territory.is_island), "IGN LiDAR HD MNT (50 cm)", lidar_ratio, lidar_valid, lidar_ratio, None
        except Exception:
            lidar_arr = None
            lidar_ratio = 0.0

    rge_arr = None
    rge_valid = np.zeros((height, width), dtype=bool)
    try:
        rge_arr = fetch_wms_elevation_grid(LAYER_RGE_MNT, bbox_l93, width, height, crs=territory.crs)
        rge_valid = _valid_elev_mask(rge_arr, territory.is_island)
    except Exception:
        if not (territory.has_borders and allow_border):
            raise

    ign_valid = (lidar_valid | rge_valid) if lidar_valid is not None else rge_valid
    ign_ratio = float(ign_valid.mean())

    if rge_arr is not None and rge_valid.any():
        rge_filled = _fill_nodata_coastal(rge_arr, rge_valid, territory.is_island)
        if lidar_arr is not None and lidar_valid is not None and lidar_ratio >= 0.05:
            merged = rge_filled.copy()
            overlap = lidar_valid & rge_valid
            if overlap.any():
                bias = float(np.median(lidar_arr[overlap] - rge_arr[overlap]))
                if abs(bias) < 5.0:
                    land = rge_valid | (merged > 0.5)
                    merged[land] += bias
            dist_in = ndimage.distance_transform_edt(lidar_valid)
            w_m = np.clip(dist_in / 4.0, 0.0, 1.0).astype(np.float32)
            safe_lidar = np.where(lidar_valid, lidar_arr, merged)
            ign_base = (safe_lidar * w_m + merged * (1.0 - w_m)).astype(np.float32)
            base_src = f"IGN LiDAR HD ({int(lidar_ratio * 100)}%) + RGE ALTI 1 m"
        else:
            ign_base = rge_filled.astype(np.float32)
            base_src = "IGN RGE ALTI (1 m)"
    else:
        ign_base = np.zeros((height, width), dtype=np.float32)
        base_src = "IGN (hors couverture)"

    eff_lidar = lidar_ratio if lidar_ratio >= 0.05 else 0.0
    if allow_border and territory.has_borders and not territory.is_island and ign_ratio < 0.995:
        border = fetch_border_elev_grid(bbox_l93, width, height, territory.crs)
        if border is not None:
            b_grid, b_valid, b_src = border
            if ign_ratio < 0.005:
                return _fill_nodata_coastal(b_grid, b_valid, False), b_src, 0.0, ign_valid, 0.0, b_src
            ov = ign_valid & b_valid & (ign_base > 2.0)
            b_adj = b_grid.copy()
            if int(ov.sum()) >= 20:
                bias = float(np.median(ign_base[ov] - b_grid[ov]))
                if abs(bias) < 15.0:
                    b_adj = np.where(b_valid & (b_adj > 1.0), b_adj + bias, b_adj)
            d_in = ndimage.distance_transform_edt(ign_valid)
            wt = np.clip(d_in / 10.0, 0.0, 1.0).astype(np.float32)
            both = ign_valid & b_valid
            merged = np.where(both, ign_base * wt + b_adj * (1.0 - wt), np.where(ign_valid, ign_base, b_adj)).astype(np.float32)
            comb_valid = ign_valid | b_valid
            return _fill_nodata_coastal(merged, comb_valid, False), f"{base_src} + {b_src}", eff_lidar, ign_valid, ign_ratio, b_src

    return ign_base, base_src, eff_lidar, ign_valid, ign_ratio, None


def fetch_mns_with_fallback(
    bbox_l93: Tuple[float, float, float, float],
    width: int,
    height: int,
    territory: Territory = DEFAULT_TERRITORY,
) -> Tuple[Optional[np.ndarray], Optional[np.ndarray], str]:
    for layer, label in [
        (territory.lidar_layer("MNS"), "IGN LiDAR HD MNS (50 cm)"),
        (LAYER_CORREL_MNS, "IGN MNS Corrélation"),
    ]:
        try:
            arr = fetch_wms_elevation_grid(layer, bbox_l93, width, height, crs=territory.crs)
            valid = _valid_elev_mask(arr, territory.is_island)
            if float(valid.mean()) >= 0.25:
                return arr, valid, label
        except Exception:
            continue
    return None, None, "Aucun MNS disponible (repli BD TOPO)"


def fetch_mnh_lidar(
    bbox_l93: Tuple[float, float, float, float],
    width: int,
    height: int,
    territory: Territory = DEFAULT_TERRITORY,
) -> Tuple[Optional[np.ndarray], Optional[np.ndarray]]:
    try:
        arr = fetch_wms_elevation_grid(territory.lidar_layer("MNH"), bbox_l93, width, height, crs=territory.crs)
        valid = np.isfinite(arr) & (arr >= -2.0) & (arr <= 120.0)
        if float(valid.mean()) >= 0.20:
            return np.clip(arr, 0.0, 120.0).astype(np.float32), valid
    except Exception:
        pass
    return None, None


def _fetch_ortho_single(bbox_l93: Tuple[float, float, float, float], width: int, height: int, crs: str = "EPSG:2154") -> Image.Image:
    ckey = make_key("wms_ortho", LAYER_ORTHO_HR, crs, _bbox_key(bbox_l93), width, height)
    cached = cache_get(ckey, max_age_days=30.0)
    if cached is not None:
        return Image.open(io.BytesIO(cached)).convert("RGB")

    e0, n0, e1, n1 = bbox_l93
    url = f"{WMS_R_URL}?" + urllib.parse.urlencode({
        "SERVICE": "WMS",
        "VERSION": "1.3.0",
        "REQUEST": "GetMap",
        "LAYERS": LAYER_ORTHO_HR,
        "STYLES": "",
        "CRS": crs,
        "BBOX": f"{e0:.6f},{n0:.6f},{e1:.6f},{n1:.6f}",
        "WIDTH": str(width),
        "HEIGHT": str(height),
        "FORMAT": "image/jpeg",
    })
    raw, ct = _http_get(url, timeout=65.0)
    if "image" not in ct.lower():
        snippet = raw[:300].decode("utf-8", errors="replace")
        raise RuntimeError(f"WMS-R Ortho erreur (ct={ct}): {snippet}")
    cache_put(ckey, raw)
    return Image.open(io.BytesIO(raw)).convert("RGB")


def fetch_ortho_image(bbox_l93: Tuple[float, float, float, float], size_px: int, crs: str = "EPSG:2154") -> Image.Image:
    """Télécharge l'orthophoto BD ORTHO HR (jusqu'à 6K via tuilage parallèle 2×2)."""
    clamped = max(256, min(6144, int(size_px)))
    if clamped <= 3072:
        return _fetch_ortho_single(bbox_l93, clamped, clamped, crs=crs)

    # Tuilage 2×2 parallèle pour 4K (4×2048) et 6K (4×3072) -> rapide et robuste
    half = clamped // 2
    e0, n0, e1, n1 = bbox_l93
    em = 0.5 * (e0 + e1)
    nm = 0.5 * (n0 + n1)
    tiles = [
        ((e0, nm, em, n1), (0, 0)),       # Nord-Ouest
        ((em, nm, e1, n1), (half, 0)),    # Nord-Est
        ((e0, n0, em, nm), (0, half)),    # Sud-Ouest
        ((em, n0, e1, nm), (half, half)), # Sud-Est
    ]
    tracker = get_thread_tracker()

    def _worker(tb: Tuple[float, float, float, float]) -> Image.Image:
        set_thread_tracker(tracker)
        return _fetch_ortho_single(tb, half, half, crs=crs)

    canvas = Image.new("RGB", (half * 2, half * 2))
    with ThreadPoolExecutor(max_workers=4) as pool:
        futs = [(pool.submit(_worker, tb), pos) for tb, pos in tiles]
        for fut, pos in futs:
            canvas.paste(fut.result(), pos)
    if canvas.size != (clamped, clamped):
        canvas = canvas.resize((clamped, clamped), Image.Resampling.LANCZOS)
    return canvas


def image_to_jpeg_bytes(img: Image.Image, quality: int = 88) -> bytes:
    buf = io.BytesIO()
    img.convert("RGB").save(buf, format="JPEG", quality=quality, optimize=True, progressive=False)
    return buf.getvalue()


def _fetch_wfs_paged(
    typename: str,
    bbox_l93: Tuple[float, float, float, float],
    max_features: int = 2000,
    page_size: int = 500,
    use_cache: bool = True,
    crs: str = "EPSG:2154",
) -> list[dict[str, Any]]:
    ckey = make_key("wfs_json", typename, crs, _bbox_key(bbox_l93), max_features) if use_cache else ""
    if use_cache:
        cached = cache_get(ckey, max_age_days=14.0)
        if cached is not None:
            return json.loads(cached)

    e0, n0, e1, n1 = bbox_l93
    features: list[dict[str, Any]] = []
    start_index = 0
    while len(features) < max_features:
        count = min(page_size, max_features - len(features))
        url = f"{WFS_URL}?" + urllib.parse.urlencode({
            "SERVICE": "WFS",
            "VERSION": "2.0.0",
            "REQUEST": "GetFeature",
            "TYPENAMES": typename,
            "OUTPUTFORMAT": "application/json",
            "SRSNAME": crs,
            "BBOX": f"{e0:.2f},{n0:.2f},{e1:.2f},{n1:.2f},{crs}",
            "COUNT": str(count),
            "STARTINDEX": str(start_index),
        })
        raw, _ = _http_get(url, timeout=35.0)
        batch = json.loads(raw).get("features", [])
        if not batch:
            break
        features.extend(batch)
        if len(batch) < count:
            break
        start_index += count

    if use_cache:
        cache_put(ckey, json.dumps(features, separators=(",", ":")).encode("utf-8"))
    return features


def fetch_buildings_l93(bbox_l93: Tuple[float, float, float, float], max_features: int = 2500, crs: str = "EPSG:2154") -> list[dict[str, Any]]:
    return _fetch_wfs_paged(LAYER_BATIMENT, bbox_l93, max_features=max_features, crs=crs)


def fetch_roads_l93(bbox_l93: Tuple[float, float, float, float], max_features: int = 1200, crs: str = "EPSG:2154") -> list[dict[str, Any]]:
    try:
        return _fetch_wfs_paged(LAYER_ROUTE, bbox_l93, max_features=max_features, crs=crs)
    except Exception:
        return []


def fetch_water_l93(bbox_l93: Tuple[float, float, float, float], max_features: int = 800, crs: str = "EPSG:2154") -> list[dict[str, Any]]:
    try:
        return _fetch_wfs_paged(LAYER_EAU, bbox_l93, max_features=max_features, crs=crs)
    except Exception:
        return []
