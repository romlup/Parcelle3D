/**
 * Implémentation 100 % navigateur de l'API Parcelle3D (mode statique o2switch).
 * Utilise un Web Worker dédié pour la génération 3D et IndexedDB pour le cache IGN
 * ainsi que l'historique des exports récents.
 */

import type {
  BuildOptions,
  CacheStats,
  ExportMeta,
  Footprints,
  JobStatus,
  ParcelInfo,
  SearchResult,
} from '../types';
import {
  cacheClear,
  cacheStats,
  deleteStoredExport,
  getStoredExport,
  listStoredExportsMeta,
  saveStoredExport,
  type StoredExport,
} from './cache';
import { bboxProjToWgs84Ring } from './geo2d';
import { findTerritoryByLatLon, type Territory } from '../territories';
import {
  fetchParcelByIdu,
  fetchParcelByPoint,
  geocodeSearch,
  makeRectFreeZone,
  makeSquareFreeZone,
} from './ignClient';
import { createTwinmotionZipBlob } from './pipeline';
import type { WorkerResponse } from './worker';

const jobs = new Map<string, { status: JobStatus; startedAt: number }>();
const glbBlobUrls = new Map<string, string>();
let activeWorker: Worker | null = null;

function requireTerritory(lat: number, lon: number): Territory {
  const t = findTerritoryByLatLon(lat, lon);
  if (!t) {
    throw new Error(
      'Zone hors couverture (Métropole, bande frontalière élargie +50 km CH/IT/ES/AD/DE/BE/LU/NL/AT, Guyane +50 km BR/SR, et DROM-COM : 974, 971, 972, 976, 978, 977, 975).'
    );
  }
  return t;
}

function getWorker(): Worker {
  if (!activeWorker) {
    activeWorker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  }
  return activeWorker;
}

function registerGlbBlob(id: string, glb: ArrayBuffer): string {
  const existing = glbBlobUrls.get(id);
  if (existing) URL.revokeObjectURL(existing);
  const url = URL.createObjectURL(new Blob([glb], { type: 'model/gltf-binary' }));
  glbBlobUrls.set(id, url);
  return url;
}

function revokeGlbBlob(id: string): void {
  const existing = glbBlobUrls.get(id);
  if (existing) {
    URL.revokeObjectURL(existing);
    glbBlobUrls.delete(id);
  }
}

