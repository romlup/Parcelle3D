"""Orchestration du pipeline Parcelle3D v2 (IGN -> GLB + Landscape 16 bits + Masques + ZIP)."""

from __future__ import annotations

import io
import json
import math
import re
import shutil
import time
import uuid
import zipfile
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional

import numpy as np
from PIL import Image
from shapely.geometry import shape
from shapely.ops import unary_union

from .border_sources import fill_ortho_border_image
from .buildings import build_buildings
from .cache import CacheTracker, set_thread_tracker
from .geometry import (
    GridSampler,
    MultiGridSampler,
    build_diorama_plinth,
    build_grid_mesh,
    build_parcel_contour_mesh,
    build_parcel_surface_mesh,
    build_split_core_terrain,
    plan_dual_grid,
    stitch_dual_elevations,
)
from .glb_writer import GLBBuilder
from .ign_client import (
    fetch_buildings_l93,
    fetch_mnh_lidar,
    fetch_mns_with_fallback,
    fetch_mnt_with_fallback,
    fetch_ortho_image,
    fetch_roads_l93,
    fetch_water_l93,
    image_to_jpeg_bytes,
    proj_to_wgs84,
)
from .territories import DEFAULT_TERRITORY, find_territory_by_latlon, get_territory_by_id
from .textures import (
    build_heightmap_16bit_png,
    build_masks_png,
    build_residual_normal_map_png,
    build_tree_marker_unit_mesh,
    detect_trees_from_mnh,
    generate_procedural_facade_textures,
    harmonize_outer_ortho,
    rasterize_building_mask,
)


@dataclass
class BuildOptions:
    inner_size_m: float = 350.0
    inner_step_m: float = 1.0  # 0.5 / 1.0 / 1.5
    outer_enabled: bool = True
    outer_size_m: float = 2500.0
    ortho_px: int = 2048  # 1024 / 2048 / 3072 / 4096 / 6144
    harmonize_ortho: bool = True
    normal_map: bool = True
    border_imagery_esri: bool = False
    parcel_terrain_mode: str = "separate"  # 'separate' | 'merged' | 'cutout' | 'flatten'
    parcel_pad_z_m: Optional[float] = None  # IGN69 (None = médiane auto en mode flatten)
    buildings_mode: str = "lod2"  # 'lod2' | 'lod1' | 'none'
    buildings_style: str = "textured"  # 'textured' | 'procedural' | 'maquette'
    parcel_buildings: str = "separate"  # 'separate' | 'exclude'
    roof_overhang_m: float = 0.45  # 0.0 -> 0.85 m
    distant_buildings: bool = True
    distant_radius_m: float = 1200.0  # 600 -> 2000 m
    include_trees: bool = False  # Repères MNH pour Replace Object Twinmotion
    export_masks: bool = True  # Masques PNG routes/eau/canopée/parcelle dans le ZIP
    show_parcel_markers: bool = True
    exaggeration: float = 1.0
    relative_altitude: bool = True
    diorama_plinth: bool = False


ProgressCb = Callable[[int, str], None]


def _slugify(text: str) -> str:
    s = text.strip().replace(" ", "_")
    s = re.sub(r"[^A-Za-z0-9_\-]+", "", s)
    return s[:48] or "parcelle"


