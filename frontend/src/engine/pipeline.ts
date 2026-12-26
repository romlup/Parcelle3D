/**
 * Orchestration du pipeline Parcelle3D v2 côté navigateur (Web Worker).
 * Produit un .glb strictement identique au moteur Python + les annexes ZIP
 * (heightmaps 16 bits, ortho HD, normal map, masques PNG).
 */

import JSZip from 'jszip';
import { DEFAULT_TERRITORY, findTerritoryByLatLon, getTerritoryById } from '../territories';
import type { BuildOptions, ExportLayer, ExportMeta, LandscapeItem, ParcelInfo } from '../types';
import { fillOrthoBorderCanvas } from './borderSources';
import { buildBuildings } from './buildings';
import { createCacheTracker } from './cache';
import {
  type BBox,
  geojsonToMultiPoly,
  type MultiPoly2,
  multiPolyArea,
  multiPolyBBox,
  multiPolyCentroid,
  polyUnion,
  projToWgs84,
} from './geo2d';
import {
  buildDioramaPlinth,
  buildGridMesh,
  buildParcelContourMesh,
  buildParcelSurfaceMesh,
  buildSplitCoreTerrain,
  GridSampler,
  MultiGridSampler,
  planDualGrid,
  stitchDualElevations,
} from './geometry';
import { GLBBuilder } from './glbWriter';
import {
  fetchBuildingsL93,
  fetchMnhLidar,
  fetchMnsWithFallback,
  fetchMntWithFallback,
  fetchOrthoCanvas,
  fetchRoadsL93,
  fetchWaterL93,
} from './ignClient';
import {
  buildHeightmap16BitPng,
  buildMasksPng,
  buildResidualNormalMapPng,
  buildTreeMarkerUnitMesh,
  canvasToJpegBytes,
  type DetectedTree,
  detectTreesFromMnh,
  generateProceduralFacadeTextures,
  harmonizeOuterOrtho,
  rasterizeBuildingMask,
} from './textures';

export type ProgressCb = (pct: number, msg: string) => void;

export interface PipelineOutput {
  meta: ExportMeta;
  glb: Uint8Array;
  assets: Record<string, Uint8Array>;
}

function slugify(text: string): string {
  const s = text.trim().replace(/\s+/g, '_').replace(/[^A-Za-z0-9_-]+/g, '');
  return s.slice(0, 48) || 'parcelle';
}

function randomHex(len: number): string {
  const bytes = new Uint8Array(Math.ceil(len / 2));
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, len);
}

function minMax(arr: Float32Array): [number, number] {
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (v < mn) mn = v;
    if (v > mx) mx = v;
  }
  return [mn, mx];
}

function median(vals: number[]): number {
  const s = vals.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m] : 0.5 * (s[m - 1] + s[m]);
}

function formatUtcNow(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

function signed(v: number): string {
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)}`;
}

export function twinmotionGuideText(meta: ExportMeta): string {
  const orig = meta.origin;
  const b = meta.buildings;
  const t = meta.terrain;
  const ls = meta.landscape || {};
  const trees = meta.trees || { enabled: false, count: 0, max_height_m: 0 };
  const masks = meta.masks || [];
  const vCrs = orig.vertical_crs || 'IGN69 / IGN78';
  const crsLabel = orig.crs_label || 'RGF93 v1 / Lambert-93 (EPSG:2154)';
  const projE = orig.proj_e ?? orig.lambert93_e;
  const projN = orig.proj_n ?? orig.lambert93_n;
  const z0Val = orig.z0_m ?? orig.z0_ign69_m;
  const territoryLine = orig.territory_name ? `\nTerritoire   : ${orig.territory_name}` : '';

  let hmBlock = '';
  if (ls.inner) {
    const hm = ls.inner;
    hmBlock += `  - Cœur HD : landscape_twinmotion/heightmap_coeur_hd_16bit.png (${hm.px}×${hm.px} px, PNG 16 bits)
      * Largeur X = ${hm.size_m.toFixed(2)} m | Profondeur Y = ${hm.size_m.toFixed(2)} m
      * Hauteur Z (dénivelé) = ${hm.z_span_m.toFixed(3)} m (de ${hm.z_min_m.toFixed(2)} à ${hm.z_max_m.toFixed(2)} m ${vCrs})
      * Décalage vertical par rapport à Y=0 du GLB : ${signed(hm.z_min_m - z0Val)} m (bas)
      * Texture assortie : landscape_twinmotion/ortho_coeur_hd.jpg`;
  }
  if (ls.outer) {
    const hm = ls.outer;
    hmBlock += `
  - Grand contexte : landscape_twinmotion/heightmap_contexte_16bit.png (${hm.px}×${hm.px} px, PNG 16 bits)
      * Largeur X = ${hm.size_m.toFixed(2)} m | Profondeur Y = ${hm.size_m.toFixed(2)} m
      * Hauteur Z (dénivelé) = ${hm.z_span_m.toFixed(3)} m (de ${hm.z_min_m.toFixed(2)} à ${hm.z_max_m.toFixed(2)} m ${vCrs})`;
  }

  return `====================================================================
PARCELLE 3D v2 (FRANCE + DROM-COM + FRONTIÈRES) — GUIDE TWINMOTION
====================================================================
Projet       : ${meta.title}${territoryLine}
Zone(s)      : ${meta.parcel_idus.join(', ')}
Commune      : ${meta.commune}
Surface      : ${Math.round(meta.parcel_area_m2)} m²
Généré le    : ${meta.created_at}
Fichier 3D   : ${meta.filename}

