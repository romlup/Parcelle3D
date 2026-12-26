import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Map as MapIcon } from 'lucide-react';
import {
  clearCache,
  deleteExport,
  fetchCacheStats,
  fetchExports,
  fetchFootprints,
  fetchFreeZonePoint,
  fetchFreeZoneRect,
  fetchJobStatus,
  fetchParcelAt,
  IS_STATIC,
  prepareExportForViewer,
  startGeneration,
} from './api';
import { HistoryGuideModal } from './components/HistoryGuideModal';
import { MapView } from './components/MapView';
import { Sidebar } from './components/Sidebar';
import { Viewer3D } from './components/Viewer3D';
import {
  DEFAULT_TERRITORY,
  findTerritoryByLatLon,
  getTerritoryById,
  type TerritoryId,
} from './territories';
import type {
  BuildOptions,
  CacheStats,
  ExportMeta,
  Footprints,
  JobStatus,
  ParcelInfo,
  SearchResult,
  SelectionMode,
} from './types';

const DEFAULT_OPTIONS: BuildOptions = {
  inner_size_m: 350,
  inner_step_m: 1.0,
  outer_enabled: true,
  outer_size_m: 2500,
  ortho_px: 2048,
  harmonize_ortho: true,
  normal_map: true,
  border_imagery_esri: false,
  parcel_terrain_mode: 'separate',
  parcel_pad_z_m: null,
  buildings_mode: 'lod2',
  buildings_style: 'textured',
  parcel_buildings: 'separate',
  roof_overhang_m: 0.45,
  distant_buildings: true,
  distant_radius_m: 1200,
  include_trees: false,
  export_masks: true,
  show_parcel_markers: true,
  exaggeration: 1.0,
  relative_altitude: true,
  diorama_plinth: false,
};

