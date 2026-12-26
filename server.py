"""Serveur FastAPI Parcelle3D v2 — API IGN + Cache + Zones libres + Génération GLB."""

from __future__ import annotations

import json
import os
import re
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Literal, Optional

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from engine.cache import cache_clear, cache_stats
from engine.ign_client import (
    fetch_parcel_by_idu,
    fetch_parcels_by_point,
    fetch_parcels_in_bbox,
    geocode_search,
    make_rect_free_zone,
    make_square_free_zone,
    probe_point_info,
    proj_to_wgs84,
)
from engine.pipeline import BuildOptions, create_twinmotion_zip, delete_export_files, run_build_pipeline
from engine.territories import Territory, find_territory_by_latlon, get_territory_by_id

BASE_DIR = Path(__file__).resolve().parent
EXPORTS_DIR = BASE_DIR / "exports"
STATIC_DIR = BASE_DIR / "app_static"
EXPORTS_DIR.mkdir(parents=True, exist_ok=True)

app = FastAPI(title="Parcelle3D", version="2.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

_JOBS_LOCK = threading.Lock()
_JOBS: dict[str, dict[str, Any]] = {}
_JOB_EXECUTOR = ThreadPoolExecutor(max_workers=2)


class GenerateRequest(BaseModel):
    parcels: list[dict[str, Any]] = Field(..., min_length=1, max_length=25)
    inner_size_m: float = Field(350.0, ge=100.0, le=1200.0)
    inner_step_m: float = Field(1.0, ge=0.5, le=3.0)
    outer_enabled: bool = True
    outer_size_m: float = Field(2500.0, ge=600.0, le=20000.0)
    ortho_px: int = Field(2048, ge=512, le=6144)
    harmonize_ortho: bool = True
    normal_map: bool = True
    border_imagery_esri: bool = False
    parcel_terrain_mode: Literal["separate", "merged", "cutout", "flatten"] = "separate"
    parcel_pad_z_m: Optional[float] = None
    buildings_mode: Literal["lod2", "lod1", "none"] = "lod2"
    buildings_style: Literal["textured", "procedural", "maquette"] = "textured"
    parcel_buildings: Literal["separate", "exclude"] = "separate"
    roof_overhang_m: float = Field(0.45, ge=0.0, le=0.9)
    distant_buildings: bool = True
    distant_radius_m: float = Field(1200.0, ge=400.0, le=3000.0)
    include_trees: bool = False
    export_masks: bool = True
    show_parcel_markers: bool = True
    exaggeration: float = Field(1.0, ge=0.5, le=3.0)
    relative_altitude: bool = True
    diorama_plinth: bool = False


class FootprintsRequest(BaseModel):
    center_e: float
    center_n: float
    inner_size_m: float
    outer_enabled: bool
    outer_size_m: float
    crs: str = "EPSG:2154"


class FreeRectRequest(BaseModel):
    lat1: float
    lon1: float
    lat2: float
    lon2: float


def _bbox_proj_to_wgs84_ring(e0: float, n0: float, e1: float, n1: float, crs: str = "EPSG:2154") -> list[list[float]]:
    corners = [(e0, n0), (e1, n0), (e1, n1), (e0, n1), (e0, n0)]
    return [[round(lat, 6), round(lon, 6)] for (e, n) in corners for (lon, lat) in [proj_to_wgs84(e, n, crs)]]


def _require_territory(lat: float, lon: float) -> Territory:
    t = find_territory_by_latlon(lat, lon)
    if not t:
        raise HTTPException(
            status_code=400,
            detail="Zone hors couverture (Métropole, bande frontalière élargie +50 km CH/IT/ES/AD/DE/BE/LU/NL/AT, Guyane +50 km BR/SR, et DROM-COM : 974, 971, 972, 976, 978, 977, 975).",
        )
    return t


@app.get("/api/health")
def health() -> dict[str, Any]:
    return {"status": "ok", "service": "Parcelle3D", "version": "2.0.0", "exports_dir": str(EXPORTS_DIR)}


@app.get("/api/cache")
def api_cache_stats() -> dict[str, Any]:
    return cache_stats()


@app.delete("/api/cache")
def api_cache_clear() -> dict[str, Any]:
    removed = cache_clear()
    return {"removed": removed, **cache_stats()}


@app.get("/api/search")
def api_search(q: str = Query(..., min_length=1, max_length=200)) -> dict[str, Any]:
    s = q.strip()
    m_coord = re.match(r"^\s*(-?\d+(?:\.\d+)?)\s*[,;\s]\s*(-?\d+(?:\.\d+)?)\s*$", s)
    if m_coord:
        a, b = float(m_coord.group(1)), float(m_coord.group(2))
        t_ab = find_territory_by_latlon(a, b)
        if t_ab:
            return {"type": "address", "results": [{"label": f"Coordonnées {a:.5f}, {b:.5f}", "context": f"{t_ab.name} · WGS84", "lat": a, "lon": b}]}
        t_ba = find_territory_by_latlon(b, a)
        if t_ba:
            return {"type": "address", "results": [{"label": f"Coordonnées {b:.5f}, {a:.5f}", "context": f"{t_ba.name} · WGS84", "lat": b, "lon": a}]}

    alnum = "".join(ch for ch in s.upper() if ch.isalnum())
    if re.match(r"^\d{5}[A-Z0-9]{5}\d{4}$", alnum):
        try:
            parcel = fetch_parcel_by_idu(alnum)
            if parcel:
                terr = get_territory_by_id(parcel.get("territory_id"))
                parcel.update(probe_point_info(parcel["centroid_l93"][0], parcel["centroid_l93"][1], terr))
                return {"type": "parcel", "parcel": parcel, "results": []}
        except Exception:
            pass

    try:
        return {"type": "address", "results": geocode_search(s, limit=6)}
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Erreur géocodage IGN : {exc}")


@app.get("/api/parcel/at")
def api_parcel_at(lat: float = Query(...), lon: float = Query(...)) -> dict[str, Any]:
    terr = _require_territory(lat, lon)
    if not terr.has_cadastre:
        raise HTTPException(
            status_code=404,
            detail=f"Le cadastre IGN Parcellaire Express n'est pas publié pour {terr.name}. Utilisez le mode « Zone libre ».",
        )
    try:
        parcel = fetch_parcels_by_point(lon, lat)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Erreur WFS Cadastre IGN : {exc}")
    if not parcel:
        raise HTTPException(status_code=404, detail="Aucune parcelle ici (voirie/domaine public). Utilise le mode « Zone libre » !")
    parcel.update(probe_point_info(parcel["centroid_l93"][0], parcel["centroid_l93"][1], terr))
    return {"parcel": parcel}


@app.get("/api/parcel/by-idu/{idu}")
def api_parcel_by_idu(idu: str) -> dict[str, Any]:
    try:
        parcel = fetch_parcel_by_idu(idu)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Erreur WFS Cadastre IGN : {exc}")
    if not parcel:
        raise HTTPException(status_code=404, detail=f"Parcelle {idu} introuvable.")
    terr = get_territory_by_id(parcel.get("territory_id"))
    parcel.update(probe_point_info(parcel["centroid_l93"][0], parcel["centroid_l93"][1], terr))
    return {"parcel": parcel}


@app.get("/api/zone/point")
def api_zone_point(lat: float = Query(...), lon: float = Query(...), size_m: float = Query(40.0, ge=10.0, le=600.0)) -> dict[str, Any]:
    _require_territory(lat, lon)
    try:
        z = make_square_free_zone(lon, lat, size_m)
        return {"parcel": z}
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Erreur création zone libre : {exc}")


@app.post("/api/zone/rect")
def api_zone_rect(req: FreeRectRequest) -> dict[str, Any]:
    t1 = _require_territory(req.lat1, req.lon1)
    t2 = _require_territory(req.lat2, req.lon2)
    if t1.id != t2.id:
        raise HTTPException(status_code=400, detail="Le rectangle doit rester dans un seul territoire.")
    try:
        z = make_rect_free_zone(req.lat1, req.lon1, req.lat2, req.lon2)
        return {"parcel": z}
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Erreur création rectangle libre : {exc}")


@app.get("/api/parcels/bbox")
def api_parcels_bbox(
    min_lon: float = Query(...), min_lat: float = Query(...),
    max_lon: float = Query(...), max_lat: float = Query(...),
) -> Any:
    if (max_lon - min_lon) > 0.02 or (max_lat - min_lat) > 0.02:
        return {"type": "FeatureCollection", "features": []}
    return fetch_parcels_in_bbox(min_lon, min_lat, max_lon, max_lat, limit=250)


@app.post("/api/footprints")
def api_footprints(req: FootprintsRequest) -> dict[str, Any]:
    hi = req.inner_size_m / 2.0
    inner = _bbox_proj_to_wgs84_ring(req.center_e - hi, req.center_n - hi, req.center_e + hi, req.center_n + hi, req.crs)
    outer = None
    if req.outer_enabled:
        ho = req.outer_size_m / 2.0
        outer = _bbox_proj_to_wgs84_ring(req.center_e - ho, req.center_n - ho, req.center_e + ho, req.center_n + ho, req.crs)
    return {"inner": inner, "outer": outer}


def _run_job(task_id: str, req: GenerateRequest) -> None:
    def progress(pct: int, msg: str) -> None:
        with _JOBS_LOCK:
            if task_id in _JOBS:
                _JOBS[task_id]["progress"] = pct
                _JOBS[task_id]["message"] = msg
                _JOBS[task_id]["elapsed_s"] = round(time.time() - _JOBS[task_id]["started_at"], 1)

    opts = BuildOptions(
        inner_size_m=req.inner_size_m,
        inner_step_m=req.inner_step_m,
        outer_enabled=req.outer_enabled,
        outer_size_m=req.outer_size_m,
        ortho_px=req.ortho_px,
        harmonize_ortho=req.harmonize_ortho,
        normal_map=req.normal_map,
        parcel_terrain_mode=req.parcel_terrain_mode,
        parcel_pad_z_m=req.parcel_pad_z_m,
        buildings_mode=req.buildings_mode,
        buildings_style=req.buildings_style,
        parcel_buildings=req.parcel_buildings,
        roof_overhang_m=req.roof_overhang_m,
        distant_buildings=req.distant_buildings,
        distant_radius_m=req.distant_radius_m,
        include_trees=req.include_trees,
        export_masks=req.export_masks,
        show_parcel_markers=req.show_parcel_markers,
        exaggeration=req.exaggeration,
        relative_altitude=req.relative_altitude,
        diorama_plinth=req.diorama_plinth,
        border_imagery_esri=req.border_imagery_esri,
    )
    try:
        meta = run_build_pipeline(req.parcels, opts, EXPORTS_DIR, progress=progress)
        with _JOBS_LOCK:
            _JOBS[task_id]["status"] = "done"
            _JOBS[task_id]["progress"] = 100
            _JOBS[task_id]["message"] = "Modèle 3D prêt !"
            _JOBS[task_id]["result"] = meta
            _JOBS[task_id]["elapsed_s"] = meta["elapsed_s"]
    except Exception as exc:
        with _JOBS_LOCK:
            _JOBS[task_id]["status"] = "error"
            _JOBS[task_id]["error"] = str(exc)
            _JOBS[task_id]["message"] = f"Erreur : {exc}"


@app.post("/api/generate")
def api_generate(req: GenerateRequest) -> dict[str, Any]:
    task_id = uuid.uuid4().hex[:12]
    with _JOBS_LOCK:
        _JOBS[task_id] = {
            "task_id": task_id,
            "status": "running",
            "progress": 2,
            "message": "Initialisation…",
            "started_at": time.time(),
            "elapsed_s": 0.0,
            "result": None,
            "error": None,
        }
    _JOB_EXECUTOR.submit(_run_job, task_id, req)
    return {"task_id": task_id}


@app.get("/api/jobs/{task_id}")
def api_job_status(task_id: str) -> dict[str, Any]:
    with _JOBS_LOCK:
        job = _JOBS.get(task_id)
        if not job:
            raise HTTPException(status_code=404, detail="Tâche introuvable.")
        snap = dict(job)
    if snap["status"] == "running":
        snap["elapsed_s"] = round(time.time() - snap["started_at"], 1)
    return snap


def _load_export_meta(export_id: str) -> dict[str, Any]:
    safe = re.sub(r"[^a-f0-9]", "", export_id.lower())
    meta_path = EXPORTS_DIR / f"{safe}.json"
    if not meta_path.exists():
        raise HTTPException(status_code=404, detail="Export introuvable.")
    return json.loads(meta_path.read_text(encoding="utf-8"))


@app.get("/api/exports")
def api_list_exports() -> dict[str, Any]:
    items = []
    for p in sorted(EXPORTS_DIR.glob("*.json"), key=lambda x: x.stat().st_mtime, reverse=True)[:30]:
        try:
            meta = json.loads(p.read_text(encoding="utf-8"))
            if (EXPORTS_DIR / meta.get("filename", "")).exists():
                items.append(meta)
        except Exception:
            continue
    return {"exports": items}


@app.get("/api/exports/{export_id}/glb")
def api_download_glb(export_id: str, download: bool = False) -> FileResponse:
    meta = _load_export_meta(export_id)
    glb_path = EXPORTS_DIR / meta["filename"]
    if not glb_path.exists():
        raise HTTPException(status_code=404, detail="Fichier GLB introuvable.")
    headers = {"Content-Disposition": f'attachment; filename="{meta["filename"]}"'} if download else {}
    return FileResponse(glb_path, media_type="model/gltf-binary", headers=headers)


@app.get("/api/exports/{export_id}/zip")
def api_download_zip(export_id: str) -> Response:
    meta = _load_export_meta(export_id)
    try:
        zip_bytes = create_twinmotion_zip(EXPORTS_DIR, meta)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Fichier GLB introuvable.")
    zip_name = meta["filename"].replace(".glb", "_Twinmotion.zip")
    return Response(
        content=zip_bytes,
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{zip_name}"'},
    )


@app.delete("/api/exports/{export_id}")
def api_delete_export(export_id: str) -> dict[str, Any]:
    meta = _load_export_meta(export_id)
    delete_export_files(EXPORTS_DIR, meta)
    return {"deleted": export_id}


if STATIC_DIR.exists():
    assets_dir = STATIC_DIR / "assets"
    if assets_dir.exists():
        app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

    @app.get("/")
    def serve_index() -> FileResponse:
        return FileResponse(STATIC_DIR / "index.html", headers={"Cache-Control": "no-cache"})


if __name__ == "__main__":
    import uvicorn

    host = os.environ.get("HOST", "0.0.0.0")
    port = int(os.environ.get("PORT", "8000"))
    uvicorn.run("server:app", host=host, port=port, reload=False, log_level="info")