def _twinmotion_guide_text(meta: dict[str, Any]) -> str:
    orig = meta["origin"]
    b = meta["buildings"]
    t = meta["terrain"]
    ls = meta.get("landscape", {})
    trees = meta.get("trees", {})
    masks = meta.get("masks", [])
    v_crs = orig.get("vertical_crs", "IGN69 / IGN78")
    crs_label = orig.get("crs_label", "RGF93 v1 / Lambert-93 (EPSG:2154)")
    proj_e = orig.get("proj_e", orig["lambert93_e"])
    proj_n = orig.get("proj_n", orig["lambert93_n"])
    z0_val = orig.get("z0_m", orig["z0_ign69_m"])
    territory_line = f"\nTerritoire   : {orig['territory_name']}" if orig.get("territory_name") else ""

    hm_in = ls.get("inner", {})
    hm_out = ls.get("outer")
    hm_block = ""
    if hm_in:
        hm_block = f"""  - Cœur HD : landscape_twinmotion/heightmap_coeur_hd_16bit.png ({hm_in['px']}×{hm_in['px']} px, PNG 16 bits)
      * Largeur X = {hm_in['size_m']:.2f} m | Profondeur Y = {hm_in['size_m']:.2f} m
      * Hauteur Z (dénivelé) = {hm_in['z_span_m']:.3f} m (de {hm_in['z_min_m']:.2f} à {hm_in['z_max_m']:.2f} m {v_crs})
      * Décalage vertical par rapport à Y=0 du GLB : {hm_in['z_min_m'] - z0_val:+.2f} m (bas)
      * Texture assortie : landscape_twinmotion/ortho_coeur_hd.jpg"""
    if hm_out:
        hm_block += f"""
  - Grand contexte : landscape_twinmotion/heightmap_contexte_16bit.png ({hm_out['px']}×{hm_out['px']} px, PNG 16 bits)
      * Largeur X = {hm_out['size_m']:.2f} m | Profondeur Y = {hm_out['size_m']:.2f} m
      * Hauteur Z (dénivelé) = {hm_out['z_span_m']:.3f} m (de {hm_out['z_min_m']:.2f} à {hm_out['z_max_m']:.2f} m {v_crs})"""

    b_sources = t.get("border_sources") or []
    border_credits = ""
    if b_sources:
        border_credits = f"\nDonnées transfrontalières utilisées : {', '.join(b_sources)}."
        if any("Mapterhorn" in s for s in b_sources):
            border_credits += "\n© Mapterhorn — données ouvertes agrégées (https://mapterhorn.com/attribution)."
        if any("PNOA" in s for s in b_sources):
            border_credits += "\n© Instituto Geográfico Nacional de España — PNOA (CC BY 4.0)."
        if any("Esri" in s for s in b_sources):
            border_credits += "\n© Esri, Maxar, Earthstar Geographics — soumis aux CGU Esri (usage commercial non garanti)."

    return f"""====================================================================
PARCELLE 3D v2 (FRANCE + DROM-COM + FRONTIÈRES) — GUIDE TWINMOTION
====================================================================
Projet       : {meta['title']}{territory_line}
Zone(s)      : {', '.join(meta['parcel_idus'])}
Commune      : {meta['commune']}
Surface      : {meta['parcel_area_m2']:.0f} m²
Généré le    : {meta['created_at']}
Fichier 3D   : {meta['filename']}

--------------------------------------------------------------------
1. IMPORT DU FICHIER .GLB (RECOMMANDÉ)
--------------------------------------------------------------------
1. Twinmotion -> panneau « Import » -> « + » -> onglet « Geometry ».
2. Sélectionnez `{meta['filename']}`.
3. Options d'import :
   - Collapse        : « Keep hierarchy » (INDISPENSABLE pour garder les
                       calques indépendants et remplacer les arbres).
   - UVs             : Conserver les UVs par défaut.
   - Up Axis / Units : Auto (1 unité = 1 mètre, +X = Est, -Z = Nord).

--------------------------------------------------------------------
2. CALQUES DANS LE SCENE GRAPH
--------------------------------------------------------------------
- Terrain_Coeur_HD       : {t['inner_size_m']:.0f} × {t['inner_size_m']:.0f} m (pas {t['inner_step_m']:.2f} m) — {t['inner_source']}
                           Mode parcelle : {meta['options']['parcel_terrain_mode']}
                           Normal map 50 cm intégrée : {'Oui' if t.get('normal_map_embedded') else 'Non (maillage déjà fin ou désactivé)'}
- Terrain_Parcelle       : Emprise cadastrale découpée sans fissure (masquable en 1 clic
                           pour poser ton propre terrain avec sous-sol / garage enterré)
- Terrain_Contexte       : {f"{t['outer_size_m']:.0f} × {t['outer_size_m']:.0f} m (pas {t['outer_step_m']:.1f} m) — {t['outer_source']}" if t['outer_enabled'] else "Désactivé"}
- Batiments_Voisins      : {b['count_neighbors']} bâtiment(s) LOD2 (Toits + Rives + Murs Enduit/Pierre/Bois)
                           Débord de toit : {meta['options']['roof_overhang_m']:.2f} m (arêtes mitoyennes préservées)
- Batiments_Parcelle     : {b['count_on_parcel']} bâtiment(s) sur ta parcelle (masquables en 1 clic)
- Batiments_Lointains    : {b.get('count_distant', 0)} bâtiment(s) LOD1 dans la couronne ({meta['options']['distant_radius_m']:.0f} m)
- Arbres_Reperes         : {trees.get('count', 0)} nœud(s) individuels (MNH LiDAR HD)
- Parcelle_Contour       : Ruban 3D délimitant la parcelle
- Parcelle_Surface       : Nappe translucide sur l'emprise cadastrale

--------------------------------------------------------------------
3. TRANSFORMER LES ARBRES REPÈRES EN VRAIS SAPINS (REPLACE OBJECT)
--------------------------------------------------------------------
Chaque arbre sous `Arbres_Reperes` est un nœud distinct, pivot au pied,
déjà mis à l'échelle de sa vraie hauteur LiDAR HD :
1. Dans le Scene Graph, déplie `Arbres_Reperes` et sélectionne ses enfants.
2. Clic droit -> « Replace object ».
3. Glisse 2 à 3 essences (épicéa, mélèze, pin) depuis la bibliothèque
   Twinmotion, puis clique sur « Start replacement ».

--------------------------------------------------------------------
4. OPTION LANDSCAPE SCULPTABLE (HEIGHTMAP 16 BITS)
--------------------------------------------------------------------
Si tu veux sculpter le terrain ou peindre herbe/neige/roche dans Twinmotion :
Import -> « + » -> onglet « Landscape » -> importe :
{hm_block}

--------------------------------------------------------------------
5. MASQUES PNG INCLUS (masques_twinmotion/)
--------------------------------------------------------------------
{', '.join(masks) if masks else 'Aucun masque demandé.'}
Tous alignés exactement sur `ortho_coeur_hd.jpg` ({t['inner_size_m']:.0f} × {t['inner_size_m']:.0f} m).
`masque_canopee.png` encode la hauteur MNH hors bâti (0 = sol, 255 = 30 m).

--------------------------------------------------------------------
6. CALAGE GÉOGRAPHIQUE & SOLEIL TWINMOTION
--------------------------------------------------------------------
Soleil Twinmotion (Ambience -> Location) :
  {orig['lat']:.6f}, {orig['lon']:.6f}

Calage géomètre / CAO ({crs_label} / {v_crs}) :
  - Est  (X = 0)  : {proj_e:.3f} m
  - Nord (Z = 0)  : {proj_n:.3f} m
  - Alt. (Y = 0)  : {z0_val:.2f} m {v_crs} ({'relative' if orig['relative_altitude'] else 'absolue'})
  - Parcelle      : min {orig['parcel_z_min_m']:.1f} m / méd. {orig['parcel_z_med_m']:.1f} m / max {orig['parcel_z_max_m']:.1f} m
  - Exagération   : {meta['options']['exaggeration']:.2f}×

--------------------------------------------------------------------
7. SOURCES & LICENCES (OBLIGATOIRE SI PUBLICATION)
--------------------------------------------------------------------
© IGN — Géoplateforme (LiDAR HD MNT/MNS/MNH, RGE ALTI®, BD ORTHO® HR,
BD TOPO®, Parcellaire Express) — Licence Ouverte 2.0 (Etalab).{border_credits}
"""


