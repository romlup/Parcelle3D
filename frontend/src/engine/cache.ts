/**
 * Cache IndexedDB persistant (IGN LRU 300 Mo + historique des exports GLB/annexes).
 * Bascule proprement en mémoire si IndexedDB est indisponible (ex. navigation privée stricte).
 */

import type { CacheStats, ExportMeta } from '../types';

const DB_NAME = 'parcelle3d_frontieres_v2';
const DB_VERSION = 1;
const STORE_IGN = 'ign_cache';
const STORE_EXPORTS = 'exports';
const MAX_CACHE_BYTES = 300 * 1024 * 1024;
const MAX_EXPORTS_COUNT = 12;
const MAX_EXPORTS_BYTES = 260 * 1024 * 1024;

export interface CacheTracker {
  hits: number;
  misses: number;
  total: number;
}

export function createCacheTracker(): CacheTracker {
  return { hits: 0, misses: 0, total: 0 };
}

interface IgnCacheEntry {
  key: string;
  data: ArrayBuffer;
  size: number;
  ts: number;
  atime: number;
}

export interface StoredExport {
  id: string;
  meta: ExportMeta;
  glb: ArrayBuffer;
  assets: Record<string, ArrayBuffer>;
  size: number;
  ts: number;
}

const memIgn = new Map<string, IgnCacheEntry>();
const memExports = new Map<string, StoredExport>();
let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  if (typeof indexedDB === 'undefined') {
    dbPromise = Promise.resolve(null);
    return dbPromise;
  }
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_IGN)) {
          db.createObjectStore(STORE_IGN, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_EXPORTS)) {
          db.createObjectStore(STORE_EXPORTS, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

export function makeCacheKey(...parts: (string | number)[]): string {
  return parts.join('|');
}

export async function cacheGet(
  key: string,
  maxAgeDays: number,
  tracker?: CacheTracker
): Promise<Uint8Array | null> {
  if (!key) return null;
  const now = Date.now();
  const maxAgeMs = maxAgeDays * 86400 * 1000;
  const db = await openDb();
  let entry: IgnCacheEntry | undefined;

  if (db) {
    try {
      entry = await new Promise<IgnCacheEntry | undefined>((resolve) => {
        const tx = db.transaction(STORE_IGN, 'readonly');
        const r = tx.objectStore(STORE_IGN).get(key);
        r.onsuccess = () => resolve(r.result as IgnCacheEntry | undefined);
        r.onerror = () => resolve(undefined);
      });
    } catch {
      entry = undefined;
    }
  } else {
    entry = memIgn.get(key);
  }

  if (entry && now - entry.ts <= maxAgeMs) {
    if (tracker) {
      tracker.hits += 1;
      tracker.total += 1;
    }
    // Mettre à jour atime en arrière-plan (au plus une fois par minute pour garder les lectures rapides)
    if (now - entry.atime > 60_000) {
      entry.atime = now;
      if (db) {
        try {
          const tx = db.transaction(STORE_IGN, 'readwrite');
          tx.objectStore(STORE_IGN).put(entry);
        } catch {
          // ignore
        }
      }
    }
    return new Uint8Array(entry.data.slice(0));
  }

  if (tracker) {
    tracker.misses += 1;
    tracker.total += 1;
  }
  return null;
}

export async function cachePut(key: string, bytes: Uint8Array): Promise<void> {
  if (!key || bytes.byteLength === 0) return;
  const copy = bytes.slice().buffer;
  const now = Date.now();
  const entry: IgnCacheEntry = { key, data: copy, size: copy.byteLength, ts: now, atime: now };
  const db = await openDb();

  if (!db) {
    memIgn.set(key, entry);
    pruneMemIgn();
    return;
  }

  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_IGN, 'readwrite');
      tx.objectStore(STORE_IGN).put(entry);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    void pruneDbIgn(db);
  } catch {
    // quota éventuel : ignorer sans bloquer la génération
  }
}

function pruneMemIgn(): void {
  let total = 0;
  for (const e of memIgn.values()) total += e.size;
  if (total <= MAX_CACHE_BYTES) return;
  const sorted = [...memIgn.values()].sort((a, b) => a.atime - b.atime);
  for (const e of sorted) {
    memIgn.delete(e.key);
    total -= e.size;
    if (total <= MAX_CACHE_BYTES * 0.85) break;
  }
}

async function pruneDbIgn(db: IDBDatabase): Promise<void> {
  try {
    const metaList: { key: string; size: number; atime: number }[] = [];
    let total = 0;
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_IGN, 'readonly');
      const cur = tx.objectStore(STORE_IGN).openCursor();
      cur.onsuccess = () => {
        const c = cur.result;
        if (c) {
          const v = c.value as IgnCacheEntry;
          metaList.push({ key: v.key, size: v.size, atime: v.atime });
          total += v.size;
          c.continue();
        } else {
          resolve();
        }
      };
      cur.onerror = () => resolve();
    });
    if (total <= MAX_CACHE_BYTES) return;
    metaList.sort((a, b) => a.atime - b.atime);
    const tx = db.transaction(STORE_IGN, 'readwrite');
    const st = tx.objectStore(STORE_IGN);
    for (const item of metaList) {
      st.delete(item.key);
      total -= item.size;
      if (total <= MAX_CACHE_BYTES * 0.85) break;
    }
  } catch {
    // ignore
  }
}