--------------------------------------------------------------------
1. IMPORT DU FICHIER .GLB (RECOMMANDÉ)
--------------------------------------------------------------------
1. Twinmotion -> panneau « Import » -> « + » -> onglet « Geometry ».
2. Sélectionnez \`${meta.filename}\`.
3. Options d'import :
   - Collapse        : « Keep hierarchy » (INDISPENSABLE pour garder les
                       calques indépendants et remplacer les arbres).
   - UVs             : Conserver les UVs par défaut.
   - Up Axis / Units : Auto (1 unité = 1 mètre, +X = Est, -Z = Nord).

--------------------------------------------------------------------
2. CALQUES DANS LE SCENE GRAPH
--------------------------------------------------------------------
- Terrain_Coeur_HD       : ${Math.round(t.inner_size_m)} × ${Math.round(t.inner_size_m)} m (pas ${t.inner_step_m.toFixed(2)} m) — ${t.inner_source}
                           Mode parcelle : ${meta.options.parcel_terrain_mode}
                           Normal map 50 cm intégrée : ${t.normal_map_embedded ? 'Oui' : 'Non (maillage déjà fin ou désactivé)'}
- Terrain_Parcelle       : Emprise cadastrale découpée sans fissure (masquable en 1 clic
                           pour poser ton propre terrain avec sous-sol / garage enterré)
- Terrain_Contexte       : ${t.outer_enabled ? `${Math.round(t.outer_size_m)} × ${Math.round(t.outer_size_m)} m (pas ${t.outer_step_m.toFixed(1)} m) — ${t.outer_source}` : 'Désactivé'}
- Batiments_Voisins      : ${b.count_neighbors} bâtiment(s) LOD2 (Toits + Rives + Murs Enduit/Pierre/Bois)
                           Débord de toit : ${meta.options.roof_overhang_m.toFixed(2)} m (arêtes mitoyennes préservées)
- Batiments_Parcelle     : ${b.count_on_parcel} bâtiment(s) sur ta parcelle (masquables en 1 clic)
- Batiments_Lointains    : ${b.count_distant ?? 0} bâtiment(s) LOD1 dans la couronne (${Math.round(meta.options.distant_radius_m)} m)
- Arbres_Reperes         : ${trees.count} nœud(s) individuels (MNH LiDAR HD)
- Parcelle_Contour       : Ruban 3D délimitant la parcelle
- Parcelle_Surface       : Nappe translucide sur l'emprise cadastrale

--------------------------------------------------------------------
3. TRANSFORMER LES ARBRES REPÈRES EN VRAIS SAPINS (REPLACE OBJECT)
--------------------------------------------------------------------
Chaque arbre sous \`Arbres_Reperes\` est un nœud distinct, pivot au pied,
déjà mis à l'échelle de sa vraie hauteur LiDAR HD :
1. Dans le Scene Graph, déplie \`Arbres_Reperes\` et sélectionne ses enfants.
2. Clic droit -> « Replace object ».
3. Glisse 2 à 3 essences (épicéa, mélèze, pin) depuis la bibliothèque
   Twinmotion, puis clique sur « Start replacement ».

--------------------------------------------------------------------
4. OPTION LANDSCAPE SCULPTABLE (HEIGHTMAP 16 BITS)
--------------------------------------------------------------------
Si tu veux sculpter le terrain ou peindre herbe/neige/roche dans Twinmotion :
Import -> « + » -> onglet « Landscape » -> importe :
${hmBlock}

--------------------------------------------------------------------
5. MASQUES PNG INCLUS (masques_twinmotion/)
--------------------------------------------------------------------
${masks.length > 0 ? masks.join(', ') : 'Aucun masque demandé.'}
Tous alignés exactement sur \`ortho_coeur_hd.jpg\` (${Math.round(t.inner_size_m)} × ${Math.round(t.inner_size_m)} m).
\`masque_canopee.png\` encode la hauteur MNH hors bâti (0 = sol, 255 = 30 m).

--------------------------------------------------------------------
6. CALAGE GÉOGRAPHIQUE & SOLEIL TWINMOTION
--------------------------------------------------------------------
Soleil Twinmotion (Ambience -> Location) :
  ${orig.lat.toFixed(6)}, ${orig.lon.toFixed(6)}

Calage géomètre / CAO (${crsLabel} / ${vCrs}) :
  - Est  (X = 0)  : ${projE.toFixed(3)} m
  - Nord (Z = 0)  : ${projN.toFixed(3)} m
  - Alt. (Y = 0)  : ${z0Val.toFixed(2)} m ${vCrs} (${orig.relative_altitude ? 'relative' : 'absolue'})
  - Parcelle      : min ${orig.parcel_z_min_m.toFixed(1)} m / méd. ${orig.parcel_z_med_m.toFixed(1)} m / max ${orig.parcel_z_max_m.toFixed(1)} m
  - Exagération   : ${meta.options.exaggeration.toFixed(2)}×

--------------------------------------------------------------------
7. SOURCES & LICENCES (OBLIGATOIRE SI PUBLICATION)
--------------------------------------------------------------------
© IGN — Géoplateforme (LiDAR HD MNT/MNS/MNH, RGE ALTI®, BD ORTHO® HR,
BD TOPO®, Parcellaire Express) — Licence Ouverte 2.0 (Etalab).${
    (t.border_sources || []).length > 0
      ? `\nDonnées transfrontalières utilisées : ${(t.border_sources || []).join(', ')}.` +
        ((t.border_sources || []).some((s) => s.includes('Mapterhorn'))
          ? '\n© Mapterhorn — données ouvertes agrégées (https://mapterhorn.com/attribution).'
          : '') +
        ((t.border_sources || []).some((s) => s.includes('PNOA'))
          ? '\n© Instituto Geográfico Nacional de España — PNOA (CC BY 4.0).'
          : '') +
        ((t.border_sources || []).some((s) => s.includes('Esri'))
          ? '\n© Esri, Maxar, Earthstar Geographics — soumis aux CGU Esri (usage commercial non garanti).'
          : '')
      : ''
  }
`;
}