export function App() {
  const [viewMode, setViewMode] = useState<'map' | '3d'>('map');
  const [activeTerritoryId, setActiveTerritoryId] = useState<TerritoryId>('metro');
  const [selectionMode, setSelectionMode] = useState<SelectionMode>('parcel');
  const [freeSizeM, setFreeSizeM] = useState(40);
  const [selectedParcels, setSelectedParcels] = useState<ParcelInfo[]>([]);
  const [multiSelect, setMultiSelect] = useState(false);
  const [isPicking, setIsPicking] = useState(false);
  const [pickError, setPickError] = useState<string | null>(null);
  const [options, setOptions] = useState<BuildOptions>(DEFAULT_OPTIONS);
  const [footprints, setFootprints] = useState<Footprints | null>(null);
  const [flyToTarget, setFlyToTarget] = useState<{ lat: number; lon: number; zoom?: number; satellite?: boolean; ts: number } | null>(null);
  const [fitTrigger, setFitTrigger] = useState<{ mode: 'parcel' | 'inner' | 'outer'; ts: number } | null>(null);

  const [job, setJob] = useState<JobStatus | null>(null);
  const [activeExport, setActiveExport] = useState<ExportMeta | null>(null);
  const [exportsList, setExportsList] = useState<ExportMeta[]>([]);
  const [cacheStats, setCacheStats] = useState<CacheStats | null>(null);
  const [modalMode, setModalMode] = useState<'history' | 'guide' | null>(null);

  const pollTimerRef = useRef<number | null>(null);

  const refreshExports = useCallback(async () => {
    try {
      setExportsList(await fetchExports());
    } catch {
      // ignore
    }
  }, []);

  const refreshCache = useCallback(async () => {
    try {
      setCacheStats(await fetchCacheStats());
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    refreshExports();
    refreshCache();
  }, [refreshExports, refreshCache]);

  const selectionCenter = useMemo(() => {
    if (selectedParcels.length === 0) return null;
    let sumE = 0;
    let sumN = 0;
    let sumW = 0;
    for (const p of selectedParcels) {
      const w = Math.max(1, p.area_geom_m2 || p.contenance || 1);
      sumE += p.centroid_l93[0] * w;
      sumN += p.centroid_l93[1] * w;
      sumW += w;
    }
    const crs = selectedParcels[0].crs || 'EPSG:2154';
    return { e: sumE / sumW, n: sumN / sumW, crs };
  }, [selectedParcels]);

  useEffect(() => {
    if (!selectionCenter) {
      setFootprints(null);
      return;
    }
    let cancelled = false;
    const t = setTimeout(async () => {
      try {
        const fp = await fetchFootprints(
          selectionCenter.e,
          selectionCenter.n,
          options.inner_size_m,
          options.outer_enabled,
          options.outer_size_m,
          selectionCenter.crs
        );
        if (!cancelled) setFootprints(fp);
      } catch {
        // ignore
      }
    }, 90);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [selectionCenter, options.inner_size_m, options.outer_enabled, options.outer_size_m]);

  const handleMapClick = useCallback(
    async (lat: number, lon: number, additive: boolean) => {
      setIsPicking(true);
      setPickError(null);
      try {
        if (selectionMode === 'free_point') {
          const zone = await fetchFreeZonePoint(lat, lon, freeSizeM);
          if (zone.territory_id) {
            setActiveTerritoryId((prev) =>
              prev === 'border' && zone.territory_id === 'metro' ? 'border' : (zone.territory_id as TerritoryId)
            );
          }
          setSelectedParcels([zone]);
          return;
        }
        const parcel = await fetchParcelAt(lat, lon);
        if (parcel.territory_id) setActiveTerritoryId(parcel.territory_id as TerritoryId);
        setSelectedParcels((prev) => {
          const onlyParcels = prev.filter((p) => !p.is_free_zone);
          if (!additive) return [parcel];
          if (
            onlyParcels.length > 0 &&
            (onlyParcels[0].crs || 'EPSG:2154') !== (parcel.crs || 'EPSG:2154')
          ) {
            queueMicrotask(() =>
              setPickError('Changement de territoire détecté : la sélection précédente a été remplacée.')
            );
            return [parcel];
          }
          const exists = onlyParcels.some((p) => p.idu === parcel.idu);
          if (exists) return onlyParcels.filter((p) => p.idu !== parcel.idu);
          return [...onlyParcels, parcel];
        });
      } catch (err) {
        setPickError(err instanceof Error ? err.message : 'Impossible de lire cette zone.');
      } finally {
        setIsPicking(false);
      }
    },
    [selectionMode, freeSizeM]
  );

  const handleMapRect = useCallback(async (lat1: number, lon1: number, lat2: number, lon2: number) => {
    setIsPicking(true);
    setPickError(null);
    try {
      const zone = await fetchFreeZoneRect(lat1, lon1, lat2, lon2);
      if (zone.territory_id) {
        setActiveTerritoryId((prev) =>
          prev === 'border' && zone.territory_id === 'metro' ? 'border' : (zone.territory_id as TerritoryId)
        );
      }
      setSelectedParcels([zone]);
    } catch (err) {
      setPickError(err instanceof Error ? err.message : 'Impossible de créer le rectangle libre.');
    } finally {
      setIsPicking(false);
    }
  }, []);

  const handleSelectSearchResult = useCallback((res: SearchResult) => {
    const t = findTerritoryByLatLon(res.lat, res.lon);
    if (res.is_foreign) {
      setActiveTerritoryId(t && t.id !== 'metro' ? t.id : 'border');
      setSelectionMode((m) => (m === 'parcel' ? 'free_point' : m));
      setPickError(null);
      setViewMode('map');
      setFlyToTarget({ lat: res.lat, lon: res.lon, zoom: 14, satellite: true, ts: Date.now() });
      return;
    }
    if (t) {
      setActiveTerritoryId(t.id);
      if (!t.hasCadastre) setSelectionMode((m) => (m === 'parcel' ? 'free_point' : m));
    }
    setViewMode('map');
    setFlyToTarget({ lat: res.lat, lon: res.lon, zoom: 17, ts: Date.now() });
  }, []);

  const handleSelectSearchParcel = useCallback((parcel: ParcelInfo) => {
    if (parcel.territory_id) setActiveTerritoryId(parcel.territory_id as TerritoryId);
    setViewMode('map');
    setSelectionMode('parcel');
    setSelectedParcels((prev) => (prev.some((p) => p.idu === parcel.idu) ? prev : [parcel]));
    const [lon, lat] = parcel.centroid_wgs84;
    setFlyToTarget({ lat, lon, zoom: 17, ts: Date.now() });
  }, []);

  const handleChangeTerritory = useCallback((tid: TerritoryId) => {
    const t = getTerritoryById(tid) ?? DEFAULT_TERRITORY;
    setActiveTerritoryId(t.id);
    setPickError(null);
    setSelectedParcels([]);
    setFootprints(null);
    if (!t.hasCadastre) {
      setSelectionMode((m) => (m === 'parcel' ? 'free_point' : m));
    }
    setViewMode('map');
    setFlyToTarget({ lat: t.center[0], lon: t.center[1], zoom: t.center[2], ts: Date.now() });
  }, []);

  const handleChangeOptions = useCallback((patch: Partial<BuildOptions>) => {
    setOptions((prev) => {
      const next = { ...prev, ...patch };
      if (next.outer_enabled && next.outer_size_m < next.inner_size_m * 1.8) {
        next.outer_size_m = Math.min(20000, Math.ceil((next.inner_size_m * 2) / 250) * 250);
      }
      if (next.distant_radius_m > next.outer_size_m * 0.48) {
        next.distant_radius_m = Math.max(400, Math.round((next.outer_size_m * 0.45) / 100) * 100);
      }
      return next;
    });
  }, []);

  const stopPolling = () => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  useEffect(() => () => stopPolling(), []);

  const handleGenerate = useCallback(async () => {
    if (selectedParcels.length === 0) return;
    stopPolling();
    setJob({
      task_id: '',
      status: 'running',
      progress: 3,
      message: IS_STATIC ? 'Préparation du moteur 3D…' : 'Envoi de la demande…',
      elapsed_s: 0,
      result: null,
      error: null,
    });

    try {
      const payloadParcels =
        activeTerritoryId === 'border'
          ? selectedParcels.map((p) => (p.territory_id === 'metro' ? { ...p, territory_id: 'border' } : p))
          : selectedParcels;
      const taskId = await startGeneration(payloadParcels, options);
      pollTimerRef.current = window.setInterval(async () => {
        try {
          const st = await fetchJobStatus(taskId);
          setJob(st);
          if (st.status === 'done' && st.result) {
            stopPolling();
            setActiveExport(st.result);
            setViewMode('3d');
            refreshExports();
            refreshCache();
          } else if (st.status === 'error') {
            stopPolling();
          }
        } catch (err) {
          stopPolling();
          setJob((prev) => ({
            task_id: taskId,
            status: 'error',
            progress: prev?.progress ?? 0,
            message: IS_STATIC ? 'Erreur pendant le calcul local.' : 'Connexion interrompue avec le serveur.',
            elapsed_s: prev?.elapsed_s ?? 0,
            result: null,
            error: err instanceof Error ? err.message : 'Erreur réseau',
          }));
        }
      }, 400);
    } catch (err) {
      setJob({
        task_id: '',
        status: 'error',
        progress: 0,
        message: 'Impossible de lancer la génération.',
        elapsed_s: 0,
        result: null,
        error: err instanceof Error ? err.message : 'Erreur inconnue',
      });
    }
  }, [selectedParcels, options, refreshExports, refreshCache]);

  const handleDeleteExport = useCallback(async (id: string) => {
    try {
      await deleteExport(id);
      setExportsList((prev) => prev.filter((x) => x.id !== id));
      setActiveExport((prev) => (prev?.id === id ? null : prev));
    } catch {
      // ignore
    }
  }, []);

  const handleClearCache = useCallback(async () => {
    try {
      setCacheStats(await clearCache());
    } catch {
      // ignore
    }
  }, []);

  const creditContent = (
    <>
      <span>
        Cet outil a été développé avec l&apos;aide de l&apos;IA par{' '}
        <span className="font-medium text-[#e2e8f0]">Romain Lupino</span>, designer et formateur chez{' '}
        <a
          href="https://wemakedragons.fr/"
          target="_blank"
          rel="noopener noreferrer"
          className="font-medium text-[#5eead4] underline decoration-[#2dd4bf]/35 underline-offset-2 transition hover:text-[#99f6e4] hover:decoration-[#5eead4]"
        >
          We Make Dragons
        </a>
        .
      </span>
      <span className="hidden text-[#394457] sm:inline" aria-hidden="true">
        —
      </span>
      <span className="inline-flex items-center gap-2">
        <a
          href="https://www.linkedin.com/in/romain-lupino-formateur-designer/"
          target="_blank"
          rel="noopener noreferrer"
          className="font-medium text-[#5eead4] underline decoration-[#2dd4bf]/35 underline-offset-2 transition hover:text-[#99f6e4] hover:decoration-[#5eead4]"
        >
          LinkedIn
        </a>
        <span className="text-[#394457]" aria-hidden="true">
          ·
        </span>
        <a
          href="https://www.youtube.com/@wemakedragons"
          target="_blank"
          rel="noopener noreferrer"
          className="font-medium text-[#5eead4] underline decoration-[#2dd4bf]/35 underline-offset-2 transition hover:text-[#99f6e4] hover:decoration-[#5eead4]"
        >
          YouTube
        </a>
      </span>
    </>
  );

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[#101318]">
      <div className="flex min-h-0 flex-1 overflow-hidden">
      <Sidebar
        activeTerritoryId={activeTerritoryId}
        onChangeTerritory={handleChangeTerritory}
        selectionMode={selectionMode}
        onChangeSelectionMode={(m) => {
          setSelectionMode(m);
          setPickError(null);
        }}
        freeSizeM={freeSizeM}
        onChangeFreeSizeM={setFreeSizeM}
        selectedParcels={selectedParcels}
        multiSelect={multiSelect}
        onToggleMultiSelect={() => setMultiSelect((v) => !v)}
        onRemoveParcel={(idu) => setSelectedParcels((prev) => prev.filter((p) => p.idu !== idu))}
        onClearParcels={() => setSelectedParcels([])}
        onSelectSearchResult={handleSelectSearchResult}
        onSelectSearchParcel={handleSelectSearchParcel}
        options={options}
        onChangeOptions={handleChangeOptions}
        onGenerate={handleGenerate}
        job={job}
        activeExport={activeExport}
        historyCount={exportsList.length}
        cacheStats={cacheStats}
        onClearCache={handleClearCache}
        onOpenHistory={() => setModalMode('history')}
        onOpenGuide={() => setModalMode('guide')}
        onFitMap={(mode) => {
          setViewMode('map');
          setFitTrigger({ mode, ts: Date.now() });
        }}
      />

      <main className="relative h-full flex-1 overflow-hidden">
        <div className="pointer-events-auto absolute top-4 left-1/2 z-[600] flex -translate-x-1/2 items-center rounded-xl border border-[#2c3442] bg-[#12161d]/92 p-1 shadow-2xl backdrop-blur-md">
          <button
            type="button"
            onClick={() => setViewMode('map')}
            className={`flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium transition ${
              viewMode === 'map' ? 'bg-[#262e3c] text-white shadow-sm' : 'text-[#9aa4b4] hover:text-white'
            }`}
          >
            <MapIcon className="h-3.5 w-3.5" />
            Carte 2D
          </button>
          <button
            type="button"
            onClick={() => setViewMode('3d')}
            className={`relative flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium transition ${
              viewMode === '3d' ? 'bg-[#262e3c] text-white shadow-sm' : 'text-[#9aa4b4] hover:text-white'
            }`}
          >
            <Box className="h-3.5 w-3.5" />
            Aperçu 3D
            {activeExport && <span className="ml-0.5 h-1.5 w-1.5 rounded-full bg-[#2dd4bf]" />}
          </button>
        </div>

        <MapView
          visible={viewMode === 'map'}
          hasCadastre={getTerritoryById(activeTerritoryId).hasCadastre}
          isBorderTerritory={activeTerritoryId === 'border'}
          useEsriImagery={Boolean(options.border_imagery_esri)}
          selectionMode={selectionMode}
          freeSizeM={freeSizeM}
          selectedParcels={selectedParcels}
          footprints={footprints}
          innerSizeM={options.inner_size_m}
          outerEnabled={options.outer_enabled}
          outerSizeM={options.outer_size_m}
          multiSelect={multiSelect}
          isPicking={isPicking}
          pickError={pickError}
          flyToTarget={flyToTarget}
          fitTrigger={fitTrigger}
          onMapClick={handleMapClick}
          onMapRect={handleMapRect}
        />

        <Viewer3D visible={viewMode === '3d'} exportMeta={activeExport} onGoToMap={() => setViewMode('map')} />
      </main>
      </div>

      <footer className="flex shrink-0 flex-wrap items-center justify-center gap-x-2 gap-y-0.5 border-t border-[#212834] bg-[#0c0f14] px-3 py-1.5 text-center text-[11px] leading-snug text-[#9aa5b7]">
        {creditContent}
      </footer>

      <HistoryGuideModal
        mode={modalMode}
        exportsList={exportsList}
        onClose={() => setModalMode(null)}
        onLoadExport={async (meta) => {
          try {
            const ready = await prepareExportForViewer(meta);
            setActiveExport(ready);
            setViewMode('3d');
          } catch (err) {
            setPickError(err instanceof Error ? err.message : 'Impossible de rouvrir ce modèle.');
          }
        }}
        onDeleteExport={handleDeleteExport}
      />
    </div>
  );
}

export default App;
