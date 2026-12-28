import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  BookOpen,
  Building2,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Database,
  Download,
  Globe,
  History,
  Loader2,
  MapPin,
  Mountain,
  Plus,
  Search,
  Sparkles,
  Square,
  SquareDashedMousePointer,
  Trash2,
  Trees,
  X,
} from 'lucide-react';
import { getGlbDownloadUrl, IS_STATIC, searchLocation, triggerGlbDownload, triggerZipDownload } from '../api';
import { getTerritoryById, TERRITORIES, type TerritoryId } from '../territories';
import type {
  BuildOptions,
  CacheStats,
  ExportMeta,
  JobStatus,
  ParcelInfo,
  SearchResult,
  SelectionMode,
} from '../types';

interface SidebarProps {
  activeTerritoryId: TerritoryId;
  onChangeTerritory: (id: TerritoryId) => void;
  selectionMode: SelectionMode;
  onChangeSelectionMode: (m: SelectionMode) => void;
  freeSizeM: number;
  onChangeFreeSizeM: (v: number) => void;
  selectedParcels: ParcelInfo[];
  multiSelect: boolean;
  onToggleMultiSelect: () => void;
  onRemoveParcel: (idu: string) => void;
  onClearParcels: () => void;
  onSelectSearchResult: (res: SearchResult) => void;
  onSelectSearchParcel: (parcel: ParcelInfo) => void;
  options: BuildOptions;
  onChangeOptions: (patch: Partial<BuildOptions>) => void;
  onGenerate: () => void;
  job: JobStatus | null;
  activeExport: ExportMeta | null;
  historyCount: number;
  cacheStats: CacheStats | null;
  onClearCache: () => void;
  onOpenHistory: () => void;
  onOpenGuide: () => void;
  onFitMap: (mode: 'parcel' | 'inner' | 'outer') => void;
}

const PRESETS_BY_TERRITORY: Record<TerritoryId, { label: string; lat: number; lon: number }[]> = {
  metro: [
    { label: 'Champagny (La Plagne)', lat: 45.4599, lon: 6.7308 },
    { label: 'Plagne Centre', lat: 45.5061, lon: 6.6755 },
    { label: 'Chamonix', lat: 45.9237, lon: 6.8694 },
    { label: 'Megève', lat: 45.8567, lon: 6.6177 },
    { label: 'Ajaccio (Corse)', lat: 41.9192, lon: 8.7386 },
  ],
  border: [
    { label: 'Courmayeur (IT)', lat: 45.7969, lon: 6.9689 },
    { label: 'Verbier (CH)', lat: 46.0961, lon: 7.2286 },
    { label: 'Zermatt (CH)', lat: 46.0207, lon: 7.7491 },
    { label: 'Morgins (CH)', lat: 46.2386, lon: 6.8548 },
    { label: 'Andorre (AD)', lat: 42.5078, lon: 1.5211 },
    { label: 'Baqueira (ES)', lat: 42.6994, lon: 0.935 },
    { label: 'St-Moritz (CH)', lat: 46.4908, lon: 9.8355 },
    { label: 'Bolzano (IT)', lat: 46.4983, lon: 11.3548 },
    { label: 'Feldberg (DE)', lat: 47.874, lon: 8.0038 },
    { label: 'Bouillon (BE)', lat: 49.7947, lon: 5.0669 },
  ],
  reunion: [
    { label: 'Cilaos', lat: -21.1338, lon: 55.4718 },
    { label: 'Saint-Denis', lat: -20.8823, lon: 55.4504 },
    { label: 'Saint-Gilles', lat: -21.0558, lon: 55.2248 },
    { label: 'Piton de la Fournaise', lat: -21.2442, lon: 55.7089 },
  ],
  guadeloupe: [
    { label: 'Pointe-à-Pitre', lat: 16.2413, lon: -61.5331 },
    { label: 'Basse-Terre', lat: 15.9985, lon: -61.7255 },
    { label: 'Saint-François', lat: 16.2528, lon: -61.2742 },
    { label: 'La Soufrière', lat: 16.0448, lon: -61.6641 },
  ],
  martinique: [
    { label: 'Fort-de-France', lat: 14.6037, lon: -61.0742 },
    { label: 'Les Trois-Îlets', lat: 14.5391, lon: -61.0339 },
    { label: 'Saint-Pierre', lat: 14.7429, lon: -61.1757 },
    { label: 'Montagne Pelée', lat: 14.8091, lon: -61.1656 },
  ],
  guyane: [
    { label: 'Cayenne', lat: 4.9372, lon: -52.326 },
    { label: 'Kourou', lat: 5.1611, lon: -52.6498 },
    { label: 'St-Laurent-du-Maroni', lat: 5.501, lon: -54.0294 },
  ],
  mayotte: [
    { label: 'Mamoudzou', lat: -12.7809, lon: 45.2279 },
    { label: 'Dzaoudzi', lat: -12.7887, lon: 45.2571 },
    { label: 'Bouéni', lat: -12.9025, lon: 45.0772 },
  ],
  saint_martin: [
    { label: 'Marigot', lat: 18.0675, lon: -63.0825 },
    { label: 'Grand-Case', lat: 18.1008, lon: -63.0558 },
    { label: 'Baie Orientale', lat: 18.0865, lon: -63.0195 },
  ],
  saint_barthelemy: [
    { label: 'Gustavia', lat: 17.899, lon: -62.838 },
    { label: 'Saint-Jean', lat: 17.9022, lon: -62.8422 },
    { label: 'Lorient', lat: 17.9056, lon: -62.8256 },
  ],
  spm: [
    { label: 'Saint-Pierre', lat: 46.7778, lon: -56.1773 },
    { label: 'Miquelon', lat: 47.0992, lon: -56.3792 },
  ],
};