def run_build_pipeline(
    parcels: list[dict[str, Any]],
    options: BuildOptions,
    exports_dir: Path,
    progress: Optional[ProgressCb] = None,
) -> dict[str, Any]:
    t_start = time.perf_counter()
    tracker = CacheTracker()
    set_thread_tracker(tracker)

    def report(pct: int, msg: str) -> None:
        if progress:
            progress(pct, msg)

    def _run_tracked(fn, *args, **kwargs):
        set_thread_tracker(tracker)
        return fn(*args, **kwargs)

    if not parcels:
        raise ValueError("Aucune parcelle ou zone sélectionnée.")

    lead_p = parcels[0]
    if lead_p.get("territory_id"):
        territory = get_territory_by_id(lead_p.get("territory_id"))
    elif lead_p.get("centroid_wgs84"):
        cw = lead_p["centroid_wgs84"]
        territory = find_territory_by_latlon(float(cw[1]), float(cw[0])) or DEFAULT_TERRITORY
    else:
        territory = DEFAULT_TERRITORY
    if any((p.get("crs") or territory.crs) != territory.crs for p in parcels):
        raise ValueError("Impossible de regrouper des parcelles issues de projections / territoires différents.")

    exports_dir.mkdir(parents=True, exist_ok=True)
    report(5, f"Préparation de l'emprise ({territory.short_name} · {territory.crs})…")

    geoms = []
    total_area = 0.0
    for p in parcels:
        g = shape(p["geometry_l93"])
        if not g.is_valid:
            g = g.buffer(0)
        geoms.append(g)
        total_area += float(p.get("contenance") or g.area)

    parcel_union = unary_union(geoms)
    if not parcel_union.is_valid:
        parcel_union = parcel_union.buffer(0)

    pminx, pminy, pmaxx, pmaxy = parcel_union.bounds
    parcel_span = max(pmaxx - pminx, pmaxy - pminy)
    center = parcel_union.centroid
    e0, n0 = float(center.x), float(center.y)
    lon0, lat0 = proj_to_wgs84(e0, n0, territory.crs)

    min_needed_inner = min(1150.0, max(150.0, parcel_span + 60.0))
    inner_req = max(float(options.inner_size_m), min_needed_inner)
    outer_req = float(options.outer_size_m)
    if options.outer_enabled and outer_req < inner_req * 1.8:
        outer_req = min(20000.0, inner_req * 2.5)

    spec = plan_dual_grid(
        center_e=e0,
        center_n=n0,
        inner_size_req=inner_req,
        inner_step_req=float(options.inner_step_m),
        outer_enabled=bool(options.outer_enabled),
        outer_size_req=outer_req,
    )

    ie0, in0, ie1, in1 = spec.inner_bbox
    inner_px = spec.inner_n + 1
    outer_px = spec.outer_n + 1
    ortho_inner_px = int(np.clip(options.ortho_px, 512, 6144))
    if spec.outer_enabled and spec.outer_size > 10000.0 and ortho_inner_px >= 2048:
        ortho_outer_px = 3072
    else:
        ortho_outer_px = min(2048, ortho_inner_px)

    need_buildings = options.buildings_mode in ("lod2", "lod1")
    need_mns = options.buildings_mode == "lod2"
    need_mnh = bool(options.include_trees or options.export_masks)
    need_distant = bool(spec.outer_enabled and need_buildings and options.distant_buildings)
    need_hi_mnt = bool(options.normal_map and spec.inner_step >= 0.72)

    # Marge +28 m sur le MNS et les bâtiments cœur pour ne plus trancher ceux à cheval
    b_pad = 28.0 if spec.outer_enabled else 0.0
    mns_bbox = (ie0 - b_pad, in0 - b_pad, ie1 + b_pad, in1 + b_pad)
    mns_span = mns_bbox[2] - mns_bbox[0]
    mns_step = max(0.5, mns_span / 1200.0)
    mns_dim = max(128, int(round(mns_span / mns_step)))

    hi_mnt_dim = max(256, min(1024, int(round(spec.inner_size / 0.5))))
    mnh_dim = max(256, min(1024, int(round(spec.inner_size / 0.5))))

    dist_r = float(np.clip(options.distant_radius_m, 400.0, spec.outer_size * 0.49)) if spec.outer_enabled else 0.0
    dist_bbox = (e0 - dist_r, n0 - dist_r, e0 + dist_r, n0 + dist_r)

    use_esri_border = bool(options.border_imagery_esri)
    border_sources: list[str] = []

    def _add_bs(src: Optional[str]) -> None:
        if src and src not in border_sources:
            border_sources.append(src)

    report(12, "Récupération parallèle IGN (cache local actif)…")
    is_border_mode = territory.id == "border"

    with ThreadPoolExecutor(max_workers=8) as pool:
        f_mnt_in = pool.submit(_run_tracked, fetch_mnt_with_fallback, spec.inner_wms_bbox, inner_px, inner_px, True, territory, True)
        f_mnt_out = (
            pool.submit(_run_tracked, fetch_mnt_with_fallback, spec.outer_wms_bbox, outer_px, outer_px, False, territory, True)
            if spec.outer_enabled
            else None
        )
        f_mnt_hi = f_ortho_in = f_ortho_out = f_mns = f_mnh = f_bats = f_bats_dist = f_roads = f_water = None
        if not is_border_mode:
            f_mnt_hi = pool.submit(_run_tracked, fetch_mnt_with_fallback, spec.inner_bbox, hi_mnt_dim, hi_mnt_dim, True, territory, False) if need_hi_mnt else None
            f_ortho_in = pool.submit(_run_tracked, fetch_ortho_image, spec.inner_bbox, ortho_inner_px, territory.crs)
            f_ortho_out = pool.submit(_run_tracked, fetch_ortho_image, spec.outer_bbox, ortho_outer_px, territory.crs) if spec.outer_enabled else None
            f_mns = pool.submit(_run_tracked, fetch_mns_with_fallback, mns_bbox, mns_dim, mns_dim, territory) if need_mns else None
            f_mnh = pool.submit(_run_tracked, fetch_mnh_lidar, spec.inner_bbox, mnh_dim, mnh_dim, territory) if need_mnh else None
            f_bats = pool.submit(_run_tracked, fetch_buildings_l93, (ie0 - b_pad - 10, in0 - b_pad - 10, ie1 + b_pad + 10, in1 + b_pad + 10), 1500, territory.crs) if need_buildings else None
            f_bats_dist = pool.submit(_run_tracked, fetch_buildings_l93, dist_bbox, 2500, territory.crs) if need_distant else None
            f_roads = pool.submit(_run_tracked, fetch_roads_l93, spec.inner_bbox, 1200, territory.crs) if options.export_masks else None
            f_water = pool.submit(_run_tracked, fetch_water_l93, spec.inner_bbox, 800, territory.crs) if options.export_masks else None

        mnt_inner, inner_source, lidar_ratio, ign_valid_in, ign_ratio_in, b_src_in = f_mnt_in.result()
        _add_bs(b_src_in)
        if is_border_mode and ign_ratio_in >= 0.01:
            if need_hi_mnt and lidar_ratio > 0:
                f_mnt_hi = pool.submit(_run_tracked, fetch_mnt_with_fallback, spec.inner_bbox, hi_mnt_dim, hi_mnt_dim, True, territory, False)
            if need_buildings:
                f_bats = pool.submit(_run_tracked, fetch_buildings_l93, (ie0 - b_pad - 10, in0 - b_pad - 10, ie1 + b_pad + 10, in1 + b_pad + 10), 1500, territory.crs)
            if need_mns:
                f_mns = pool.submit(_run_tracked, fetch_mns_with_fallback, mns_bbox, mns_dim, mns_dim, territory)
            if need_mnh and lidar_ratio > 0:
                f_mnh = pool.submit(_run_tracked, fetch_mnh_lidar, spec.inner_bbox, mnh_dim, mnh_dim, territory)
            if need_distant:
                f_bats_dist = pool.submit(_run_tracked, fetch_buildings_l93, dist_bbox, 2500, territory.crs)
        report(28, f"MNT cœur reçu ({inner_source})…")
        mnt_hi = None
        if f_mnt_hi is not None:
            try:
                mnt_hi_arr, _, hi_ratio, _, _, _ = f_mnt_hi.result()
                if hi_ratio >= 0.25:
                    mnt_hi = mnt_hi_arr
            except Exception:
                mnt_hi = None

        if territory.has_borders and not territory.is_island and ign_ratio_in < 0.01:
            report(36, f"Imagerie frontalière cœur {ortho_inner_px} px…")
            ortho_inner_img, b_srcs, _ = fill_ortho_border_image(
                Image.new("RGB", (ortho_inner_px, ortho_inner_px), (128, 128, 128)),
                spec.inner_bbox, territory.crs, use_esri_border, ign_valid_in, force_full=True,
            )
            for s in b_srcs:
                _add_bs(s)
        else:
            ortho_inner_img = f_ortho_in.result() if f_ortho_in is not None else fetch_ortho_image(spec.inner_bbox, ortho_inner_px, territory.crs)
            if territory.has_borders and not territory.is_island:
                ortho_inner_img, b_srcs, _ = fill_ortho_border_image(
                    ortho_inner_img, spec.inner_bbox, territory.crs, use_esri_border, ign_valid_in, force_full=False,
                )
                for s in b_srcs:
                    _add_bs(s)
        report(40, f"Imagerie cœur {ortho_inner_px} px prête…")

        mnt_outer = None
        outer_source = ""
        ortho_outer_img = None
        if f_mnt_out is not None:
            mnt_outer, outer_source, _, ign_valid_out, ign_ratio_out, b_src_out = f_mnt_out.result()
            _add_bs(b_src_out)
            if territory.has_borders and not territory.is_island and ign_ratio_out < 0.01:
                report(45, f"Imagerie frontalière contexte {ortho_outer_px} px…")
                ortho_outer_img, b_srcs, _ = fill_ortho_border_image(
                    Image.new("RGB", (ortho_outer_px, ortho_outer_px), (128, 128, 128)),
                    spec.outer_bbox, territory.crs, use_esri_border, ign_valid_out, force_full=True,
                )
                for s in b_srcs:
                    _add_bs(s)
            else:
                ortho_outer_img = f_ortho_out.result() if f_ortho_out is not None else fetch_ortho_image(spec.outer_bbox, ortho_outer_px, territory.crs)
                if territory.has_borders and not territory.is_island:
                    report(45, "Vérification continuité imagerie transfrontalière…")
                    ortho_outer_img, b_srcs, _ = fill_ortho_border_image(
                        ortho_outer_img, spec.outer_bbox, territory.crs, use_esri_border, ign_valid_out, force_full=False,
                    )
                    for s in b_srcs:
                        _add_bs(s)
            if options.harmonize_ortho:
                report(48, "Harmonisation colorimétrique cœur ↔ contexte…")
                ortho_outer_img = harmonize_outer_ortho(ortho_inner_img, ortho_outer_img, spec.inner_bbox, spec.outer_bbox)

        mns_grid = mns_valid = None
        mns_source = "Désactivé"
        if f_mns is not None:
            mns_grid, mns_valid, mns_source = f_mns.result()

        mnh_grid = mnh_valid = None
        if f_mnh is not None:
            mnh_grid, mnh_valid = f_mnh.result()

        bat_features = f_bats.result() if f_bats is not None else []
        dist_features = f_bats_dist.result() if f_bats_dist is not None else []
        roads_features = f_roads.result() if f_roads is not None else []
        water_features = f_water.result() if f_water is not None else []
        report(56, f"Flux IGN chargés (cache : {tracker.hits}/{tracker.total} hits)…")

    # Couture terrain double zone
    report(60, "Couture terrain double zone & découpe parcelle…")
    if spec.outer_enabled and mnt_outer is not None:
        mnt_inner, mnt_outer = stitch_dual_elevations(spec, mnt_inner, mnt_outer)

    inner_sampler = GridSampler(mnt_inner, ie0, in1, spec.inner_step, pixel_center_at_edge=True)
    outer_sampler = (
        GridSampler(mnt_outer, spec.outer_bbox[0], spec.outer_bbox[3], spec.outer_step, pixel_center_at_edge=True)
        if (spec.outer_enabled and mnt_outer is not None)
        else None
    )
    multi_sampler = MultiGridSampler(inner_sampler, outer_sampler)

    # Altitude parcelle & plateforme
    pxs = np.linspace(pminx, pmaxx, 12)
    pys = np.linspace(pminy, pmaxy, 12)
    pgx, pgy = np.meshgrid(pxs, pys)
    p_zs = inner_sampler.sample(pgx.ravel(), pgy.ravel())
    parcel_z_min = float(p_zs.min())
    parcel_z_med = float(np.median(p_zs))
    parcel_z_max = float(p_zs.max())
    z0 = round(parcel_z_med, 1) if options.relative_altitude else 0.0
    exag = float(np.clip(options.exaggeration, 0.5, 3.0))

    pad_z_actual: Optional[float] = None
    if options.parcel_terrain_mode == "flatten":
        pad_z_actual = float(options.parcel_pad_z_m) if options.parcel_pad_z_m is not None else round(parcel_z_med, 2)

    # Normal map résiduelle 50 cm (si activée et le maillage est plus grossier que 0,72 m)
    normal_map_bytes: Optional[bytes] = None
    if mnt_hi is not None and options.normal_map and lidar_ratio >= 0.25:
        report(64, "Calcul de la normal map résiduelle LiDAR HD 50 cm…")
        step_hi = spec.inner_size / float(mnt_hi.shape[1])
        normal_map_bytes = build_residual_normal_map_png(mnt_hi, mnt_inner, step_hi, exag, max_px=1024)

    use_tangents = normal_map_bytes is not None
    inner_mesh, parcel_terrain_mesh = build_split_core_terrain(
        mnt_inner, spec.inner_bbox, parcel_union,
        mode=options.parcel_terrain_mode, pad_z_m=pad_z_actual,
        e0=e0, n0=n0, z0=z0, exag=exag, with_tangents=use_tangents,
    )

    outer_mesh = None
    if spec.outer_enabled and mnt_outer is not None:
        hole = (spec.margin_outer, spec.margin_outer + spec.inner_cells_outer)
        outer_mesh = build_grid_mesh(mnt_outer, spec.outer_bbox, e0, n0, z0, exag, hole_range=hole, with_tangents=False)

    plinth_mesh = None
    if options.diorama_plinth:
        if spec.outer_enabled and mnt_outer is not None:
            plinth_mesh = build_diorama_plinth(mnt_outer, spec.outer_bbox, e0, n0, z0, exag)
        else:
            plinth_mesh = build_diorama_plinth(mnt_inner, spec.inner_bbox, e0, n0, z0, exag)

    contour_mesh = surface_mesh = None
    if options.show_parcel_markers:
        contour_mesh = build_parcel_contour_mesh(parcel_union, inner_sampler, e0, n0, z0, exag, flat_z_m=pad_z_actual)
        surface_mesh = build_parcel_surface_mesh(parcel_union, inner_sampler, e0, n0, z0, exag, spec.inner_bbox, flat_z_m=pad_z_actual)

    # Bâtiments LOD2 + couronne LOD1
    bat_res = None
    if need_buildings and (bat_features or dist_features):
        report(72, f"Reconstruction {options.buildings_mode.upper()} (RANSAC multi-plans + débords)…")
        bat_res = build_buildings(
            features_l93=bat_features,
            parcel_geom_l93=parcel_union,
            inner_bbox=spec.inner_bbox,
            outer_enabled=spec.outer_enabled,
            outer_bbox=spec.outer_bbox,
            mnt_sampler=multi_sampler,
            mns_grid=mns_grid,
            mns_valid=mns_valid,
            mns_bbox=mns_bbox,
            ortho_bbox=spec.inner_bbox,
            e0=e0, n0=n0, z0=z0, exag=exag,
            lod_mode=options.buildings_mode,
            buildings_style=options.buildings_style,
            parcel_buildings_mode=options.parcel_buildings,
            roof_overhang_m=options.roof_overhang_m,
            distant_features_l93=dist_features if need_distant else None,
            distant_radius_m=dist_r,
        )

    # Préparation MNH nettoyé (hors bâtiments) pour masque canopée + repères arbres
    mnh_clean: Optional[np.ndarray] = None
    if need_mnh and mnh_grid is not None and mnh_valid is not None:
        mnh_clean = np.where(mnh_valid, mnh_grid, 0.0).astype(np.float32)
        if bat_res is not None and bat_res.core_geoms:
            bmask = rasterize_building_mask(bat_res.core_geoms, spec.inner_bbox, mnh_clean.shape[1], mnh_clean.shape[0], buffer_m=2.0)
            mnh_clean[bmask] = 0.0

    trees_list: list[tuple[float, float, float, float, float]] = []
    if options.include_trees and mnh_clean is not None:
        report(80, "Détection des arbres individuels (MNH LiDAR HD)…")
        trees_list = detect_trees_from_mnh(mnh_clean, spec.inner_bbox, inner_sampler, parcel_union=parcel_union)

    # Identifiant & encodage JPEG
    report(84, "Encodage des textures, heightmaps 16 bits et masques…")
    ortho_inner_bytes = image_to_jpeg_bytes(ortho_inner_img, quality=88 if ortho_inner_px <= 3072 else 84)
    ortho_outer_bytes = image_to_jpeg_bytes(ortho_outer_img, quality=84) if ortho_outer_img is not None else None

    first_p = parcels[0]
    commune = first_p.get("nom_com") or "Secteur"
    labels = [p.get("label") or p.get("idu", "") for p in parcels]
    title = f"{commune} — {', '.join(labels[:3])}" + (f" (+{len(labels) - 3})" if len(labels) > 3 else "")
    job_id = uuid.uuid4().hex[:10]
    slug = _slugify(f"Parcelle3D_{commune}_{labels[0]}")
    filename = f"{slug}_{job_id}.glb"
    created_at = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")

    # Sauvegarde des annexes ZIP (heightmaps 16 bits, ortho, normal map, masques)
    assets_dir = exports_dir / f"{job_id}_assets"
    assets_dir.mkdir(parents=True, exist_ok=True)
    hm_source_in = mnt_hi if mnt_hi is not None else mnt_inner
    hm_in_bytes, hm_in_zmin, hm_in_zmax = build_heightmap_16bit_png(hm_source_in, target_size=1009)
    (assets_dir / "heightmap_coeur_hd_16bit.png").write_bytes(hm_in_bytes)
    (assets_dir / "ortho_coeur_hd.jpg").write_bytes(ortho_inner_bytes)
    if normal_map_bytes is not None:
        (assets_dir / "normal_coeur_hd.png").write_bytes(normal_map_bytes)

    landscape_info: dict[str, Any] = {
        "inner": {
            "file": "landscape_twinmotion/heightmap_coeur_hd_16bit.png",
            "px": 1009,
            "size_m": round(spec.inner_size, 2),
            "z_min_m": hm_in_zmin,
            "z_max_m": hm_in_zmax,
            "z_span_m": round(hm_in_zmax - hm_in_zmin, 3),
        }
    }
    if spec.outer_enabled and mnt_outer is not None:
        hm_out_bytes, hm_out_zmin, hm_out_zmax = build_heightmap_16bit_png(mnt_outer, target_size=1009)
        (assets_dir / "heightmap_contexte_16bit.png").write_bytes(hm_out_bytes)
        landscape_info["outer"] = {
            "file": "landscape_twinmotion/heightmap_contexte_16bit.png",
            "px": 1009,
            "size_m": round(spec.outer_size, 2),
            "z_min_m": hm_out_zmin,
            "z_max_m": hm_out_zmax,
            "z_span_m": round(hm_out_zmax - hm_out_zmin, 3),
        }

    mask_names: list[str] = []
    if options.export_masks:
        masks = build_masks_png(spec.inner_bbox, parcel_union, roads_features, water_features, mnh_clean, size_px=1024)
        mdir = assets_dir / "masques"
        mdir.mkdir(exist_ok=True)
        for mname, mbytes in masks.items():
            (mdir / mname).write_bytes(mbytes)
            mask_names.append(mname)

    # Construction du GLB
    report(92, "Assemblage du fichier GLB Twinmotion…")
    e0_r, n0_r = round(e0, 3), round(n0, 3)
    extras = {
        "version": "2.0",
        "territory_id": territory.id,
        "territory_name": territory.name,
        "crs": territory.crs_label,
        "vertical_crs": territory.vertical_crs,
        "origin_proj_e": e0_r,
        "origin_proj_n": n0_r,
        "origin_z0_m": z0,
        "origin_lambert93_e": e0_r,
        "origin_lambert93_n": n0_r,
        "origin_z0_ign69_m": z0,
        "origin_lon": round(lon0, 6),
        "origin_lat": round(lat0, 6),
        "exaggeration": exag,
        "parcel_idus": [p["idu"] for p in parcels],
        "commune": commune,
        "landscape": landscape_info,
    }
    builder = GLBBuilder(scene_name=_slugify(f"{commune}_{labels[0]}"), extras=extras)

    tex_inner = builder.add_texture(ortho_inner_bytes, "image/jpeg", name="Tex_BD_ORTHO_Coeur_HD", clamp=True)
    tex_normal = (
        builder.add_texture(normal_map_bytes, "image/png", name="Tex_Normal_LiDAR_HD_50cm", clamp=True)
        if normal_map_bytes is not None
        else None
    )
    tex_outer = (
        builder.add_texture(ortho_outer_bytes, "image/jpeg", name="Tex_BD_ORTHO_Contexte", clamp=True)
        if ortho_outer_bytes is not None
        else None
    )

    mat_terrain_in = builder.add_material(
        "Mat_Terrain_Coeur_HD", roughness=0.94, texture_idx=tex_inner,
        normal_texture_idx=tex_normal, normal_scale=1.0, double_sided=True,
    )
    mat_terrain_parcel = builder.add_material(
        "Mat_Terrain_Parcelle", roughness=0.94, texture_idx=tex_inner,
        normal_texture_idx=None if pad_z_actual is not None else tex_normal,
        normal_scale=1.0, double_sided=True,
    )
    mat_terrain_out = (
        builder.add_material("Mat_Terrain_Contexte", roughness=0.96, texture_idx=tex_outer, double_sided=True)
        if tex_outer is not None
        else None
    )
    mat_plinth = builder.add_material("Mat_Socle_Diorama", base_color=(0.06, 0.07, 0.085, 1.0), roughness=0.88)

    style = options.buildings_style
    if style == "maquette":
        mat_roof = builder.add_material("Mat_Batiments_Toits", base_color=(0.72, 0.72, 0.71, 1.0), roughness=0.82)
        mat_fascia = builder.add_material("Mat_Toits_Rives", base_color=(0.55, 0.54, 0.52, 1.0), roughness=0.86)
        mat_w_enduit = builder.add_material("Mat_Murs_Enduit", base_color=(0.82, 0.81, 0.79, 1.0), roughness=0.88)
        mat_w_pierre = builder.add_material("Mat_Murs_Pierre", base_color=(0.68, 0.67, 0.65, 1.0), roughness=0.92)
        mat_w_bois = builder.add_material("Mat_Murs_Bois", base_color=(0.74, 0.70, 0.65, 1.0), roughness=0.88)
        mat_wp_enduit, mat_wp_pierre, mat_wp_bois = mat_w_enduit, mat_w_pierre, mat_w_bois
    else:
        mat_roof = builder.add_material("Mat_Batiments_Toits", base_color=(1.0, 1.0, 1.0, 1.0), roughness=0.82, texture_idx=tex_inner)
        mat_fascia = builder.add_material("Mat_Toits_Rives", base_color=(0.14, 0.09, 0.05, 1.0), roughness=0.86)
        mat_wp_enduit = builder.add_material("Mat_Murs_Enduit", base_color=(0.74, 0.70, 0.63, 1.0), roughness=0.88)
        mat_wp_pierre = builder.add_material("Mat_Murs_Pierre", base_color=(0.38, 0.36, 0.33, 1.0), roughness=0.92)
        mat_wp_bois = builder.add_material("Mat_Murs_Bois", base_color=(0.28, 0.16, 0.08, 1.0), roughness=0.86)
        if style == "procedural":
            proc_tex = generate_procedural_facade_textures()
            t_end = builder.add_texture(proc_tex["enduit"], "image/jpeg", name="Tex_Facade_Enduit", clamp=False)
            t_pie = builder.add_texture(proc_tex["pierre"], "image/jpeg", name="Tex_Facade_Pierre", clamp=False)
            t_boi = builder.add_texture(proc_tex["bois"], "image/jpeg", name="Tex_Facade_Bois", clamp=False)
            mat_w_enduit = builder.add_material("Mat_Facades_Enduit", base_color=(1.0, 1.0, 1.0, 1.0), roughness=0.82, texture_idx=t_end)
            mat_w_pierre = builder.add_material("Mat_Facades_Pierre", base_color=(1.0, 1.0, 1.0, 1.0), roughness=0.86, texture_idx=t_pie)
            mat_w_bois = builder.add_material("Mat_Facades_Bois", base_color=(1.0, 1.0, 1.0, 1.0), roughness=0.84, texture_idx=t_boi)
        else:
            mat_w_enduit, mat_w_pierre, mat_w_bois = mat_wp_enduit, mat_wp_pierre, mat_wp_bois

    mat_parcel_bat_roof = builder.add_material(
        "Mat_Bati_Parcelle_Toits", base_color=(0.95, 0.78, 0.66, 1.0), roughness=0.80,
        texture_idx=None if style == "maquette" else tex_inner,
    )
    mat_parcel_bat_wall = builder.add_material("Mat_Bati_Parcelle_Murs", base_color=(0.85, 0.42, 0.18, 1.0), roughness=0.84)
    mat_dist_roof = builder.add_material(
        "Mat_Bati_Lointains_Toits", base_color=(0.95, 0.95, 0.95, 1.0), roughness=0.88,
        texture_idx=None if style == "maquette" else tex_outer,
    )
    mat_dist_wall = builder.add_material("Mat_Bati_Lointains_Murs", base_color=(0.68, 0.65, 0.60, 1.0), roughness=0.92)
    mat_tree = builder.add_material("Mat_Arbres_Reperes", base_color=(0.09, 0.24, 0.12, 1.0), roughness=0.88)
    mat_contour = builder.add_material(
        "Mat_Parcelle_Contour", base_color=(0.96, 0.28, 0.04, 1.0), roughness=0.55, emissive=(0.18, 0.04, 0.0),
    )
    mat_surface = builder.add_material(
        "Mat_Parcelle_Surface", base_color=(0.98, 0.40, 0.06, 0.24), roughness=0.90, double_sided=True, alpha_mode="BLEND",
    )

    layers_present: list[dict[str, Any]] = []

    m_in = builder.add_mesh("Terrain_Coeur_HD", [(inner_mesh, mat_terrain_in)])
    if m_in is not None:
        builder.add_node("Terrain_Coeur_HD", mesh_idx=m_in)
        layers_present.append({"name": "Terrain_Coeur_HD", "label": "Terrain cœur HD", "triangles": inner_mesh.triangle_count})

    if parcel_terrain_mesh is not None:
        mp = builder.add_mesh("Terrain_Parcelle", [(parcel_terrain_mesh, mat_terrain_parcel)])
        if mp is not None:
            builder.add_node("Terrain_Parcelle", mesh_idx=mp)
            lbl = f"Terrain parcelle (plat {pad_z_actual:.1f} m)" if pad_z_actual is not None else "Terrain parcelle"
            layers_present.append({"name": "Terrain_Parcelle", "label": lbl, "triangles": parcel_terrain_mesh.triangle_count})

    if outer_mesh is not None and mat_terrain_out is not None:
        m_out = builder.add_mesh("Terrain_Contexte", [(outer_mesh, mat_terrain_out)])
        if m_out is not None:
            builder.add_node("Terrain_Contexte", mesh_idx=m_out)
            layers_present.append({"name": "Terrain_Contexte", "label": "Grand contexte montagne", "triangles": outer_mesh.triangle_count})

    if plinth_mesh is not None:
        m_pl = builder.add_mesh("Socle_Diorama", [(plinth_mesh, mat_plinth)])
        if m_pl is not None:
            builder.add_node("Socle_Diorama", mesh_idx=m_pl)
            layers_present.append({"name": "Socle_Diorama", "label": "Socle diorama", "triangles": plinth_mesh.triangle_count})

    if bat_res is not None:
        n_children = []
        n_tris = 0
        if bat_res.neighbors_roofs is not None:
            mr = builder.add_mesh("Batiments_Voisins_Toits", [(bat_res.neighbors_roofs, mat_roof)])
            if mr is not None:
                n_children.append(builder.add_node("Batiments_Voisins_Toits", mesh_idx=mr, root=False))
                n_tris += bat_res.neighbors_roofs.triangle_count
        if bat_res.neighbors_fascia is not None:
            mf = builder.add_mesh("Batiments_Voisins_Rives", [(bat_res.neighbors_fascia, mat_fascia)])
            if mf is not None:
                n_children.append(builder.add_node("Batiments_Voisins_Rives", mesh_idx=mf, root=False))
                n_tris += bat_res.neighbors_fascia.triangle_count
        w_prims = []
        for k, mat_w in (("enduit", mat_w_enduit), ("pierre", mat_w_pierre), ("bois", mat_w_bois)):
            wm = bat_res.neighbors_walls.get(k)
            if wm is not None:
                w_prims.append((wm, mat_w))
                n_tris += wm.triangle_count
        for k, mat_wp in (("enduit", mat_wp_enduit), ("pierre", mat_wp_pierre), ("bois", mat_wp_bois)):
            wm = bat_res.neighbors_walls_plain.get(k)
            if wm is not None:
                w_prims.append((wm, mat_wp))
                n_tris += wm.triangle_count
        if w_prims:
            mw = builder.add_mesh("Batiments_Voisins_Murs", w_prims)
            if mw is not None:
                n_children.append(builder.add_node("Batiments_Voisins_Murs", mesh_idx=mw, root=False))
        if n_children:
            builder.add_node("Batiments_Voisins", children=n_children)
            layers_present.append({
                "name": "Batiments_Voisins",
                "label": f"Bâtiments voisins ({bat_res.count_total - bat_res.count_on_parcel})",
                "triangles": n_tris,
            })

        p_children = []
        p_tris = 0
        if bat_res.parcel_roofs is not None:
            mpr = builder.add_mesh("Batiments_Parcelle_Toits", [(bat_res.parcel_roofs, mat_parcel_bat_roof)])
            if mpr is not None:
                p_children.append(builder.add_node("Batiments_Parcelle_Toits", mesh_idx=mpr, root=False))
                p_tris += bat_res.parcel_roofs.triangle_count
        if bat_res.parcel_fascia is not None:
            mpf = builder.add_mesh("Batiments_Parcelle_Rives", [(bat_res.parcel_fascia, mat_fascia)])
            if mpf is not None:
                p_children.append(builder.add_node("Batiments_Parcelle_Rives", mesh_idx=mpf, root=False))
                p_tris += bat_res.parcel_fascia.triangle_count
        if bat_res.parcel_walls is not None:
            mpw = builder.add_mesh("Batiments_Parcelle_Murs", [(bat_res.parcel_walls, mat_parcel_bat_wall)])
            if mpw is not None:
                p_children.append(builder.add_node("Batiments_Parcelle_Murs", mesh_idx=mpw, root=False))
                p_tris += bat_res.parcel_walls.triangle_count
        if p_children:
            builder.add_node("Batiments_Parcelle", children=p_children)
            layers_present.append({
                "name": "Batiments_Parcelle",
                "label": f"Bâtiments sur parcelle ({bat_res.count_on_parcel})",
                "triangles": p_tris,
            })

        if bat_res.distant_roofs is not None or bat_res.distant_walls is not None:
            d_children = []
            d_tris = 0
            if bat_res.distant_roofs is not None:
                mdr = builder.add_mesh("Batiments_Lointains_Toits", [(bat_res.distant_roofs, mat_dist_roof)])
                if mdr is not None:
                    d_children.append(builder.add_node("Batiments_Lointains_Toits", mesh_idx=mdr, root=False))
                    d_tris += bat_res.distant_roofs.triangle_count
            if bat_res.distant_walls is not None:
                mdw = builder.add_mesh("Batiments_Lointains_Murs", [(bat_res.distant_walls, mat_dist_wall)])
                if mdw is not None:
                    d_children.append(builder.add_node("Batiments_Lointains_Murs", mesh_idx=mdw, root=False))
                    d_tris += bat_res.distant_walls.triangle_count
            if d_children:
                builder.add_node("Batiments_Lointains", children=d_children)
                layers_present.append({
                    "name": "Batiments_Lointains",
                    "label": f"Bâtiments lointains ({bat_res.count_distant})",
                    "triangles": d_tris,
                })

    if trees_list:
        tree_unit = build_tree_marker_unit_mesh()
        mt = builder.add_mesh("Mesh_Arbre_Repere", [(tree_unit, mat_tree)])
        if mt is not None:
            t_nodes = []
            for ti, (te, tn, tz, th, tcrown) in enumerate(trees_list, 1):
                t_nodes.append(builder.add_node(
                    f"Arbre_{ti:04d}",
                    mesh_idx=mt,
                    root=False,
                    translation=(te - e0, (tz - z0) * exag, -(tn - n0)),
                    scale=(tcrown, th * exag, tcrown),
                ))
            builder.add_node("Arbres_Reperes", children=t_nodes)
            layers_present.append({
                "name": "Arbres_Reperes",
                "label": f"Arbres repères ({len(trees_list)})",
                "triangles": len(trees_list) * tree_unit.triangle_count,
            })

    if contour_mesh is not None:
        mc = builder.add_mesh("Parcelle_Contour", [(contour_mesh, mat_contour)])
        if mc is not None:
            builder.add_node("Parcelle_Contour", mesh_idx=mc)
            layers_present.append({"name": "Parcelle_Contour", "label": "Contour de parcelle", "triangles": contour_mesh.triangle_count})

    if surface_mesh is not None:
        ms = builder.add_mesh("Parcelle_Surface", [(surface_mesh, mat_surface)])
        if ms is not None:
            builder.add_node("Parcelle_Surface", mesh_idx=ms)
            layers_present.append({"name": "Parcelle_Surface", "label": "Surface de parcelle", "triangles": surface_mesh.triangle_count})

    glb_bytes = builder.to_bytes()
    (exports_dir / filename).write_bytes(glb_bytes)

    elapsed_s = round(time.perf_counter() - t_start, 2)
    z_all_min = float(mnt_outer.min()) if mnt_outer is not None else float(mnt_inner.min())
    z_all_max = float(mnt_outer.max()) if mnt_outer is not None else float(mnt_inner.max())

    meta: dict[str, Any] = {
        "id": job_id,
        "version": "2.0",
        "title": title,
        "filename": filename,
        "commune": commune,
        "parcel_idus": [p["idu"] for p in parcels],
        "parcel_labels": labels,
        "parcel_area_m2": round(total_area, 1),
        "parcel_span_m": round(parcel_span, 1),
        "created_at": created_at,
        "elapsed_s": elapsed_s,
        "cache": {"hits": tracker.hits, "misses": tracker.misses, "total": tracker.total},
        "file_size_bytes": len(glb_bytes),
        "file_size_mb": round(len(glb_bytes) / (1024.0 * 1024.0), 2),
        "total_vertices": builder.total_vertices,
        "total_triangles": builder.total_triangles,
        "glb_url": f"/api/exports/{job_id}/glb",
        "zip_url": f"/api/exports/{job_id}/zip",
        "options": asdict(options),
        "origin": {
            "territory_id": territory.id,
            "territory_name": territory.name,
            "crs": territory.crs,
            "crs_short": territory.crs_short,
            "crs_label": territory.crs_label,
            "vertical_crs": territory.vertical_crs,
            "lambert93_e": e0_r,
            "lambert93_n": n0_r,
            "proj_e": e0_r,
            "proj_n": n0_r,
            "z0_ign69_m": z0,
            "z0_m": z0,
            "relative_altitude": options.relative_altitude,
            "lon": round(lon0, 6),
            "lat": round(lat0, 6),
            "parcel_z_min_m": round(parcel_z_min, 1),
            "parcel_z_med_m": round(parcel_z_med, 1),
            "parcel_z_max_m": round(parcel_z_max, 1),
            "parcel_pad_z_m": pad_z_actual,
            "scene_z_min_m": round(z_all_min, 1),
            "scene_z_max_m": round(z_all_max, 1),
        },
        "terrain": {
            "inner_size_m": round(spec.inner_size, 1),
            "inner_step_m": round(spec.inner_step, 3),
            "inner_grid": f"{inner_px}×{inner_px}",
            "inner_source": inner_source,
            "lidar_ratio": round(lidar_ratio, 3),
            "normal_map_embedded": normal_map_bytes is not None,
            "harmonized": bool(spec.outer_enabled and options.harmonize_ortho),
            "outer_enabled": spec.outer_enabled,
            "outer_size_m": round(spec.outer_size, 1) if spec.outer_enabled else 0.0,
            "outer_step_m": round(spec.outer_step, 2) if spec.outer_enabled else 0.0,
            "outer_grid": f"{outer_px}×{outer_px}" if spec.outer_enabled else "",
            "outer_source": outer_source,
            "ortho_inner_px": ortho_inner_px,
            "ortho_outer_px": ortho_outer_px if spec.outer_enabled else 0,
            "border_sources": border_sources,
        },
        "buildings": {
            "mode": options.buildings_mode,
            "style": options.buildings_style,
            "mns_source": mns_source,
            "roof_overhang_m": options.roof_overhang_m,
            "count_total": bat_res.count_total if bat_res else 0,
            "count_on_parcel": bat_res.count_on_parcel if bat_res else 0,
            "count_neighbors": (bat_res.count_total - bat_res.count_on_parcel) if bat_res else 0,
            "count_distant": bat_res.count_distant if bat_res else 0,
            "roof_stats": bat_res.roof_stats if bat_res else {},
        },
        "trees": {
            "enabled": options.include_trees,
            "count": len(trees_list),
            "max_height_m": round(max((t[3] for t in trees_list), default=0.0), 1),
        },
        "landscape": landscape_info,
        "masks": mask_names,
        "layers": layers_present,
    }

    (exports_dir / f"{job_id}.json").write_text(json.dumps(meta, indent=2, ensure_ascii=False), encoding="utf-8")
    set_thread_tracker(None)
    report(100, f"Modèle prêt ({meta['file_size_mb']} Mo · {elapsed_s} s)")
    return meta