export async function cacheStats(): Promise<CacheStats> {
  const db = await openDb();
  let files = 0;
  let total = 0;
  if (!db) {
    for (const e of memIgn.values()) {
      files += 1;
      total += e.size;
    }
  } else {
    try {
      await new Promise<void>((resolve) => {
        const tx = db.transaction(STORE_IGN, 'readonly');
        const cur = tx.objectStore(STORE_IGN).openCursor();
        cur.onsuccess = () => {
          const c = cur.result;
          if (c) {
            files += 1;
            total += (c.value as IgnCacheEntry).size || 0;
            c.continue();
          } else {
            resolve();
          }
        };
        cur.onerror = () => resolve();
      });
    } catch {
      // ignore
    }
  }
  return { files, size_mb: Math.round((total / (1024 * 1024)) * 100) / 100, max_mb: 300 };
}

export async function cacheClear(): Promise<CacheStats> {
  memIgn.clear();
  const db = await openDb();
  if (db) {
    try {
      await new Promise<void>((resolve) => {
        const tx = db.transaction(STORE_IGN, 'readwrite');
        tx.objectStore(STORE_IGN).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch {
      // ignore
    }
  }
  return { files: 0, size_mb: 0, max_mb: 300 };
}

// --- Stockage des exports récents (historique navigateur) ---

export async function saveStoredExport(rec: StoredExport): Promise<void> {
  const db = await openDb();
  if (!db) {
    memExports.set(rec.id, rec);
    return;
  }
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_EXPORTS, 'readwrite');
      tx.objectStore(STORE_EXPORTS).put(rec);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    await pruneStoredExports(db);
  } catch {
    memExports.set(rec.id, rec);
  }
}

async function pruneStoredExports(db: IDBDatabase): Promise<void> {
  try {
    const items: { id: string; size: number; ts: number }[] = [];
    let total = 0;
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_EXPORTS, 'readonly');
      const cur = tx.objectStore(STORE_EXPORTS).openCursor();
      cur.onsuccess = () => {
        const c = cur.result;
        if (c) {
          const v = c.value as StoredExport;
          items.push({ id: v.id, size: v.size || 0, ts: v.ts || 0 });
          total += v.size || 0;
          c.continue();
        } else {
          resolve();
        }
      };
      cur.onerror = () => resolve();
    });
    items.sort((a, b) => b.ts - a.ts);
    const toDelete: string[] = [];
    while (items.length > MAX_EXPORTS_COUNT || (items.length > 2 && total > MAX_EXPORTS_BYTES)) {
      const old = items.pop()!;
      total -= old.size;
      toDelete.push(old.id);
    }
    if (toDelete.length > 0) {
      const tx = db.transaction(STORE_EXPORTS, 'readwrite');
      const st = tx.objectStore(STORE_EXPORTS);
      for (const id of toDelete) st.delete(id);
    }
  } catch {
    // ignore
  }
}

export async function listStoredExportsMeta(): Promise<ExportMeta[]> {
  const db = await openDb();
  if (!db) {
    return [...memExports.values()].sort((a, b) => b.ts - a.ts).map((e) => e.meta);
  }
  try {
    const rows: { meta: ExportMeta; ts: number }[] = [];
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_EXPORTS, 'readonly');
      const cur = tx.objectStore(STORE_EXPORTS).openCursor();
      cur.onsuccess = () => {
        const c = cur.result;
        if (c) {
          const v = c.value as StoredExport;
          rows.push({ meta: v.meta, ts: v.ts || 0 });
          c.continue();
        } else {
          resolve();
        }
      };
      cur.onerror = () => resolve();
    });
    return rows.sort((a, b) => b.ts - a.ts).map((r) => r.meta);
  } catch {
    return [...memExports.values()].sort((a, b) => b.ts - a.ts).map((e) => e.meta);
  }
}

export async function getStoredExport(id: string): Promise<StoredExport | null> {
  if (memExports.has(id)) return memExports.get(id)!;
  const db = await openDb();
  if (!db) return null;
  try {
    return await new Promise<StoredExport | null>((resolve) => {
      const tx = db.transaction(STORE_EXPORTS, 'readonly');
      const r = tx.objectStore(STORE_EXPORTS).get(id);
      r.onsuccess = () => resolve((r.result as StoredExport | undefined) ?? null);
      r.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function deleteStoredExport(id: string): Promise<void> {
  memExports.delete(id);
  const db = await openDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_EXPORTS, 'readwrite');
      tx.objectStore(STORE_EXPORTS).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // ignore
  }
}