export async function runBuildPipeline(
  parcels: ParcelInfo[],
  options: BuildOptions,
  progress?: ProgressCb
): Promise<PipelineOutput> {
  const tStart = performance.now();
  const tracker = createCacheTracker();
  const report = (pct: number, msg: string) => progress?.(pct, msg);

  if (parcels.length === 0) throw new Error('Aucune parcelle ou zone sélectionnée.');
  const leadParcel = parcels[0];
  const territory = leadParcel.territory_id
    ? getTerritoryById(leadParcel.territory_id)
    : (findTerritoryByLatLon(leadParcel.centroid_wgs84[1], leadParcel.centroid_wgs84[0]) ?? DEFAULT_TERRITORY);
  if (parcels.some((p) => (p.crs || territory.crs) !== territory.crs)) {
    throw new Error('Impossible de regrouper des parcelles issues de projections / territoires différents.');
  }
  report(5, `Préparation de l'emprise (${territory.shortName} · ${territory.crs})…`);

  const geoms: MultiPoly2[] = [];
  let totalArea = 0;
  for (const p of parcels) {
    const mp = geojsonToMultiPoly(p.geometry_l93, 0.01);
    if (mp.length === 0) continue;
    geoms.push(mp);
    totalArea += Number(p.contenance) || multiPolyArea(mp);
  }
  const parcelUnion = polyUnion(geoms, 0.01);
  if (parcelUnion.length === 0) throw new Error('Géométrie de parcelle invalide.');

  const [pminx, pminy, pmaxx, pmaxy] = multiPolyBBox(parcelUnion);
  const parcelSpan = Math.max(pmaxx - pminx, pmaxy - pminy);
  const [e0, n0] = multiPolyCentroid(parcelUnion);
  const [lon0, lat0] = projToWgs84(e0, n0, territory.crs);

  const minNeededInner = Math.min(1150, Math.max(150, parcelSpan + 60));
  const innerReq = Math.max(options.inner_size_m, minNeededInner);
  let outerReq = options.outer_size_m;
  if (options.outer_enabled && outerReq < innerReq * 1.8) {
    outerReq = Math.min(20000, innerReq * 2.5);
  }

  const spec = planDualGrid(e0, n0, innerReq, options.inner_step_m, options.outer_enabled, outerReq);
  const [ie0, in0, ie1, in1] = spec.innerBbox;
  const innerPx = spec.innerN + 1;
  const outerPx = spec.outerN + 1;
  const orthoInnerPx = Math.max(512, Math.min(6144, Math.round(options.ortho_px)));
  const orthoOuterPx = spec.outerEnabled && spec.outerSize > 10000 && orthoInnerPx >= 2048 ? 3072 : Math.min(2048, orthoInnerPx);

  const needBuildings = options.buildings_mode === 'lod2' || options.buildings_mode === 'lod1';
  const needMns = options.buildings_mode === 'lod2';
  const needMnh = Boolean(options.include_trees || options.export_masks);
  const needDistant = Boolean(spec.outerEnabled && needBuildings && options.distant_buildings);
  const needHiMnt = Boolean(options.normal_map && spec.innerStep >= 0.72);

  const bPad = spec.outerEnabled ? 28 : 0;
  const mnsBbox: BBox = [ie0 - bPad, in0 - bPad, ie1 + bPad, in1 + bPad];
  const mnsSpan = mnsBbox[2] - mnsBbox[0];
  const mnsStep = Math.max(0.5, mnsSpan / 1200);
  const mnsDim = Math.max(128, Math.round(mnsSpan / mnsStep));
  const hiMntDim = Math.max(256, Math.min(1024, Math.round(spec.innerSize / 0.5)));
  const mnhDim = Math.max(256, Math.min(1024, Math.round(spec.innerSize / 0.5)));
  const distR = spec.outerEnabled ? Math.max(400, Math.min(spec.outerSize * 0.49, options.distant_radius_m)) : 0;
  const distBbox: BBox = [e0 - distR, n0 - distR, e0 + distR, n0 + distR];

  report(12, 'Récupération parallèle IGN (cache navigateur actif)…');

  const useEsriBorder = Boolean(options.border_imagery_esri);
  const borderSourcesSet = new Set<string>();
  const isBorderMode = territory.id === 'border';

  const pMntIn = fetchMntWithFallback(spec.innerWmsBbox, innerPx, innerPx, true, tracker, territory, true);
  const pMntOut = spec.outerEnabled
    ? fetchMntWithFallback(spec.outerWmsBbox, outerPx, outerPx, false, tracker, territory, true)
    : Promise.resolve(null);

  // En mode Massifs frontaliers, on attend d'abord le MNT cœur pour éviter de lancer
  // 6 grosses requêtes IGN (MNS/MNH/WFS/HR.ORTHO) sur une zone 100 % hors-France (ex. Zermatt).
  let pMntHi: Promise<Awaited<ReturnType<typeof fetchMntWithFallback>> | null> = Promise.resolve(null);
  let pOrthoIn: Promise<OffscreenCanvas | null> = Promise.resolve(null);
  let pOrthoOut: Promise<OffscreenCanvas | null> = Promise.resolve(null);
  let pMns: ReturnType<typeof fetchMnsWithFallback> = Promise.resolve({ grid: null, valid: null, source: isBorderMode ? 'Hors couverture IGN' : 'Désactivé' });
  let pMnh: ReturnType<typeof fetchMnhLidar> = Promise.resolve({ grid: null, valid: null });
  let pBats: ReturnType<typeof fetchBuildingsL93> = Promise.resolve([]);
  let pBatsDist: ReturnType<typeof fetchBuildingsL93> = Promise.resolve([]);
  let pRoads: ReturnType<typeof fetchRoadsL93> = Promise.resolve([]);
  let pWater: ReturnType<typeof fetchWaterL93> = Promise.resolve([]);

  if (!isBorderMode) {
    if (needHiMnt) pMntHi = fetchMntWithFallback(spec.innerBbox, hiMntDim, hiMntDim, true, tracker, territory, false).catch(() => null);
    pOrthoIn = fetchOrthoCanvas(spec.innerBbox, orthoInnerPx, tracker, territory.crs);
    if (spec.outerEnabled) pOrthoOut = fetchOrthoCanvas(spec.outerBbox, orthoOuterPx, tracker, territory.crs);
    if (needMns) pMns = fetchMnsWithFallback(mnsBbox, mnsDim, mnsDim, tracker, territory);
    if (needMnh) pMnh = fetchMnhLidar(spec.innerBbox, mnhDim, mnhDim, tracker, territory);
    if (needBuildings) pBats = fetchBuildingsL93([ie0 - bPad - 10, in0 - bPad - 10, ie1 + bPad + 10, in1 + bPad + 10], 1500, tracker, territory.crs);
    if (needDistant) pBatsDist = fetchBuildingsL93(distBbox, 2500, tracker, territory.crs);
    if (options.export_masks) {
      pRoads = fetchRoadsL93(spec.innerBbox, 1200, tracker, territory.crs);
      pWater = fetchWaterL93(spec.innerBbox, 800, tracker, territory.crs);
    }
  }

  const { grid: mntInner, source: innerSource, lidarRatio, ignValid: ignValidIn, ignValidRatio: ignRatioIn, borderSource: bSrcIn } = await pMntIn;
  if (bSrcIn) borderSourcesSet.add(bSrcIn);
  if (isBorderMode && ignRatioIn >= 0.01) {
    if (needHiMnt && lidarRatio > 0) pMntHi = fetchMntWithFallback(spec.innerBbox, hiMntDim, hiMntDim, true, tracker, territory, false).catch(() => null);
    if (needBuildings) pBats = fetchBuildingsL93([ie0 - bPad - 10, in0 - bPad - 10, ie1 + bPad + 10, in1 + bPad + 10], 1500, tracker, territory.crs).catch(() => []);
    if (needMns) pMns = fetchMnsWithFallback(mnsBbox, mnsDim, mnsDim, tracker, territory);
    if (needMnh && lidarRatio > 0) pMnh = fetchMnhLidar(spec.innerBbox, mnhDim, mnhDim, tracker, territory);
    if (needDistant) pBatsDist = fetchBuildingsL93(distBbox, 2500, tracker, territory.crs).catch(() => []);
  }
  report(28, `MNT cœur reçu (${innerSource})…`);

  const hiRes = await pMntHi;
  const mntHi = hiRes && hiRes.lidarRatio >= 0.25 ? hiRes.grid : null;

  let orthoInnerCanvas: OffscreenCanvas;
  if (territory.hasBorders && !territory.isIsland && ignRatioIn < 0.01) {
    orthoInnerCanvas = new OffscreenCanvas(orthoInnerPx, orthoInnerPx);
    report(36, `Imagerie frontalière cœur ${orthoInnerPx} px…`);
    const bf = await fillOrthoBorderCanvas(orthoInnerCanvas, spec.innerBbox, territory.crs, useEsriBorder, ignValidIn, innerPx, innerPx, tracker, true);
    orthoInnerCanvas = bf.canvas;
    for (const s of bf.sources) borderSourcesSet.add(s);
  } else {
    orthoInnerCanvas = (await pOrthoIn) ?? (await fetchOrthoCanvas(spec.innerBbox, orthoInnerPx, tracker, territory.crs));
    if (territory.hasBorders && !territory.isIsland) {
      const bf = await fillOrthoBorderCanvas(orthoInnerCanvas, spec.innerBbox, territory.crs, useEsriBorder, ignValidIn, innerPx, innerPx, tracker, false);
      orthoInnerCanvas = bf.canvas;
      for (const s of bf.sources) borderSourcesSet.add(s);
    }
  }
  report(40, `Imagerie cœur ${orthoInnerPx} px prête…`);

  let mntOuter: Float32Array | null = null;
  let outerSource = '';
  let orthoOuterCanvas: OffscreenCanvas | null = null;
  if (spec.outerEnabled) {
    const outRes = await pMntOut;
    if (outRes) {
      mntOuter = outRes.grid;
      outerSource = outRes.source;
      if (outRes.borderSource) borderSourcesSet.add(outRes.borderSource);
      if (territory.hasBorders && !territory.isIsland && outRes.ignValidRatio < 0.01) {
        orthoOuterCanvas = new OffscreenCanvas(orthoOuterPx, orthoOuterPx);
        report(45, `Imagerie frontalière contexte ${orthoOuterPx} px…`);
        const bf = await fillOrthoBorderCanvas(orthoOuterCanvas, spec.outerBbox, territory.crs, useEsriBorder, outRes.ignValid, outerPx, outerPx, tracker, true);
        orthoOuterCanvas = bf.canvas;
        for (const s of bf.sources) borderSourcesSet.add(s);
      } else {
        orthoOuterCanvas = (await pOrthoOut) ?? (await fetchOrthoCanvas(spec.outerBbox, orthoOuterPx, tracker, territory.crs));
        if (territory.hasBorders && !territory.isIsland) {
          report(45, 'Vérification continuité imagerie transfrontalière…');
          const bf = await fillOrthoBorderCanvas(orthoOuterCanvas, spec.outerBbox, territory.crs, useEsriBorder, outRes.ignValid, outerPx, outerPx, tracker, false);
          orthoOuterCanvas = bf.canvas;
          for (const s of bf.sources) borderSourcesSet.add(s);
        }
      }
    }
    if (orthoOuterCanvas && options.harmonize_ortho) {
      report(48, 'Harmonisation colorimétrique cœur ↔ contexte…');
      harmonizeOuterOrtho(orthoInnerCanvas, orthoOuterCanvas, spec.innerBbox, spec.outerBbox);
    }
  }

  const [mnsRes, mnhRes, batFeatures, distFeatures, roadsFeatures, waterFeatures] = await Promise.all([
    pMns, pMnh, pBats, pBatsDist, pRoads, pWater,
  ]);
  report(56, `Flux IGN chargés (cache : ${tracker.hits}/${tracker.total} hits)…`);

  // Couture terrain double zone
  report(60, 'Couture terrain double zone & découpe parcelle…');
  if (spec.outerEnabled && mntOuter) {
    stitchDualElevations(spec, mntInner, mntOuter);
  }

  const innerSampler = new GridSampler(mntInner, innerPx, innerPx, ie0, in1, spec.innerStep, true);
  const outerSampler = spec.outerEnabled && mntOuter
    ? new GridSampler(mntOuter, outerPx, outerPx, spec.outerBbox[0], spec.outerBbox[3], spec.outerStep, true)
    : null;
  const multiSampler = new MultiGridSampler(innerSampler, outerSampler);

  const pZs: number[] = [];
  for (let iy = 0; iy < 12; iy++) {
    const py = pminy + (iy / 11) * (pmaxy - pminy);
    for (let ix = 0; ix < 12; ix++) {
      const px = pminx + (ix / 11) * (pmaxx - pminx);
      pZs.push(innerSampler.sampleScalar(px, py));
    }
  }
  const parcelZMin = Math.min(...pZs);
  const parcelZMed = median(pZs);
  const parcelZMax = Math.max(...pZs);
  const z0 = options.relative_altitude ? Math.round(parcelZMed * 10) / 10 : 0;
  const exag = Math.max(0.5, Math.min(3, options.exaggeration));
  const padZActual = options.parcel_terrain_mode === 'flatten'
    ? (options.parcel_pad_z_m != null ? options.parcel_pad_z_m : Math.round(parcelZMed * 100) / 100)
    : null;

  let normalMapBytes: Uint8Array | null = null;
  if (mntHi && options.normal_map && lidarRatio >= 0.25) {
    report(64, 'Calcul de la normal map résiduelle LiDAR HD 50 cm…');
    normalMapBytes = buildResidualNormalMapPng(mntHi, hiMntDim, hiMntDim, mntInner, innerPx, innerPx, spec.innerSize / hiMntDim, exag, 1024);
  }

  const useTangents = normalMapBytes !== null;
  const { outer: innerMesh, parcel: parcelTerrainMesh } = buildSplitCoreTerrain(
    mntInner, innerPx, innerPx, spec.innerBbox, parcelUnion,
    options.parcel_terrain_mode, padZActual, e0, n0, z0, exag, useTangents
  );

  const outerMesh = spec.outerEnabled && mntOuter
    ? buildGridMesh(mntOuter, outerPx, outerPx, spec.outerBbox, e0, n0, z0, exag, [spec.marginOuter, spec.marginOuter + spec.innerCellsOuter], false)
    : null;

  const plinthMesh = options.diorama_plinth
    ? (spec.outerEnabled && mntOuter
        ? buildDioramaPlinth(mntOuter, outerPx, outerPx, spec.outerBbox, e0, n0, z0, exag)
        : buildDioramaPlinth(mntInner, innerPx, innerPx, spec.innerBbox, e0, n0, z0, exag))
    : null;

  const sampleIn = (e: number, n: number) => innerSampler.sampleScalar(e, n);
  const contourMesh = options.show_parcel_markers
    ? buildParcelContourMesh(parcelUnion, sampleIn, e0, n0, z0, exag, padZActual)
    : null;
  const surfaceMesh = options.show_parcel_markers
    ? buildParcelSurfaceMesh(parcelUnion, sampleIn, e0, n0, z0, exag, spec.innerBbox, padZActual)
    : null;

  let batRes = null;
  if (needBuildings && (batFeatures.length > 0 || distFeatures.length > 0)) {
    report(72, `Reconstruction ${options.buildings_mode.toUpperCase()} (RANSAC multi-plans + débords)…`);
    batRes = buildBuildings({
      featuresL93: batFeatures,
      parcelMp: parcelUnion,
      innerBbox: spec.innerBbox,
      outerEnabled: spec.outerEnabled,
      outerBbox: spec.outerBbox,
      mntSampler: multiSampler,
      mnsGrid: mnsRes.grid,
      mnsValid: mnsRes.valid,
      mnsW: mnsDim,
      mnsH: mnsDim,
      mnsBbox,
      orthoBbox: spec.innerBbox,
      e0, n0, z0, exag,
      lodMode: options.buildings_mode,
      buildingsStyle: options.buildings_style,
      parcelBuildingsMode: options.parcel_buildings,
      roofOverhangM: options.roof_overhang_m,
      distantFeaturesL93: needDistant ? distFeatures : undefined,
      distantRadiusM: distR,
    });
  }

  let mnhClean: Float32Array | null = null;
  if (needMnh && mnhRes.grid && mnhRes.valid) {
    mnhClean = new Float32Array(mnhDim * mnhDim);
    for (let i = 0; i < mnhClean.length; i++) mnhClean[i] = mnhRes.valid[i] ? mnhRes.grid[i] : 0;
    if (batRes && batRes.coreGeoms.length > 0) {
      const bmask = rasterizeBuildingMask(batRes.coreGeoms, spec.innerBbox, mnhDim, mnhDim, 2.0);
      for (let i = 0; i < mnhClean.length; i++) if (bmask[i]) mnhClean[i] = 0;
    }
  }

  let treesList: DetectedTree[] = [];
  if (options.include_trees && mnhClean) {
    report(80, 'Détection des arbres individuels (MNH LiDAR HD)…');
    treesList = detectTreesFromMnh(mnhClean, mnhDim, mnhDim, spec.innerBbox, sampleIn);
  }

  report(84, 'Encodage des textures, heightmaps 16 bits et masques…');
  const orthoInnerBytes = await canvasToJpegBytes(orthoInnerCanvas, orthoInnerPx <= 3072 ? 0.88 : 0.84);
  const orthoOuterBytes = orthoOuterCanvas ? await canvasToJpegBytes(orthoOuterCanvas, 0.84) : null;

  const firstP = parcels[0];
  const commune = firstP.nom_com || 'Secteur';
  const labels = parcels.map((p) => p.label || p.idu || '');
  const title = `${commune} — ${labels.slice(0, 3).join(', ')}${labels.length > 3 ? ` (+${labels.length - 3})` : ''}`;
  const jobId = randomHex(10);
  const slug = slugify(`Parcelle3D_${commune}_${labels[0]}`);
  const filename = `${slug}_${jobId}.glb`;
  const createdAt = formatUtcNow();

  const assets: Record<string, Uint8Array> = {};
  const hmIn = mntHi
    ? buildHeightmap16BitPng(mntHi, hiMntDim, hiMntDim, 1009)
    : buildHeightmap16BitPng(mntInner, innerPx, innerPx, 1009);
  assets['heightmap_coeur_hd_16bit.png'] = hmIn.bytes;
  assets['ortho_coeur_hd.jpg'] = orthoInnerBytes;
  if (normalMapBytes) assets['normal_coeur_hd.png'] = normalMapBytes;

  const landscapeInfo: { inner?: LandscapeItem; outer?: LandscapeItem } = {
    inner: {
      file: 'landscape_twinmotion/heightmap_coeur_hd_16bit.png',
      px: 1009,
      size_m: Math.round(spec.innerSize * 100) / 100,
      z_min_m: hmIn.zMin,
      z_max_m: hmIn.zMax,
      z_span_m: Math.round((hmIn.zMax - hmIn.zMin) * 1000) / 1000,
    },
  };
  if (spec.outerEnabled && mntOuter) {
    const hmOut = buildHeightmap16BitPng(mntOuter, outerPx, outerPx, 1009);
    assets['heightmap_contexte_16bit.png'] = hmOut.bytes;
    landscapeInfo.outer = {
      file: 'landscape_twinmotion/heightmap_contexte_16bit.png',
      px: 1009,
      size_m: Math.round(spec.outerSize * 100) / 100,
      z_min_m: hmOut.zMin,
      z_max_m: hmOut.zMax,
      z_span_m: Math.round((hmOut.zMax - hmOut.zMin) * 1000) / 1000,
    };
  }

  const maskNames: string[] = [];
  if (options.export_masks) {
    const masks = buildMasksPng(spec.innerBbox, parcelUnion, roadsFeatures, waterFeatures, mnhClean, mnhDim, mnhDim, 1024);
    for (const [mname, mbytes] of Object.entries(masks)) {
      assets[`masques/${mname}`] = mbytes;
      maskNames.push(mname);
    }
  }

  report(92, 'Assemblage du fichier GLB Twinmotion…');
  const e0r = Math.round(e0 * 1000) / 1000;
  const n0r = Math.round(n0 * 1000) / 1000;
  const extras = {
    version: '2.0',
    territory_id: territory.id,
    territory_name: territory.name,
    crs: territory.crsLabel,
    vertical_crs: territory.verticalCrs,
    origin_proj_e: e0r,
    origin_proj_n: n0r,
    origin_z0_m: z0,
    origin_lambert93_e: e0r,
    origin_lambert93_n: n0r,
    origin_z0_ign69_m: z0,
    origin_lon: Math.round(lon0 * 1e6) / 1e6,
    origin_lat: Math.round(lat0 * 1e6) / 1e6,
    exaggeration: exag,
    parcel_idus: parcels.map((p) => p.idu),
    commune,
    landscape: landscapeInfo,
  };
  const builder = new GLBBuilder(slugify(`${commune}_${labels[0]}`), extras);

  const texInner = builder.addTexture(orthoInnerBytes, 'image/jpeg', 'Tex_BD_ORTHO_Coeur_HD', true);
  const texNormal = normalMapBytes ? builder.addTexture(normalMapBytes, 'image/png', 'Tex_Normal_LiDAR_HD_50cm', true) : null;
  const texOuter = orthoOuterBytes ? builder.addTexture(orthoOuterBytes, 'image/jpeg', 'Tex_BD_ORTHO_Contexte', true) : null;

  const matTerrainIn = builder.addMaterial({
    name: 'Mat_Terrain_Coeur_HD', roughness: 0.94, textureIdx: texInner,
    normalTextureIdx: texNormal, normalScale: 1, doubleSided: true,
  });
  const matTerrainParcel = builder.addMaterial({
    name: 'Mat_Terrain_Parcelle', roughness: 0.94, textureIdx: texInner,
    normalTextureIdx: padZActual !== null ? null : texNormal, normalScale: 1, doubleSided: true,
  });
  const matTerrainOut = texOuter !== null
    ? builder.addMaterial({ name: 'Mat_Terrain_Contexte', roughness: 0.96, textureIdx: texOuter, doubleSided: true })
    : null;
  const matPlinth = builder.addMaterial({ name: 'Mat_Socle_Diorama', baseColor: [0.06, 0.07, 0.085, 1], roughness: 0.88 });

  const style = options.buildings_style;
  let matRoof: number, matFascia: number;
  let matWEnduit: number, matWPierre: number, matWBois: number;
  let matWpEnduit: number, matWpPierre: number, matWpBois: number;
  if (style === 'maquette') {
    matRoof = builder.addMaterial({ name: 'Mat_Batiments_Toits', baseColor: [0.72, 0.72, 0.71, 1], roughness: 0.82 });
    matFascia = builder.addMaterial({ name: 'Mat_Toits_Rives', baseColor: [0.55, 0.54, 0.52, 1], roughness: 0.86 });
    matWEnduit = builder.addMaterial({ name: 'Mat_Murs_Enduit', baseColor: [0.82, 0.81, 0.79, 1], roughness: 0.88 });
    matWPierre = builder.addMaterial({ name: 'Mat_Murs_Pierre', baseColor: [0.68, 0.67, 0.65, 1], roughness: 0.92 });
    matWBois = builder.addMaterial({ name: 'Mat_Murs_Bois', baseColor: [0.74, 0.7, 0.65, 1], roughness: 0.88 });
    matWpEnduit = matWEnduit; matWpPierre = matWPierre; matWpBois = matWBois;
  } else {
    matRoof = builder.addMaterial({ name: 'Mat_Batiments_Toits', baseColor: [1, 1, 1, 1], roughness: 0.82, textureIdx: texInner });
    matFascia = builder.addMaterial({ name: 'Mat_Toits_Rives', baseColor: [0.14, 0.09, 0.05, 1], roughness: 0.86 });
    matWpEnduit = builder.addMaterial({ name: 'Mat_Murs_Enduit', baseColor: [0.74, 0.7, 0.63, 1], roughness: 0.88 });
    matWpPierre = builder.addMaterial({ name: 'Mat_Murs_Pierre', baseColor: [0.38, 0.36, 0.33, 1], roughness: 0.92 });
    matWpBois = builder.addMaterial({ name: 'Mat_Murs_Bois', baseColor: [0.28, 0.16, 0.08, 1], roughness: 0.86 });
    if (style === 'procedural') {
      const procTex = await generateProceduralFacadeTextures();
      const tEnd = builder.addTexture(procTex.enduit, 'image/jpeg', 'Tex_Facade_Enduit', false);
      const tPie = builder.addTexture(procTex.pierre, 'image/jpeg', 'Tex_Facade_Pierre', false);
      const tBoi = builder.addTexture(procTex.bois, 'image/jpeg', 'Tex_Facade_Bois', false);
      matWEnduit = builder.addMaterial({ name: 'Mat_Facades_Enduit', baseColor: [1, 1, 1, 1], roughness: 0.82, textureIdx: tEnd });
      matWPierre = builder.addMaterial({ name: 'Mat_Facades_Pierre', baseColor: [1, 1, 1, 1], roughness: 0.86, textureIdx: tPie });
      matWBois = builder.addMaterial({ name: 'Mat_Facades_Bois', baseColor: [1, 1, 1, 1], roughness: 0.84, textureIdx: tBoi });
    } else {
      matWEnduit = matWpEnduit; matWPierre = matWpPierre; matWBois = matWpBois;
    }
  }

  const matParcelBatRoof = builder.addMaterial({
    name: 'Mat_Bati_Parcelle_Toits', baseColor: [0.95, 0.78, 0.66, 1], roughness: 0.8,
    textureIdx: style === 'maquette' ? null : texInner,
  });
  const matParcelBatWall = builder.addMaterial({ name: 'Mat_Bati_Parcelle_Murs', baseColor: [0.85, 0.42, 0.18, 1], roughness: 0.84 });
  const matDistRoof = builder.addMaterial({
    name: 'Mat_Bati_Lointains_Toits', baseColor: [0.95, 0.95, 0.95, 1], roughness: 0.88,
    textureIdx: style === 'maquette' ? null : texOuter,
  });
  const matDistWall = builder.addMaterial({ name: 'Mat_Bati_Lointains_Murs', baseColor: [0.68, 0.65, 0.6, 1], roughness: 0.92 });
  const matTree = builder.addMaterial({ name: 'Mat_Arbres_Reperes', baseColor: [0.09, 0.24, 0.12, 1], roughness: 0.88 });
  const matContour = builder.addMaterial({ name: 'Mat_Parcelle_Contour', baseColor: [0.96, 0.28, 0.04, 1], roughness: 0.55, emissive: [0.18, 0.04, 0] });
  const matSurface = builder.addMaterial({ name: 'Mat_Parcelle_Surface', baseColor: [0.98, 0.4, 0.06, 0.24], roughness: 0.9, doubleSided: true, alphaMode: 'BLEND' });

  const layers: ExportLayer[] = [];

  const mIn = builder.addMesh('Terrain_Coeur_HD', [[innerMesh, matTerrainIn]]);
  if (mIn !== null) {
    builder.addNode({ name: 'Terrain_Coeur_HD', meshIdx: mIn });
    layers.push({ name: 'Terrain_Coeur_HD', label: 'Terrain cœur HD', triangles: innerMesh.triangleCount });
  }
  if (parcelTerrainMesh) {
    const mp = builder.addMesh('Terrain_Parcelle', [[parcelTerrainMesh, matTerrainParcel]]);
    if (mp !== null) {
      builder.addNode({ name: 'Terrain_Parcelle', meshIdx: mp });
      layers.push({
        name: 'Terrain_Parcelle',
        label: padZActual !== null ? `Terrain parcelle (plat ${padZActual.toFixed(1)} m)` : 'Terrain parcelle',
        triangles: parcelTerrainMesh.triangleCount,
      });
    }
  }
  if (outerMesh && matTerrainOut !== null) {
    const mOut = builder.addMesh('Terrain_Contexte', [[outerMesh, matTerrainOut]]);
    if (mOut !== null) {
      builder.addNode({ name: 'Terrain_Contexte', meshIdx: mOut });
      layers.push({ name: 'Terrain_Contexte', label: 'Grand contexte montagne', triangles: outerMesh.triangleCount });
    }
  }
  if (plinthMesh) {
    const mPl = builder.addMesh('Socle_Diorama', [[plinthMesh, matPlinth]]);
    if (mPl !== null) {
      builder.addNode({ name: 'Socle_Diorama', meshIdx: mPl });
      layers.push({ name: 'Socle_Diorama', label: 'Socle diorama', triangles: plinthMesh.triangleCount });
    }
  }

  if (batRes) {
    const nChildren: number[] = [];
    let nTris = 0;
    if (batRes.neighborsRoofs) {
      const mr = builder.addMesh('Batiments_Voisins_Toits', [[batRes.neighborsRoofs, matRoof]]);
      if (mr !== null) { nChildren.push(builder.addNode({ name: 'Batiments_Voisins_Toits', meshIdx: mr, root: false })); nTris += batRes.neighborsRoofs.triangleCount; }
    }
    if (batRes.neighborsFascia) {
      const mf = builder.addMesh('Batiments_Voisins_Rives', [[batRes.neighborsFascia, matFascia]]);
      if (mf !== null) { nChildren.push(builder.addNode({ name: 'Batiments_Voisins_Rives', meshIdx: mf, root: false })); nTris += batRes.neighborsFascia.triangleCount; }
    }
    const wPrims: [typeof batRes.neighborsRoofs, number][] = [];
    for (const [k, mw] of [['enduit', matWEnduit], ['pierre', matWPierre], ['bois', matWBois]] as const) {
      const wm = batRes.neighborsWalls[k];
      if (wm) { wPrims.push([wm, mw]); nTris += wm.triangleCount; }
    }
    for (const [k, mw] of [['enduit', matWpEnduit], ['pierre', matWpPierre], ['bois', matWpBois]] as const) {
      const wm = batRes.neighborsWallsPlain[k];
      if (wm) { wPrims.push([wm, mw]); nTris += wm.triangleCount; }
    }
    if (wPrims.length > 0) {
      const mw = builder.addMesh('Batiments_Voisins_Murs', wPrims);
      if (mw !== null) nChildren.push(builder.addNode({ name: 'Batiments_Voisins_Murs', meshIdx: mw, root: false }));
    }
    if (nChildren.length > 0) {
      builder.addNode({ name: 'Batiments_Voisins', children: nChildren });
      layers.push({ name: 'Batiments_Voisins', label: `Bâtiments voisins (${batRes.countTotal - batRes.countOnParcel})`, triangles: nTris });
    }

    const pChildren: number[] = [];
    let pTris = 0;
    if (batRes.parcelRoofs) {
      const mpr = builder.addMesh('Batiments_Parcelle_Toits', [[batRes.parcelRoofs, matParcelBatRoof]]);
      if (mpr !== null) { pChildren.push(builder.addNode({ name: 'Batiments_Parcelle_Toits', meshIdx: mpr, root: false })); pTris += batRes.parcelRoofs.triangleCount; }
    }
    if (batRes.parcelFascia) {
      const mpf = builder.addMesh('Batiments_Parcelle_Rives', [[batRes.parcelFascia, matFascia]]);
      if (mpf !== null) { pChildren.push(builder.addNode({ name: 'Batiments_Parcelle_Rives', meshIdx: mpf, root: false })); pTris += batRes.parcelFascia.triangleCount; }
    }
    if (batRes.parcelWalls) {
      const mpw = builder.addMesh('Batiments_Parcelle_Murs', [[batRes.parcelWalls, matParcelBatWall]]);
      if (mpw !== null) { pChildren.push(builder.addNode({ name: 'Batiments_Parcelle_Murs', meshIdx: mpw, root: false })); pTris += batRes.parcelWalls.triangleCount; }
    }
    if (pChildren.length > 0) {
      builder.addNode({ name: 'Batiments_Parcelle', children: pChildren });
      layers.push({ name: 'Batiments_Parcelle', label: `Bâtiments sur parcelle (${batRes.countOnParcel})`, triangles: pTris });
    }

    if (batRes.distantRoofs || batRes.distantWalls) {
      const dChildren: number[] = [];
      let dTris = 0;
      if (batRes.distantRoofs) {
        const mdr = builder.addMesh('Batiments_Lointains_Toits', [[batRes.distantRoofs, matDistRoof]]);
        if (mdr !== null) { dChildren.push(builder.addNode({ name: 'Batiments_Lointains_Toits', meshIdx: mdr, root: false })); dTris += batRes.distantRoofs.triangleCount; }
      }
      if (batRes.distantWalls) {
        const mdw = builder.addMesh('Batiments_Lointains_Murs', [[batRes.distantWalls, matDistWall]]);
        if (mdw !== null) { dChildren.push(builder.addNode({ name: 'Batiments_Lointains_Murs', meshIdx: mdw, root: false })); dTris += batRes.distantWalls.triangleCount; }
      }
      if (dChildren.length > 0) {
        builder.addNode({ name: 'Batiments_Lointains', children: dChildren });
        layers.push({ name: 'Batiments_Lointains', label: `Bâtiments lointains (${batRes.countDistant})`, triangles: dTris });
      }
    }
  }

  if (treesList.length > 0) {
    const unit = buildTreeMarkerUnitMesh();
    const mt = builder.addMesh('Mesh_Arbre_Repere', [[unit, matTree]]);
    if (mt !== null) {
      const tNodes = treesList.map((tr, i) =>
        builder.addNode({
          name: `Arbre_${String(i + 1).padStart(4, '0')}`,
          meshIdx: mt,
          root: false,
          translation: [tr.e - e0, (tr.z - z0) * exag, -(tr.n - n0)],
          scale: [tr.crown, tr.height * exag, tr.crown],
        })
      );
      builder.addNode({ name: 'Arbres_Reperes', children: tNodes });
      layers.push({ name: 'Arbres_Reperes', label: `Arbres repères (${treesList.length})`, triangles: treesList.length * unit.triangleCount });
    }
  }

  if (contourMesh) {
    const mc = builder.addMesh('Parcelle_Contour', [[contourMesh, matContour]]);
    if (mc !== null) {
      builder.addNode({ name: 'Parcelle_Contour', meshIdx: mc });
      layers.push({ name: 'Parcelle_Contour', label: 'Contour de parcelle', triangles: contourMesh.triangleCount });
    }
  }
  if (surfaceMesh) {
    const ms = builder.addMesh('Parcelle_Surface', [[surfaceMesh, matSurface]]);
    if (ms !== null) {
      builder.addNode({ name: 'Parcelle_Surface', meshIdx: ms });
      layers.push({ name: 'Parcelle_Surface', label: 'Surface de parcelle', triangles: surfaceMesh.triangleCount });
    }
  }

  const glb = builder.toBytes();
  const elapsedS = Math.round(((performance.now() - tStart) / 1000) * 100) / 100;
  const [zAllMin, zAllMax] = mntOuter ? minMax(mntOuter) : minMax(mntInner);
  const maxTreeH = treesList.reduce((acc, tr) => Math.max(acc, tr.height), 0);

  const meta: ExportMeta = {
    id: jobId,
    version: '2.0',
    title,
    filename,
    commune,
    parcel_idus: parcels.map((p) => p.idu),
    parcel_labels: labels,
    parcel_area_m2: Math.round(totalArea * 10) / 10,
    parcel_span_m: Math.round(parcelSpan * 10) / 10,
    created_at: createdAt,
    elapsed_s: elapsedS,
    cache: { hits: tracker.hits, misses: tracker.misses, total: tracker.total },
    file_size_bytes: glb.byteLength,
    file_size_mb: Math.round((glb.byteLength / (1024 * 1024)) * 100) / 100,
    total_vertices: builder.totalVertices,
    total_triangles: builder.totalTriangles,
    glb_url: '',
    zip_url: '',
    options: { ...options },
    origin: {
      territory_id: territory.id,
      territory_name: territory.name,
      crs: territory.crs,
      crs_short: territory.crsShort,
      crs_label: territory.crsLabel,
      vertical_crs: territory.verticalCrs,
      lambert93_e: e0r,
      lambert93_n: n0r,
      proj_e: e0r,
      proj_n: n0r,
      z0_ign69_m: z0,
      z0_m: z0,
      relative_altitude: options.relative_altitude,
      lon: Math.round(lon0 * 1e6) / 1e6,
      lat: Math.round(lat0 * 1e6) / 1e6,
      parcel_z_min_m: Math.round(parcelZMin * 10) / 10,
      parcel_z_med_m: Math.round(parcelZMed * 10) / 10,
      parcel_z_max_m: Math.round(parcelZMax * 10) / 10,
      parcel_pad_z_m: padZActual,
      scene_z_min_m: Math.round(zAllMin * 10) / 10,
      scene_z_max_m: Math.round(zAllMax * 10) / 10,
    },
    terrain: {
      inner_size_m: Math.round(spec.innerSize * 10) / 10,
      inner_step_m: Math.round(spec.innerStep * 1000) / 1000,
      inner_grid: `${innerPx}×${innerPx}`,
      inner_source: innerSource,
      lidar_ratio: Math.round(lidarRatio * 1000) / 1000,
      normal_map_embedded: normalMapBytes !== null,
      harmonized: Boolean(spec.outerEnabled && options.harmonize_ortho),
      outer_enabled: spec.outerEnabled,
      outer_size_m: spec.outerEnabled ? Math.round(spec.outerSize * 10) / 10 : 0,
      outer_step_m: spec.outerEnabled ? Math.round(spec.outerStep * 100) / 100 : 0,
      outer_grid: spec.outerEnabled ? `${outerPx}×${outerPx}` : '',
      outer_source: outerSource,
      ortho_inner_px: orthoInnerPx,
      ortho_outer_px: spec.outerEnabled ? orthoOuterPx : 0,
      border_sources: Array.from(borderSourcesSet),
    },
    buildings: {
      mode: options.buildings_mode,
      style: options.buildings_style,
      mns_source: mnsRes.source,
      roof_overhang_m: options.roof_overhang_m,
      count_total: batRes ? batRes.countTotal : 0,
      count_on_parcel: batRes ? batRes.countOnParcel : 0,
      count_neighbors: batRes ? batRes.countTotal - batRes.countOnParcel : 0,
      count_distant: batRes ? batRes.countDistant : 0,
      roof_stats: batRes ? batRes.roofStats : {},
    },
    trees: {
      enabled: options.include_trees,
      count: treesList.length,
      max_height_m: Math.round(maxTreeH * 10) / 10,
    },
    landscape: landscapeInfo,
    masks: maskNames,
    layers,
  };

  report(100, `Modèle prêt (${meta.file_size_mb} Mo · ${elapsedS} s)`);
  return { meta, glb, assets };
}