export function Sidebar({
  activeTerritoryId,
  onChangeTerritory,
  selectionMode,
  onChangeSelectionMode,
  freeSizeM,
  onChangeFreeSizeM,
  selectedParcels,
  multiSelect,
  onToggleMultiSelect,
  onRemoveParcel,
  onClearParcels,
  onSelectSearchResult,
  onSelectSearchParcel,
  options,
  onChangeOptions,
  onGenerate,
  job,
  activeExport,
  historyCount,
  cacheStats,
  onClearCache,
  onOpenHistory,
  onOpenGuide,
  onFitMap,
}: SidebarProps) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [openPanel, setOpenPanel] = useState(0);
  const searchBoxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setResults([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    const t = setTimeout(async () => {
      setSearching(true);
      try {
        const res = await searchLocation(q);
        if (cancelled) return;
        if (res.type === 'parcel') {
          onSelectSearchParcel(res.parcel);
          setResults([]);
          setDropdownOpen(false);
        } else {
          setResults(res.results);
          setDropdownOpen(res.results.length > 0);
        }
      } catch {
        if (!cancelled) setResults([]);
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, 280);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [query]);

  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (searchBoxRef.current && !searchBoxRef.current.contains(e.target as Node)) {
        setDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);

  const totalArea = useMemo(
    () => selectedParcels.reduce((acc, p) => acc + (p.contenance || p.area_geom_m2 || 0), 0),
    [selectedParcels]
  );

  const effectiveStep = useMemo(
    () => Math.max(options.inner_step_m, options.inner_size_m / 520),
    [options.inner_step_m, options.inner_size_m]
  );

  const estTrianglesK = useMemo(() => {
    const nIn = Math.round(options.inner_size_m / effectiveStep);
    const tIn = nIn * nIn * 2;
    const nOut =
      options.outer_size_m > 6000
        ? Math.round(210 + Math.min(1, (options.outer_size_m - 6000) / 14000) * 170)
        : 205;
    const tOut = options.outer_enabled ? nOut * nOut * 2 : 0;
    const tBat = options.buildings_mode === 'none' ? 0 : 12000;
    return Math.round((tIn + tOut + tBat) / 1000);
  }, [options.inner_size_m, options.outer_enabled, options.outer_size_m, options.buildings_mode, effectiveStep]);

  const isRunning = job?.status === 'running';
  const canGenerate = selectedParcels.length > 0 && !isRunning;
  const isFree = selectionMode !== 'parcel';
  const activeTerritory = getTerritoryById(activeTerritoryId);
  const presets = PRESETS_BY_TERRITORY[activeTerritory.id] || PRESETS_BY_TERRITORY.metro;
  const activeVerticalCrs =
    activeTerritory.id === 'border' ||
    selectedParcels[0]?.source?.includes('Mapterhorn') ||
    selectedParcels[0]?.source?.includes('AWS')
      ? 'IGN69 / EGM'
      : selectedParcels[0]?.vertical_crs || activeTerritory.verticalCrs;

  return (
    <aside className="flex h-full w-[356px] shrink-0 flex-col border-r border-[#232a36] bg-[#13171e] text-[#edf0f4]">
      {/* En-tête */}
      <div className="flex items-center justify-between border-b border-[#212834] px-4 py-3.5">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-[#f97316]/35 bg-[#f97316]/12 text-[#fb923c]">
            <Mountain className="h-4.5 w-4.5" />
          </div>
          <div>
            <div className="flex items-center gap-1.5">
              <h1 className="text-[14px] font-semibold tracking-tight text-white">Parcelle 3D</h1>
              <span className="rounded bg-[#2dd4bf]/15 px-1.5 py-0.2 text-[9px] font-semibold tracking-tight text-[#5eead4]">
                FR·DOM·EU
              </span>
            </div>
            <p className="text-[10.5px] text-[#838fa1]">Modèles 3D topographiques</p>
          </div>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onOpenHistory}
            title="Modèles déjà générés"
            className="relative flex h-8 w-8 items-center justify-center rounded-lg border border-transparent text-[#98a3b5] transition hover:border-[#2c3442] hover:bg-[#1c222c] hover:text-white"
          >
            <History className="h-4 w-4" />
            {historyCount > 0 && (
              <span className="font-mono-num absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-[#2dd4bf] px-1 text-[9px] font-bold text-[#0e141a]">
                {historyCount}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={onOpenGuide}
            title="Guide d'import Twinmotion & Windows"
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-transparent text-[#98a3b5] transition hover:border-[#2c3442] hover:bg-[#1c222c] hover:text-white"
          >
            <BookOpen className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Sélecteur de territoire (France métropolitaine + DROM-COM) */}
      <div className="border-b border-[#212834] bg-[#10141b] px-4 py-2">
        <label className="relative flex items-center">
          <Globe className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[#5eead4]" />
          <select
            aria-label="Territoire IGN"
            value={activeTerritory.id}
            onChange={(e) => {
              setQuery('');
              setResults([]);
              setDropdownOpen(false);
              onChangeTerritory(e.target.value as TerritoryId);
            }}
            className="w-full cursor-pointer appearance-none rounded-lg border border-[#2a3240] bg-[#161b24] py-1.5 pr-7 pl-8 text-[11.5px] font-medium text-white outline-none transition hover:border-[#3c475a] focus:border-[#2dd4bf]/70"
          >
            {TERRITORIES.map((t) => (
              <option key={t.id} value={t.id} className="bg-[#161b24] text-white">
                {t.shortName} — {t.lidarNote}
              </option>
            ))}
          </select>
          <ChevronDown className="pointer-events-none absolute right-2 h-3.5 w-3.5 text-[#838fa1]" />
        </label>
        {!activeTerritory.hasCadastre && (
          <p className="mt-1.5 rounded-md border border-amber-400/25 bg-amber-400/8 px-2 py-1 text-[10px] leading-snug text-amber-200/90">
            {activeTerritory.id === 'border'
              ? 'Mode « Zone libre » actif (périmètre élargi +50 km) : relief IGN / Mapterhorn + imagerie Europe. Cadastre et bâti BD TOPO limités au côté français.'
              : 'Cadastre IGN non publié ici : utilisez le mode « Zone libre » (relief RGE ALTI + bâti BD TOPO actifs).'}
          </p>
        )}
      </div>

      {/* Corps défilant : accordéons empilés, seule la sélection est ouverte */}
      <div className="studio-scroll flex-1 space-y-2 overflow-y-auto px-3 py-3">
        <section className="overflow-hidden rounded-xl border border-[#252d39] bg-[#10141a]">
          <button type="button" aria-expanded={openPanel === 0} aria-controls={`sidebar-panel-${ 0 }`}
            onClick={() => setOpenPanel((current) => current === 0 ? -1 : 0)}
            className={`flex w-full items-center justify-between gap-3 px-3 py-3 text-left text-[11px] font-semibold tracking-wide transition hover:bg-[#171d27] ${openPanel === 0 ? 'text-white' : 'text-[#b7c0ce]'}`}>
            <span className="flex items-center gap-2"><MapPin className="h-4 w-4" /><span>1. Sélectionner une parcelle</span></span>
            {openPanel === 0 ? <ChevronDown className="h-4 w-4 shrink-0 text-[#2dd4bf]" /> : <ChevronRight className="h-4 w-4 shrink-0 text-[#838fa1]" />}
          </button>
          {openPanel === 0 && (
            <div id={`sidebar-panel-${ 0 }`} className="border-t border-[#252d39] p-3">
              <div className="space-y-3">
<div className="flex items-center justify-between gap-2">
            <div className="flex rounded-md border border-[#28303e] bg-[#0f1319] p-0.5 text-[10px]">
              <button
                type="button"
                onClick={() => onChangeSelectionMode('parcel')}
                className={`rounded px-2 py-0.5 font-medium transition ${
                  !isFree ? 'bg-[#252d3b] text-white' : 'text-[#8792a4] hover:text-white'
                }`}
              >
                Parcelles
              </button>
              <button
                type="button"
                onClick={() => onChangeSelectionMode('free_point')}
                className={`rounded px-2 py-0.5 font-medium transition ${
                  isFree ? 'bg-[#f97316]/22 text-[#fed7aa]' : 'text-[#8792a4] hover:text-white'
                }`}
              >
                Zone libre
              </button>
            </div>
          </div>

          {!isFree ? (
            <div className="flex items-center justify-end">
              <button
                type="button"
                onClick={onToggleMultiSelect}
                className={`flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10px] font-medium transition ${
                  multiSelect
                    ? 'border-[#f97316]/60 bg-[#f97316]/16 text-[#fed7aa]'
                    : 'border-[#28303e] bg-[#181d26] text-[#909bad] hover:text-white'
                }`}
              >
                <Plus className="h-3 w-3" />
                Multi-parcelle
              </button>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-[#f97316]/30 bg-[#171a20] p-1.5 text-[10.5px]">
              <div className="flex gap-1">
                <button
                  type="button"
                  onClick={() => onChangeSelectionMode('free_point')}
                  className={`flex items-center gap-1 rounded-md px-2 py-1 font-medium transition ${
                    selectionMode === 'free_point'
                      ? 'bg-[#f97316]/22 text-[#fed7aa]'
                      : 'text-[#8e99ab] hover:text-white'
                  }`}
                >
                  <Square className="h-3 w-3" />
                  Carré
                </button>
                <button
                  type="button"
                  onClick={() => onChangeSelectionMode('free_rect')}
                  className={`flex items-center gap-1 rounded-md px-2 py-1 font-medium transition ${
                    selectionMode === 'free_rect'
                      ? 'bg-[#f97316]/22 text-[#fed7aa]'
                      : 'text-[#8e99ab] hover:text-white'
                  }`}
                >
                  <SquareDashedMousePointer className="h-3 w-3" />
                  Tracer
                </button>
              </div>
              {selectionMode === 'free_point' ? (
                <div className="flex items-center gap-1">
                  {[25, 40, 80, 150].map((sz) => (
                    <button
                      key={sz}
                      type="button"
                      onClick={() => onChangeFreeSizeM(sz)}
                      className={`font-mono-num rounded px-1.5 py-0.5 text-[10px] transition ${
                        freeSizeM === sz ? 'bg-[#2a3342] text-white' : 'text-[#8792a4] hover:text-white'
                      }`}
                    >
                      {sz}m
                    </button>
                  ))}
                </div>
              ) : (
                <span className="pr-1 text-[10px] text-[#9aa4b4]">Glisser sur la carte</span>
              )}
            </div>
          )}

          <div ref={searchBoxRef} className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[#6e798b]" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onFocus={() => results.length > 0 && setDropdownOpen(true)}
              placeholder="Adresse, commune, GPS ou IDU…"
              className="w-full rounded-lg border border-[#2a3240] bg-[#0f1319] py-2 pr-8 pl-8 text-xs text-white placeholder-[#636e80] outline-none transition focus:border-[#f97316]/70"
            />
            {searching ? (
              <Loader2 className="absolute top-1/2 right-2.5 h-3.5 w-3.5 -translate-y-1/2 animate-spin text-[#8e99ab]" />
            ) : (
              query && (
                <button
                  type="button"
                  onClick={() => {
                    setQuery('');
                    setResults([]);
                    setDropdownOpen(false);
                  }}
                  className="absolute top-1/2 right-2 -translate-y-1/2 text-[#6e798b] hover:text-white"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )
            )}

            {dropdownOpen && results.length > 0 && (
              <div className="absolute right-0 left-0 z-30 mt-1 max-h-56 overflow-y-auto rounded-lg border border-[#2f3848] bg-[#151a22] p-1 shadow-2xl">
                {results.map((r, i) => (
                  <button
                    key={`${r.lat}-${r.lon}-${i}`}
                    type="button"
                    onClick={() => {
                      onSelectSearchResult(r);
                      setQuery(r.label);
                      setDropdownOpen(false);
                    }}
                    className="flex w-full items-start gap-2 rounded-md px-2.5 py-2 text-left transition hover:bg-[#222936]"
                  >
                    <MapPin className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${r.is_foreign ? 'text-[#5eead4]' : 'text-[#fb923c]'}`} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-xs font-medium text-white">{r.label}</span>
                        {r.is_foreign && (
                          <span className="shrink-0 rounded bg-[#2dd4bf]/15 px-1 text-[9px] font-semibold text-[#5eead4]">
                            {r.lat >= 30 ? 'EU' : 'INT'}
                          </span>
                        )}
                      </div>
                      {r.context && <div className="truncate text-[10.5px] text-[#838fa1]">{r.context}</div>}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>

          {selectedParcels.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[#2b3342] bg-[#10141a] p-3">
              <p className="text-[11.5px] leading-relaxed text-[#8f9aad]">
                {isFree
                  ? selectionMode === 'free_rect'
                    ? 'Cliquez-glissez sur la carte IGN pour délimiter votre zone libre.'
                    : `Cliquez sur la carte pour placer un carré libre de ${freeSizeM}×${freeSizeM} m (sans cadastre).`
                  : 'Cliquez directement sur une parcelle de la carte IGN, ou explorez un secteur :'}
              </p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {presets.map((pr) => (
                  <button
                    key={pr.label}
                    type="button"
                    onClick={() =>
                      onSelectSearchResult({
                        label: pr.label,
                        lat: pr.lat,
                        lon: pr.lon,
                        is_foreign: activeTerritory.id === 'border',
                      })
                    }
                    className="rounded-md border border-[#2a3240] bg-[#181d26] px-2 py-1 text-[10.5px] text-[#c2cad6] transition hover:border-[#f97316]/50 hover:text-white"
                  >
                    {pr.label}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="space-y-2 rounded-xl border border-[#f97316]/35 bg-[#171a20] p-2.5">
              <div className="flex items-center justify-between px-0.5">
                <span className="truncate text-xs font-semibold text-white">
                  {selectedParcels[0].nom_com}
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onFitMap('parcel')}
                    className="text-[10.5px] text-[#fb923c] hover:underline"
                  >
                    Centrer
                  </button>
                  <button
                    type="button"
                    onClick={onClearParcels}
                    title="Tout désélectionner"
                    className="text-[#798497] hover:text-rose-300"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <div className="max-h-24 space-y-1 overflow-y-auto">
                {selectedParcels.map((p) => (
                  <div
                    key={p.idu}
                    className="flex items-center justify-between rounded-lg bg-[#10141a] px-2.5 py-1.5 text-[11px]"
                  >
                    <div className="min-w-0">
                      <span className="font-semibold text-[#fed7aa]">
                        {p.is_free_zone ? p.label : `Parcelle ${p.label}`}
                      </span>
                      <span className="font-mono-num ml-2 text-[#8d98aa]">
                        {Math.round(p.contenance || p.area_geom_m2).toLocaleString('fr-FR')} m²
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => onRemoveParcel(p.idu)}
                      className="text-[#6d788b] hover:text-white"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>

              <div className="flex items-center justify-between border-t border-[#242b37] px-0.5 pt-2 text-[10.5px]">
                <span className="font-mono-num text-[#c2cad6]">
                  {selectedParcels.length > 1
                    ? `${selectedParcels.length} parcelles · ${Math.round(totalArea).toLocaleString('fr-FR')} m²`
                    : selectedParcels[0].elevation_m != null
                    ? `Alt. ${selectedParcels[0].elevation_m.toFixed(1)} m ${activeVerticalCrs}`
                    : `${Math.round(totalArea).toLocaleString('fr-FR')} m²`}
                </span>
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                    selectedParcels[0].lidar_hd
                      ? 'bg-[#2dd4bf]/14 text-[#5eead4]'
                      : 'bg-amber-400/14 text-amber-200'
                  }`}
                >
                  <CheckCircle2 className="h-3 w-3" />
                  {selectedParcels[0].lidar_hd
                    ? 'LiDAR HD 50 cm'
                    : selectedParcels[0].source || 'RGE ALTI 1 m'}
                </span>
              </div>
            </div>
          )}
              </div>
            </div>
          )}
        </section>
        <section className="overflow-hidden rounded-xl border border-[#252d39] bg-[#10141a]">
          <button type="button" aria-expanded={openPanel === 1} aria-controls={`sidebar-panel-${ 1 }`}
            onClick={() => setOpenPanel((current) => current === 1 ? -1 : 1)}
            className={`flex w-full items-center justify-between gap-3 px-3 py-3 text-left text-[11px] font-semibold tracking-wide transition hover:bg-[#171d27] ${openPanel === 1 ? 'text-white' : 'text-[#b7c0ce]'}`}>
            <span className="flex items-center gap-2"><Mountain className="h-4 w-4" /><span>2. Ajouter du contexte</span></span>
            {openPanel === 1 ? <ChevronDown className="h-4 w-4 shrink-0 text-[#2dd4bf]" /> : <ChevronRight className="h-4 w-4 shrink-0 text-[#838fa1]" />}
          </button>
          {openPanel === 1 && (
            <div id={`sidebar-panel-${ 1 }`} className="border-t border-[#252d39] p-3">
              <div className="space-y-2.5">
<div className="flex items-center justify-between">
            <h2 className="text-[11px] font-semibold tracking-wider text-[#8e99ab] uppercase">
              2. Double zone terrain
            </h2>
            <span className="font-mono-num text-[10px] text-[#758094]">~{estTrianglesK}k tris</span>
          </div>

          <div className="space-y-2 rounded-xl border border-[#222936] bg-[#10141a] p-3">
            <div className="flex items-center justify-between text-xs">
              <span className="flex items-center gap-1.5 font-medium text-[#e3e8ef]">
                <span className="h-2 w-2 rounded-full bg-[#2dd4bf]" />
                Cœur haute précision
              </span>
              <span className="font-mono-num font-semibold text-[#5eead4]">
                {options.inner_size_m} × {options.inner_size_m} m
              </span>
            </div>
            <input
              type="range"
              min={150}
              max={800}
              step={25}
              value={options.inner_size_m}
              onChange={(e) => onChangeOptions({ inner_size_m: Number(e.target.value) })}
              className="studio-slider slider-teal"
            />
            <div className="flex items-center justify-between gap-1 pt-0.5">
              <span className="text-[10.5px] text-[#838fa1]">Pas du maillage</span>
              <div className="flex rounded-md border border-[#262e3c] bg-[#161b23] p-0.5 text-[10.5px]">
                {[
                  { v: 1.5, l: '1,5 m' },
                  { v: 1.0, l: '1,0 m' },
                  { v: 0.5, l: '0,5 m' },
                ].map((opt) => (
                  <button
                    key={opt.v}
                    type="button"
                    onClick={() => onChangeOptions({ inner_step_m: opt.v })}
                    className={`rounded px-2 py-0.5 font-medium transition ${
                      options.inner_step_m === opt.v
                        ? 'bg-[#2dd4bf]/20 text-[#99f6e4]'
                        : 'text-[#8792a4] hover:text-white'
                    }`}
                  >
                    {opt.l}
                  </button>
                ))}
              </div>
            </div>
            <label className="flex cursor-pointer items-center justify-between pt-1 text-[10.5px] text-[#aeb8c7]">
              <span>Normal map 50 cm (détail sans alourdir)</span>
              <input
                type="checkbox"
                checked={options.normal_map}
                onChange={(e) => onChangeOptions({ normal_map: e.target.checked })}
                className="h-3.5 w-3.5 rounded accent-[#2dd4bf]"
              />
            </label>
            {effectiveStep > options.inner_step_m + 0.04 && (
              <p className="text-[10px] text-[#7c8799]">
                Pas ajusté à {effectiveStep.toFixed(2)} m (plafond 520×520 pts).
              </p>
            )}
          </div>

          {/* Sol de la parcelle */}
          <div className="space-y-1.5 rounded-xl border border-[#222936] bg-[#10141a] p-2.5 text-[11px]">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[#c5cedb]">Sol de la parcelle</span>
              <select
                value={options.parcel_terrain_mode}
                onChange={(e) =>
                  onChangeOptions({
                    parcel_terrain_mode: e.target.value as BuildOptions['parcel_terrain_mode'],
                  })
                }
                className="rounded-lg border border-[#2a3240] bg-[#161b23] px-2 py-1 text-[10.5px] text-white outline-none focus:border-[#2dd4bf]/60"
              >
                <option value="separate">Séparé (masquable 1 clic)</option>
                <option value="merged">Fusionné au cœur HD</option>
                <option value="cutout">Évidé (trou propre)</option>
                <option value="flatten">Aplani (plateforme)</option>
              </select>
            </div>
            {options.parcel_terrain_mode === 'flatten' && (
              <div className="flex items-center justify-between gap-2 pt-1">
                <span className="text-[10px] text-[#8d98aa]">Alt. plateforme (m {activeVerticalCrs})</span>
                <input
                  type="number"
                  step={0.1}
                  placeholder={
                    selectedParcels[0]?.elevation_m != null
                      ? `Auto (${selectedParcels[0].elevation_m.toFixed(1)})`
                      : 'Auto (médiane)'
                  }
                  value={options.parcel_pad_z_m ?? ''}
                  onChange={(e) =>
                    onChangeOptions({
                      parcel_pad_z_m: e.target.value === '' ? null : Number(e.target.value),
                    })
                  }
                  className="font-mono-num w-28 rounded-md border border-[#2a3240] bg-[#0f1319] px-2 py-1 text-right text-[10.5px] text-white outline-none focus:border-[#2dd4bf]/60"
                />
              </div>
            )}
          </div>

          <div className="space-y-2 rounded-xl border border-[#222936] bg-[#10141a] p-3">
            <div className="flex items-center justify-between">
              <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-[#e3e8ef]">
                <input
                  type="checkbox"
                  checked={options.outer_enabled}
                  onChange={(e) => onChangeOptions({ outer_enabled: e.target.checked })}
                  className="h-3.5 w-3.5 rounded accent-[#f97316]"
                />
                Grand versant montagne
              </label>
              {options.outer_enabled && (
                <span className="font-mono-num text-xs font-semibold text-[#cbd5e1]">
                  {(options.outer_size_m / 1000).toFixed(2).replace(/\.?0+$/, '')} km
                </span>
              )}
            </div>
            {options.outer_enabled && (
              <>
                <input
                  type="range"
                  min={1000}
                  max={20000}
                  step={250}
                  value={options.outer_size_m}
                  onChange={(e) => onChangeOptions({ outer_size_m: Number(e.target.value) })}
                  className="studio-slider"
                />
                <div className="flex items-center justify-between text-[10.5px] text-[#aeb8c7]">
                  <label className="flex cursor-pointer items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={options.harmonize_ortho}
                      onChange={(e) => onChangeOptions({ harmonize_ortho: e.target.checked })}
                      className="h-3 w-3 rounded accent-[#f97316]"
                    />
                    Harmoniser couleurs ortho
                  </label>
                  {selectedParcels.length > 0 && (
                    <button
                      type="button"
                      onClick={() => onFitMap('outer')}
                      className="text-[10px] text-[#aeb8c7] hover:text-white hover:underline"
                    >
                      Voir emprise
                    </button>
                  )}
                </div>
              </>
            )}
          </div>

          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-[#b4becd]">BD ORTHO</span>
            <div className="flex rounded-lg border border-[#262e3c] bg-[#10141a] p-0.5 text-[10px]">
              {[
                { v: 1024, l: '1K' },
                { v: 2048, l: '2K' },
                { v: 3072, l: '3K' },
                { v: 4096, l: '4K' },
                { v: 6144, l: '6K' },
              ].map((opt) => (
                <button
                  key={opt.v}
                  type="button"
                  onClick={() => onChangeOptions({ ortho_px: opt.v })}
                  className={`rounded-md px-2 py-1 font-medium transition ${
                    options.ortho_px === opt.v
                      ? 'bg-[#252d3b] text-white'
                      : 'text-[#8792a4] hover:text-white'
                  }`}
                >
                  {opt.l}
                </button>
              ))}
            </div>
          </div>

          {activeTerritory.hasBorders && (
            <div className="rounded-xl border border-[#222936] bg-[#10141a] p-2.5">
              <label className="flex cursor-pointer items-center justify-between gap-2 text-[10.5px] text-[#c5cedb]">
                <span>Imagerie frontalière HD (Esri)</span>
                <input
                  type="checkbox"
                  checked={Boolean(options.border_imagery_esri)}
                  onChange={(e) => onChangeOptions({ border_imagery_esri: e.target.checked })}
                  className="h-3.5 w-3.5 rounded accent-[#2dd4bf]"
                />
              </label>
              <p className="mt-1 text-[9.5px] leading-snug text-[#7c8799]">
                {options.border_imagery_esri
                  ? 'Esri World Imagery (~0,5–1 m) actif hors France · soumis aux CGU Esri (usage commercial non garanti).'
                  : 'Décoché : 100 % open-data hors France (Mapterhorn / IGN SPOT / PNOA, usage commercial libre).'}
              </p>
            </div>
          )}
              </div>
            </div>
          )}
        </section>
        <section className="overflow-hidden rounded-xl border border-[#252d39] bg-[#10141a]">
          <button type="button" aria-expanded={openPanel === 2} aria-controls={`sidebar-panel-${ 2 }`}
            onClick={() => setOpenPanel((current) => current === 2 ? -1 : 2)}
            className={`flex w-full items-center justify-between gap-3 px-3 py-3 text-left text-[11px] font-semibold tracking-wide transition hover:bg-[#171d27] ${openPanel === 2 ? 'text-white' : 'text-[#b7c0ce]'}`}>
            <span className="flex items-center gap-2"><Building2 className="h-4 w-4" /><span>3. Bâtiments et végétation</span></span>
            {openPanel === 2 ? <ChevronDown className="h-4 w-4 shrink-0 text-[#2dd4bf]" /> : <ChevronRight className="h-4 w-4 shrink-0 text-[#838fa1]" />}
          </button>
          {openPanel === 2 && (
            <div id={`sidebar-panel-${ 2 }`} className="border-t border-[#252d39] p-3">
              <div className="space-y-2.5">
<div className="grid grid-cols-3 gap-1 rounded-lg border border-[#262e3c] bg-[#10141a] p-1 text-[11px]">
            {(
              [
                ['lod2', 'Toits LiDAR'],
                ['lod1', 'Blocs LOD1'],
                ['none', 'Aucun'],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() => onChangeOptions({ buildings_mode: val })}
                className={`rounded-md py-1.5 font-medium transition ${
                  options.buildings_mode === val
                    ? 'bg-[#252d3b] text-white shadow-sm'
                    : 'text-[#8792a4] hover:text-white'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {options.buildings_mode !== 'none' && (
            <div className="space-y-2.5 text-[11px]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[#b4becd]">Apparence</span>
                <select
                  value={options.buildings_style}
                  onChange={(e) =>
                    onChangeOptions({ buildings_style: e.target.value as BuildOptions['buildings_style'] })
                  }
                  className="rounded-lg border border-[#2a3240] bg-[#10141a] px-2 py-1 text-[10.5px] text-white outline-none focus:border-[#f97316]/60"
                >
                  <option value="textured">Toits ortho + matériaux murs</option>
                  <option value="procedural">Façades alpines procédurales</option>
                  <option value="maquette">Maquette unie (neutre)</option>
                </select>
              </div>

              {options.buildings_mode === 'lod2' && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[10.5px]">
                    <span className="text-[#b4becd]">Débord de toit (rives)</span>
                    <span className="font-mono-num text-white">
                      {options.roof_overhang_m === 0 ? 'Aucun' : `${options.roof_overhang_m.toFixed(2)} m`}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={0.8}
                    step={0.05}
                    value={options.roof_overhang_m}
                    onChange={(e) => onChangeOptions({ roof_overhang_m: Number(e.target.value) })}
                    className="studio-slider"
                  />
                </div>
              )}

              <div className="flex items-center justify-between gap-2">
                <span className="text-[#b4becd]">Bâti sur la parcelle</span>
                <select
                  value={options.parcel_buildings}
                  onChange={(e) =>
                    onChangeOptions({ parcel_buildings: e.target.value as BuildOptions['parcel_buildings'] })
                  }
                  className="rounded-lg border border-[#2a3240] bg-[#10141a] px-2 py-1 text-[10.5px] text-white outline-none focus:border-[#f97316]/60"
                >
                  <option value="separate">Groupe séparé (masquable)</option>
                  <option value="exclude">Exclure de l'export</option>
                </select>
              </div>

              {options.outer_enabled && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-[#222936] bg-[#10141a] px-2.5 py-1.5">
                  <label className="flex cursor-pointer items-center gap-1.5 text-[10.5px] text-[#cfd6e0]">
                    <input
                      type="checkbox"
                      checked={options.distant_buildings}
                      onChange={(e) => onChangeOptions({ distant_buildings: e.target.checked })}
                      className="h-3.5 w-3.5 rounded accent-[#f97316]"
                    />
                    Couronne LOD1 lointaine
                  </label>
                  {options.distant_buildings && (
                    <select
                      value={options.distant_radius_m}
                      onChange={(e) => onChangeOptions({ distant_radius_m: Number(e.target.value) })}
                      className="font-mono-num min-w-[74px] rounded border border-[#2a3240] bg-[#161b23] px-2 py-0.5 text-[10px] text-[#d5dce6] outline-none"
                    >
                      <option value={800}>800 m</option>
                      <option value={1200}>1,2 km</option>
                      <option value={1800}>1,8 km</option>
                    </select>
                  )}
                </div>
              )}
            </div>
          )}

          <label className="flex cursor-pointer items-start justify-between gap-2.5 rounded-lg border border-[#222936] bg-[#10141a] px-2.5 py-2 text-[11px] text-[#cfd6e0]">
            <div className="flex items-start gap-2">
              <Trees className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400/80" />
              <div>
                <div>Repères arbres (MNH LiDAR)</div>
                <div className="text-[9.5px] text-[#7c8799]">
                  Nœuds individuels pour <em>Replace Object</em> Twinmotion
                </div>
              </div>
            </div>
            <input
              type="checkbox"
              checked={options.include_trees}
              onChange={(e) => onChangeOptions({ include_trees: e.target.checked })}
              className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded accent-emerald-400"
            />
          </label>

          <label className="flex cursor-pointer items-center justify-between rounded-lg border border-[#222936] bg-[#10141a] px-2.5 py-2 text-[11px] text-[#cfd6e0]">
            <span>Contour 3D + nappe de parcelle</span>
            <input
              type="checkbox"
              checked={options.show_parcel_markers}
              onChange={(e) => onChangeOptions({ show_parcel_markers: e.target.checked })}
              className="h-3.5 w-3.5 rounded accent-[#f97316]"
            />
          </label>
              </div>
            </div>
          )}
        </section>
        <section className="overflow-hidden rounded-xl border border-[#252d39] bg-[#10141a]">
          <button type="button" aria-expanded={openPanel === 3} aria-controls={`sidebar-panel-${ 3 }`}
            onClick={() => setOpenPanel((current) => current === 3 ? -1 : 3)}
            className={`flex w-full items-center justify-between gap-3 px-3 py-3 text-left text-[11px] font-semibold tracking-wide transition hover:bg-[#171d27] ${openPanel === 3 ? 'text-white' : 'text-[#b7c0ce]'}`}>
            <span className="flex items-center gap-2"><Archive className="h-4 w-4" /><span>4. Options avancées & cache</span></span>
            {openPanel === 3 ? <ChevronDown className="h-4 w-4 shrink-0 text-[#2dd4bf]" /> : <ChevronRight className="h-4 w-4 shrink-0 text-[#838fa1]" />}
          </button>
          {openPanel === 3 && (
            <div id={`sidebar-panel-${ 3 }`} className="border-t border-[#252d39] p-3">
              <div className="space-y-3">
<div className="mt-3 space-y-3 text-[11px]">
              <div className="space-y-1.5">
                <div className="flex justify-between">
                  <span className="text-[#b4becd]">Exagération du relief</span>
                  <span className="font-mono-num text-white">{options.exaggeration.toFixed(2)}×</span>
                </div>
                <input
                  type="range"
                  min={1.0}
                  max={2.0}
                  step={0.04}
                  value={options.exaggeration}
                  onChange={(e) => onChangeOptions({ exaggeration: Number(e.target.value) })}
                  className="studio-slider"
                />
                <div className="flex justify-between text-[10px] text-[#737e91]">
                  <span>1.0× réel (Twinmotion)</span>
                  <button
                    type="button"
                    onClick={() => onChangeOptions({ exaggeration: 1.68 })}
                    className="hover:text-[#cbd5e1] hover:underline"
                  >
                    1.68× (style Ski Chart)
                  </button>
                </div>
              </div>

              <label className="flex cursor-pointer items-start justify-between gap-3">
                <div>
                  <div className="text-[#cfd6e0]">Masques PNG dans le .ZIP</div>
                  <div className="text-[9.5px] text-[#7b8699]">
                    Routes, cours d’eau, canopée MNH et parcelle (1024 px).
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={options.export_masks}
                  onChange={(e) => onChangeOptions({ export_masks: e.target.checked })}
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded accent-[#f97316]"
                />
              </label>

              <label className="flex cursor-pointer items-start justify-between gap-3">
                <div>
                  <div className="text-[#cfd6e0]">Altitude relative à la parcelle</div>
                  <div className="text-[9.5px] text-[#7b8699]">
                    Place la parcelle à Y = 0 (recommandé Twinmotion).
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={options.relative_altitude}
                  onChange={(e) => onChangeOptions({ relative_altitude: e.target.checked })}
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded accent-[#f97316]"
                />
              </label>

              <label className="flex cursor-pointer items-start justify-between gap-3">
                <div>
                  <div className="text-[#cfd6e0]">Socle diorama fermé</div>
                  <div className="text-[9.5px] text-[#7b8699]">
                    Jupe sombre sur le bord extérieur (rendu maquette).
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={options.diorama_plinth}
                  onChange={(e) => onChangeOptions({ diorama_plinth: e.target.checked })}
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded accent-[#f97316]"
                />
              </label>

              {cacheStats && (
                <div className="flex items-center justify-between rounded-lg border border-[#222936] bg-[#10141a] px-2.5 py-2 text-[10.5px]">
                  <div className="flex items-center gap-1.5 text-[#9aa4b4]">
                    <Database className="h-3.5 w-3.5 text-[#2dd4bf]/80" />
                    <span className="font-mono-num">
                      Cache IGN : {cacheStats.files} fich. · {cacheStats.size_mb.toFixed(1)} Mo
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={cacheStats.files === 0}
                    onClick={onClearCache}
                    className="rounded border border-[#2d3646] px-2 py-0.5 text-[10px] text-[#cbd3df] transition hover:bg-[#1e2531] hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    Vider
                  </button>
                </div>
              )}
            </div>
              </div>
            </div>
          )}
        </section>
      </div>

            {/* Pied fixe */}
      <div className="space-y-2.5 border-t border-[#222936] bg-[#10141a] p-4">
        {job?.status === 'running' && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className="truncate pr-2 text-[#cbd3df]">{job.message}</span>
              <span className="font-mono-num shrink-0 text-[#8e99ab]">{job.elapsed_s.toFixed(0)} s</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#222a37]">
              <div
                className="h-full rounded-full bg-gradient-to-r from-[#2dd4bf] to-[#f97316] transition-all duration-300"
                style={{ width: `${Math.max(4, job.progress)}%` }}
              />
            </div>
          </div>
        )}

        {job?.status === 'error' && (
          <div className="rounded-lg border border-rose-500/35 bg-rose-950/35 px-3 py-2 text-[11px] text-rose-200">
            {job.error || job.message}
          </div>
        )}

        <button
          type="button"
          disabled={!canGenerate}
          onClick={onGenerate}
          className={`flex w-full items-center justify-center gap-2 rounded-xl py-2.5 text-xs font-semibold tracking-wide transition ${
            canGenerate
              ? 'bg-[#f97316] text-white shadow-lg shadow-[#f97316]/20 hover:bg-[#ea580c] active:scale-[0.99]'
              : 'cursor-not-allowed bg-[#202632] text-[#667184]'
          }`}
        >
          {isRunning ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" />
              Génération en cours ({job.progress}%)…
            </>
          ) : (
            <>
              <Sparkles className="h-4 w-4" />
              {selectedParcels.length === 0
                ? isFree
                  ? 'Placez une zone libre'
                  : 'Sélectionnez une parcelle'
                : activeExport
                ? 'Régénérer le modèle 3D'
                : 'Générer le modèle 3D'}
            </>
          )}
        </button>

        {activeExport && !isRunning && (
          <div className="flex gap-2">
            <a
              href={getGlbDownloadUrl(activeExport)}
              download={activeExport.filename}
              onClick={(e) => {
                if (IS_STATIC && !activeExport.glb_url.startsWith('blob:')) {
                  e.preventDefault();
                  void triggerGlbDownload(activeExport);
                }
              }}
              className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[#2dd4bf]/45 bg-[#2dd4bf]/14 py-2 text-xs font-semibold text-[#99f6e4] transition hover:bg-[#2dd4bf]/22"
            >
              <Download className="h-3.5 w-3.5" />
              .GLB ({activeExport.file_size_mb} Mo)
            </a>
            <a
              href={IS_STATIC ? '#' : activeExport.zip_url}
              download={activeExport.filename.replace(/\.glb$/i, '_Twinmotion.zip')}
              onClick={(e) => {
                if (IS_STATIC) {
                  e.preventDefault();
                  void triggerZipDownload(activeExport);
                }
              }}
              title="Pack complet : .GLB + heightmaps 16 bits Landscape + masques PNG + calage + guide Twinmotion"
              className="flex items-center justify-center gap-1 rounded-lg border border-[#2d3646] bg-[#181e28] px-3 py-2 text-xs font-medium text-[#d5dce6] transition hover:bg-[#222a38]"
            >
              <Archive className="h-3.5 w-3.5" />
              Pack .ZIP
            </a>
          </div>
        )}
      </div>
    </aside>
  );
}
