import type {
  BuildOptions,
  CacheStats,
  ExportMeta,
  Footprints,
  JobStatus,
  ParcelInfo,
  SearchResult,
} from './types';

export const IS_STATIC = import.meta.env.VITE_STATIC === 'true';

async function parseJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let msg = `Erreur HTTP ${res.status}`;
    try {
      const body = await res.json();
      if (body?.detail) msg = String(body.detail);
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  return res.json() as Promise<T>;
}

export async function searchLocation(
  q: string
): Promise<{ type: 'address'; results: SearchResult[] } | { type: 'parcel'; parcel: ParcelInfo; results: [] }> {
  if (import.meta.env.VITE_STATIC === 'true') {
    const local = await import('./engine/localApi');
    return local.searchLocation(q);
  }
  const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`);
  return parseJson(res);
}

export async function fetchParcelAt(lat: number, lon: number): Promise<ParcelInfo> {
  if (import.meta.env.VITE_STATIC === 'true') {
    const local = await import('./engine/localApi');
    return local.fetchParcelAt(lat, lon);
  }
  const res = await fetch(`/api/parcel/at?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}`);
  const data = await parseJson<{ parcel: ParcelInfo }>(res);
  return data.parcel;
}

export async function fetchFreeZonePoint(lat: number, lon: number, sizeM: number): Promise<ParcelInfo> {
  if (import.meta.env.VITE_STATIC === 'true') {
    const local = await import('./engine/localApi');
    return local.fetchFreeZonePoint(lat, lon, sizeM);
  }
  const res = await fetch(
    `/api/zone/point?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&size_m=${encodeURIComponent(sizeM)}`
  );
  const data = await parseJson<{ parcel: ParcelInfo }>(res);
  return data.parcel;
}

export async function fetchFreeZoneRect(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): Promise<ParcelInfo> {
  if (import.meta.env.VITE_STATIC === 'true') {
    const local = await import('./engine/localApi');
    return local.fetchFreeZoneRect(lat1, lon1, lat2, lon2);
  }
  const res = await fetch('/api/zone/rect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lat1, lon1, lat2, lon2 }),
  });
  const data = await parseJson<{ parcel: ParcelInfo }>(res);
  return data.parcel;
}

export async function fetchFootprints(
  center_e: number,
  center_n: number,
  inner_size_m: number,
  outer_enabled: boolean,
  outer_size_m: number,
  crs = 'EPSG:2154'
): Promise<Footprints> {
  if (import.meta.env.VITE_STATIC === 'true') {
    const local = await import('./engine/localApi');
    return local.fetchFootprints(center_e, center_n, inner_size_m, outer_enabled, outer_size_m, crs);
  }
  const res = await fetch('/api/footprints', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ center_e, center_n, inner_size_m, outer_enabled, outer_size_m, crs }),
  });
  return parseJson(res);
}

export async function startGeneration(parcels: ParcelInfo[], options: BuildOptions): Promise<string> {
  if (import.meta.env.VITE_STATIC === 'true') {
    const local = await import('./engine/localApi');
    return local.startGeneration(parcels, options);
  }
  const res = await fetch('/api/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parcels, ...options }),
  });
  const data = await parseJson<{ task_id: string }>(res);
  return data.task_id;
}

export async function fetchJobStatus(taskId: string): Promise<JobStatus> {
  if (import.meta.env.VITE_STATIC === 'true') {
    const local = await import('./engine/localApi');
    return local.fetchJobStatus(taskId);
  }
  const res = await fetch(`/api/jobs/${encodeURIComponent(taskId)}`);
  return parseJson(res);
}

export async function fetchExports(): Promise<ExportMeta[]> {
  if (import.meta.env.VITE_STATIC === 'true') {
    const local = await import('./engine/localApi');
    return local.fetchExports();
  }
  const res = await fetch('/api/exports');
  const data = await parseJson<{ exports: ExportMeta[] }>(res);
  return data.exports;
}

export async function prepareExportForViewer(meta: ExportMeta): Promise<ExportMeta> {
  if (import.meta.env.VITE_STATIC === 'true') {
    const local = await import('./engine/localApi');
    return local.prepareExportForViewer(meta);
  }
  return meta;
}

export function getGlbDownloadUrl(meta: ExportMeta): string {
  if (meta.glb_url.startsWith('blob:')) return meta.glb_url;
  if (import.meta.env.VITE_STATIC === 'true' || !meta.glb_url) return '#';
  return meta.glb_url.includes('?') ? `${meta.glb_url}&download=1` : `${meta.glb_url}?download=1`;
}

export async function triggerGlbDownload(meta: ExportMeta): Promise<void> {
  if (import.meta.env.VITE_STATIC === 'true') {
    const local = await import('./engine/localApi');
    await local.triggerGlbDownload(meta);
  }
}

export async function triggerZipDownload(meta: ExportMeta): Promise<void> {
  if (import.meta.env.VITE_STATIC === 'true') {
    const local = await import('./engine/localApi');
    await local.triggerZipDownload(meta);
  }
}

export async function deleteExport(id: string): Promise<void> {
  if (import.meta.env.VITE_STATIC === 'true') {
    const local = await import('./engine/localApi');
    return local.deleteExport(id);
  }
  const res = await fetch(`/api/exports/${encodeURIComponent(id)}`, { method: 'DELETE' });
  await parseJson(res);
}

export async function fetchCacheStats(): Promise<CacheStats> {
  if (import.meta.env.VITE_STATIC === 'true') {
    const local = await import('./engine/localApi');
    return local.fetchCacheStats();
  }
  const res = await fetch('/api/cache');
  return parseJson(res);
}

export async function clearCache(): Promise<CacheStats> {
  if (import.meta.env.VITE_STATIC === 'true') {
    const local = await import('./engine/localApi');
    return local.clearCache();
  }
  const res = await fetch('/api/cache', { method: 'DELETE' });
  return parseJson(res);
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