def create_twinmotion_zip(exports_dir: Path, meta: dict[str, Any]) -> bytes:
    """Empaquette .glb + heightmaps 16 bits + ortho + normal map + masques + calage + guide."""
    glb_path = exports_dir / meta["filename"]
    if not glb_path.exists():
        raise FileNotFoundError("Fichier GLB introuvable.")
    assets_dir = exports_dir / f"{meta['id']}_assets"

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=5) as zf:
        zf.write(glb_path, arcname=meta["filename"])
        zf.writestr("calage_geographique.json", json.dumps({
            "version": "2.0",
            "title": meta["title"],
            "commune": meta["commune"],
            "parcel_idus": meta["parcel_idus"],
            "parcel_area_m2": meta["parcel_area_m2"],
            "twinmotion_location": f"{meta['origin']['lat']:.6f}, {meta['origin']['lon']:.6f}",
            "origin": meta["origin"],
            "terrain": meta["terrain"],
            "landscape": meta.get("landscape", {}),
            "buildings": meta["buildings"],
            "trees": meta.get("trees", {}),
            "masks": meta.get("masks", []),
            "gltf_axes": f"+X = East, +Y = Up ({meta['origin'].get('vertical_crs', 'IGN69 / IGN78')} relative to z0), -Z = North, 1 unit = 1 meter",
        }, indent=2, ensure_ascii=False))
        zf.writestr("Guide_Import_Twinmotion.txt", _twinmotion_guide_text(meta))

        if assets_dir.exists():
            for fname in ("heightmap_coeur_hd_16bit.png", "heightmap_contexte_16bit.png", "ortho_coeur_hd.jpg", "normal_coeur_hd.png"):
                fp = assets_dir / fname
                if fp.exists():
                    zf.write(fp, arcname=f"landscape_twinmotion/{fname}")
            mdir = assets_dir / "masques"
            if mdir.exists():
                for mp in sorted(mdir.glob("*.png")):
                    zf.write(mp, arcname=f"masques_twinmotion/{mp.name}")
    return buf.getvalue()


def delete_export_files(exports_dir: Path, meta: dict[str, Any]) -> None:
    (exports_dir / meta["filename"]).unlink(missing_ok=True)
    (exports_dir / f"{meta['id']}.json").unlink(missing_ok=True)
    shutil.rmtree(exports_dir / f"{meta['id']}_assets", ignore_errors=True)