export async function createTwinmotionZipBlob(
  meta: ExportMeta,
  glb: ArrayBuffer,
  assets: Record<string, ArrayBuffer>
): Promise<Blob> {
  const zip = new JSZip();
  zip.file(meta.filename, glb, { compression: 'DEFLATE', compressionOptions: { level: 3 } });
  zip.file(
    'calage_geographique.json',
    JSON.stringify(
      {
        version: '2.0',
        title: meta.title,
        commune: meta.commune,
        parcel_idus: meta.parcel_idus,
        parcel_area_m2: meta.parcel_area_m2,
        twinmotion_location: `${meta.origin.lat.toFixed(6)}, ${meta.origin.lon.toFixed(6)}`,
        origin: meta.origin,
        terrain: meta.terrain,
        landscape: meta.landscape || {},
        buildings: meta.buildings,
        trees: meta.trees || {},
        masks: meta.masks || [],
        gltf_axes: `+X = East, +Y = Up (${meta.origin.vertical_crs || 'IGN69 / IGN78'} relative to z0), -Z = North, 1 unit = 1 meter`,
      },
      null,
      2
    )
  );
  zip.file('Guide_Import_Twinmotion.txt', twinmotionGuideText(meta));

  const lsFiles = ['heightmap_coeur_hd_16bit.png', 'heightmap_contexte_16bit.png', 'ortho_coeur_hd.jpg', 'normal_coeur_hd.png'];
  for (const fname of lsFiles) {
    if (assets[fname]) {
      zip.file(`landscape_twinmotion/${fname}`, assets[fname], { compression: 'STORE' });
    }
  }
  for (const key of Object.keys(assets).sort()) {
    if (key.startsWith('masques/')) {
      zip.file(`masques_twinmotion/${key.slice('masques/'.length)}`, assets[key], { compression: 'STORE' });
    }
  }
  return zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 3 } });
}