function withLiveUrls(meta: ExportMeta): ExportMeta {
  const url = glbBlobUrls.get(meta.id) || '';
  return { ...meta, glb_url: url, zip_url: '' };
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export async function searchLocation(
  q: string
): Promise<{ type: 'address'; results: SearchResult[] } | { type: 'parcel'; parcel: ParcelInfo; results: [] }> {
  const s = q.trim();
  if (!s) return { type: 'address', results: [] };

  const mCoord = /^\s*(-?\d+(?:\.\d+)?)\s*[,;\s]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(s);
  if (mCoord) {
    const a = Number(mCoord[1]), b = Number(mCoord[2]);
    const tAB = findTerritoryByLatLon(a, b);
    if (tAB) {
      return { type: 'address', results: [{ label: `Coordonnées ${a.toFixed(5)}, ${b.toFixed(5)}`, context: `${tAB.name} · WGS84`, lat: a, lon: b }] };
    }
    const tBA = findTerritoryByLatLon(b, a);
    if (tBA) {
      return { type: 'address', results: [{ label: `Coordonnées ${b.toFixed(5)}, ${a.toFixed(5)}`, context: `${tBA.name} · WGS84`, lat: b, lon: a }] };
    }
  }

  const alnum = s.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (/^\d{5}[A-Z0-9]{5}\d{4}$/.test(alnum)) {
    try {
      const parcel = await fetchParcelByIdu(alnum);
      if (parcel) return { type: 'parcel', parcel, results: [] };
    } catch {
      // repli géocodage texte
    }
  }
  const results = await geocodeSearch(s, 6);
  return { type: 'address', results };
}

export async function fetchParcelAt(lat: number, lon: number): Promise<ParcelInfo> {
  const territory = requireTerritory(lat, lon);
  if (!territory.hasCadastre) {
    throw new Error(`Le cadastre IGN Parcellaire Express n'est pas publié pour ${territory.name}. Utilisez le mode « Zone libre ».`);
  }
  const parcel = await fetchParcelByPoint(lon, lat);
  if (!parcel) {
    throw new Error('Aucune parcelle cadastrale IGN à cet endroit (secteur frontalier ou voirie : passez en mode Zone libre).');
  }
  return parcel;
}

export async function fetchFreeZonePoint(lat: number, lon: number, sizeM: number): Promise<ParcelInfo> {
  requireTerritory(lat, lon);
  return makeSquareFreeZone(lon, lat, sizeM);
}

export async function fetchFreeZoneRect(lat1: number, lon1: number, lat2: number, lon2: number): Promise<ParcelInfo> {
  const t1 = requireTerritory(lat1, lon1);
  const t2 = requireTerritory(lat2, lon2);
  if (t1.id !== t2.id) {
    throw new Error('Le rectangle doit rester dans un seul territoire.');
  }
  return makeRectFreeZone(lat1, lon1, lat2, lon2);
}

export async function fetchFootprints(
  centerE: number,
  centerN: number,
  innerSizeM: number,
  outerEnabled: boolean,
  outerSizeM: number,
  crs = 'EPSG:2154'
): Promise<Footprints> {
  const hi = Math.max(50, Math.min(600, innerSizeM * 0.5));
  const inner = bboxProjToWgs84Ring(centerE - hi, centerN - hi, centerE + hi, centerN + hi, crs);
  if (!outerEnabled) return { inner, outer: null };
  const ho = Math.max(hi * 1.8, Math.min(10000, outerSizeM * 0.5));
  const outer = bboxProjToWgs84Ring(centerE - ho, centerN - ho, centerE + ho, centerN + ho, crs);
  return { inner, outer };
}

export async function startGeneration(parcels: ParcelInfo[], options: BuildOptions): Promise<string> {
  if (typeof OffscreenCanvas === 'undefined' || typeof Worker === 'undefined') {
    throw new Error('Navigateur trop ancien : Web Worker et OffscreenCanvas sont requis (Chrome, Edge, Firefox ou Safari récent).');
  }
  const taskId = crypto.randomUUID ? crypto.randomUUID().slice(0, 12) : `${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
  const startedAt = performance.now();
  jobs.set(taskId, {
    startedAt,
    status: {
      task_id: taskId,
      status: 'running',
      progress: 4,
      message: 'Démarrage du moteur 3D dans le navigateur…',
      elapsed_s: 0,
      result: null,
      error: null,
    },
  });

  // Si un worker précédent tournait encore, on le remplace proprement
  if (activeWorker) {
    activeWorker.terminate();
    activeWorker = null;
  }
  const worker = getWorker();
  worker.onmessage = async (ev: MessageEvent<WorkerResponse>) => {
    const msg = ev.data;
    if (!msg || msg.taskId !== taskId) return;
    const entry = jobs.get(taskId);
    if (!entry) return;
    const elapsed = Math.round(((performance.now() - entry.startedAt) / 1000) * 10) / 10;

    if (msg.type === 'progress') {
      entry.status = {
        ...entry.status,
        progress: msg.progress,
        message: msg.message,
        elapsed_s: elapsed,
      };
      return;
    }

    if (msg.type === 'error') {
      entry.status = {
        ...entry.status,
        status: 'error',
        message: 'Échec de la génération.',
        elapsed_s: elapsed,
        error: msg.error,
      };
      return;
    }

    if (msg.type === 'done') {
      const cleanMeta: ExportMeta = { ...msg.meta, glb_url: '', zip_url: '' };
      let totalSize = msg.glb.byteLength;
      for (const ab of Object.values(msg.assets)) totalSize += ab.byteLength;
      const record: StoredExport = {
        id: cleanMeta.id,
        meta: cleanMeta,
        glb: msg.glb,
        assets: msg.assets,
        size: totalSize,
        ts: Date.now(),
      };
      const blobUrl = registerGlbBlob(cleanMeta.id, msg.glb);
      await saveStoredExport(record);
      entry.status = {
        task_id: taskId,
        status: 'done',
        progress: 100,
        message: `Modèle prêt (${cleanMeta.file_size_mb} Mo · ${cleanMeta.elapsed_s} s)`,
        elapsed_s: cleanMeta.elapsed_s,
        result: { ...cleanMeta, glb_url: blobUrl, zip_url: '' },
        error: null,
      };
    }
  };
  worker.onerror = (err) => {
    const entry = jobs.get(taskId);
    if (!entry || entry.status.status !== 'running') return;
    entry.status = {
      ...entry.status,
      status: 'error',
      message: 'Erreur du worker 3D.',
      elapsed_s: Math.round(((performance.now() - entry.startedAt) / 1000) * 10) / 10,
      error: err.message || 'Erreur inattendue dans le Web Worker.',
    };
  };

  worker.postMessage({ type: 'build', taskId, parcels, options });
  return taskId;
}

export async function fetchJobStatus(taskId: string): Promise<JobStatus> {
  const entry = jobs.get(taskId);
  if (!entry) throw new Error('Tâche introuvable.');
  if (entry.status.status === 'running') {
    entry.status = {
      ...entry.status,
      elapsed_s: Math.round(((performance.now() - entry.startedAt) / 1000) * 10) / 10,
    };
  }
  return { ...entry.status };
}

export async function fetchExports(): Promise<ExportMeta[]> {
  const list = await listStoredExportsMeta();
  return list.map(withLiveUrls);
}

export async function prepareExportForViewer(meta: ExportMeta): Promise<ExportMeta> {
  const existing = glbBlobUrls.get(meta.id);
  if (existing) return { ...meta, glb_url: existing, zip_url: '' };
  const rec = await getStoredExport(meta.id);
  if (!rec) throw new Error('Ce modèle a expiré du stockage local du navigateur.');
  const url = registerGlbBlob(meta.id, rec.glb);
  return { ...rec.meta, glb_url: url, zip_url: '' };
}

export async function triggerGlbDownload(meta: ExportMeta): Promise<void> {
  const rec = await getStoredExport(meta.id);
  if (!rec) {
    if (meta.glb_url && meta.glb_url.startsWith('blob:')) {
      const a = document.createElement('a');
      a.href = meta.glb_url;
      a.download = meta.filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      return;
    }
    throw new Error('Fichier GLB introuvable dans le stockage local.');
  }
  downloadBlob(new Blob([rec.glb], { type: 'model/gltf-binary' }), meta.filename);
}

export async function triggerZipDownload(meta: ExportMeta): Promise<void> {
  const rec = await getStoredExport(meta.id);
  if (!rec) throw new Error('Données du pack ZIP introuvables dans le stockage local.');
  const zipBlob = await createTwinmotionZipBlob(rec.meta, rec.glb, rec.assets);
  const zipName = meta.filename.replace(/\.glb$/i, '_Twinmotion.zip');
  downloadBlob(zipBlob, zipName);
}

export async function deleteExport(id: string): Promise<void> {
  revokeGlbBlob(id);
  await deleteStoredExport(id);
}

export async function fetchCacheStats(): Promise<CacheStats> {
  return cacheStats();
}

export async function clearCache(): Promise<CacheStats> {
  return cacheClear();
}
