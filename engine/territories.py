"""Définition des territoires couverts (France métropolitaine, massifs frontaliers & DROM-COM)."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Optional, Tuple


@dataclass(frozen=True)
class Territory:
    id: str
    name: str
    short_name: str
    code: str
    crs: str
    crs_short: str
    crs_label: str
    vertical_crs: str
    lidar_suffix: str
    bounds: Tuple[float, float, float, float]  # latMin, lonMin, latMax, lonMax
    idu_prefixes: Tuple[str, ...]
    is_island: bool
    has_borders: bool
    has_cadastre: bool

    def lidar_layer(self, kind: str) -> str:
        return f"IGNF_LIDAR-HD_{kind}_ELEVATION.ELEVATIONGRIDCOVERAGE.{self.lidar_suffix}"


TERRITORIES: Tuple[Territory, ...] = (
    Territory("metro", "France métropolitaine & Corse", "Métropole", "FR", "EPSG:2154", "Lambert-93", "RGF93 v1 / Lambert-93 (EPSG:2154)", "IGN69 / IGN78", "LAMB93", (40.5, -6.6, 52.1, 11.4), (), False, True, True),
    Territory("border", "Massifs frontaliers (+50 km · CH · IT · ES · AD · DE · BE · LU · NL · AT)", "Massifs frontaliers", "EU", "EPSG:2154", "Lambert-93", "RGF93 v1 / Lambert-93 (EPSG:2154)", "IGN69 / EGM", "LAMB93", (40.5, -6.6, 52.1, 11.4), (), False, True, False),
    Territory("reunion", "La Réunion", "La Réunion (974)", "974", "EPSG:2975", "RGR92 UTM 40S", "RGR92 / UTM zone 40S (EPSG:2975)", "IGN 1989", "RGR92UTM40S", (-21.55, 55.05, -20.75, 55.95), ("974",), True, False, True),
    Territory("guadeloupe", "Guadeloupe", "Guadeloupe (971)", "971", "EPSG:5490", "RGAF09 UTM 20N", "RGAF09 / UTM zone 20N (EPSG:5490)", "IGN 1988", "WGS84G", (15.70, -61.95, 16.65, -60.85), ("971",), True, False, True),
    Territory("martinique", "Martinique", "Martinique (972)", "972", "EPSG:5490", "RGAF09 UTM 20N", "RGAF09 / UTM zone 20N (EPSG:5490)", "IGN 1987", "WGS84G", (14.25, -61.35, 15.00, -60.65), ("972",), True, False, True),
    Territory("guyane", "Guyane", "Guyane (973)", "973", "EPSG:2972", "RGFG95 UTM 22N", "RGFG95 / UTM zone 22N (EPSG:2972)", "NGG 1977", "WGS84G", (1.45, -55.30, 6.55, -50.90), ("973",), False, True, True),
    Territory("mayotte", "Mayotte", "Mayotte (976)", "976", "EPSG:4471", "RGM04 UTM 38S", "RGM04 / UTM zone 38S (EPSG:4471)", "SHOM 1953", "WGS84G", (-13.15, 44.85, -12.50, 45.45), ("976",), True, False, True),
    Territory("saint_martin", "Saint-Martin", "Saint-Martin (978)", "978", "EPSG:5490", "RGAF09 UTM 20N", "RGAF09 / UTM zone 20N (EPSG:5490)", "IGN 1988", "WGS84G", (18.00, -63.22, 18.18, -62.94), ("978",), True, False, True),
    Territory("saint_barthelemy", "Saint-Barthélemy", "Saint-Barthélemy (977)", "977", "EPSG:5490", "RGAF09 UTM 20N", "RGAF09 / UTM zone 20N (EPSG:5490)", "IGN 1988", "WGS84G", (17.82, -62.98, 17.98, -62.72), ("977",), True, False, True),
    Territory("spm", "Saint-Pierre-et-Miquelon", "St-Pierre-et-Miquelon (975)", "975", "EPSG:4467", "RGSPM06 UTM 21N", "RGSPM06 / UTM zone 21N (EPSG:4467)", "DANGER 1950", "WGS84G", (46.60, -56.60, 47.25, -55.95), ("975",), True, False, False),
)

DEFAULT_TERRITORY = TERRITORIES[0]
_BY_ID = {t.id: t for t in TERRITORIES}
_BY_CRS = {t.crs: t for t in TERRITORIES}


def get_territory_by_id(tid: Optional[str]) -> Territory:
    return _BY_ID.get(tid or "", DEFAULT_TERRITORY)


def get_territory_by_crs(crs: Optional[str]) -> Territory:
    return _BY_CRS.get((crs or "").upper(), DEFAULT_TERRITORY)


def find_territory_by_latlon(lat: float, lon: float) -> Optional[Territory]:
    for t in TERRITORIES:
        if t.id == "border":
            continue
        la0, lo0, la1, lo1 = t.bounds
        if la0 <= lat <= la1 and lo0 <= lon <= lo1:
            return t
    return None


def get_territory_by_idu(idu: str) -> Territory:
    clean = idu.strip().upper()
    for t in TERRITORIES:
        if any(clean.startswith(p) for p in t.idu_prefixes):
            return t
    return DEFAULT_TERRITORY
