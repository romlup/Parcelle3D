import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import { Crosshair, Layers, Loader2, Maximize2, Minus, Mountain, Plus } from 'lucide-react';
import type { Footprints, ParcelInfo, SelectionMode } from '../types';

interface MapViewProps {
  visible: boolean;
  hasCadastre?: boolean;
  isBorderTerritory?: boolean;
  useEsriImagery?: boolean;
  selectionMode: SelectionMode;
  freeSizeM: number;
  selectedParcels: ParcelInfo[];
  footprints: Footprints | null;
  innerSizeM: number;
  outerEnabled: boolean;
  outerSizeM: number;
  multiSelect: boolean;
  isPicking: boolean;
  pickError: string | null;
  flyToTarget: { lat: number; lon: number; zoom?: number; satellite?: boolean; ts: number } | null;
  fitTrigger: { mode: 'parcel' | 'inner' | 'outer'; ts: number } | null;
  onMapClick: (lat: number, lon: number, shiftKey: boolean) => void;
  onMapRect: (lat1: number, lon1: number, lat2: number, lon2: number) => void;
}

const WMTS_BASE =
  'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}';

const URL_ORTHO = `${WMTS_BASE}&LAYER=HR.ORTHOIMAGERY.ORTHOPHOTOS&STYLE=normal&FORMAT=image/jpeg`;
const URL_PLAN = `${WMTS_BASE}&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&FORMAT=image/png`;
const URL_EUROPE_OPEN = 'https://tiles.mapterhorn.com/imagery/{z}/{x}/{y}.webp';
const URL_EUROPE_ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
const URL_CADASTRE_ORTHO = `${WMTS_BASE}&LAYER=CADASTRALPARCELS.PARCELS&STYLE=bdparcellaire_o&FORMAT=image/png`;
const URL_CADASTRE_PLAN = `${WMTS_BASE}&LAYER=CADASTRALPARCELS.PARCELS&STYLE=bdparcellaire&FORMAT=image/png`;
const URL_LIDAR_SHADOW = `${WMTS_BASE}&LAYER=IGNF_LIDAR-HD_MNT_ELEVATION.ELEVATIONGRIDCOVERAGE.SHADOW&STYLE=normal&FORMAT=image/png`;

export function MapView({
  visible,
  hasCadastre = true,
  isBorderTerritory = false,
  useEsriImagery = false,
  selectionMode,
  freeSizeM,
  selectedParcels,
  footprints,
  innerSizeM,
  outerEnabled,
  outerSizeM,
  multiSelect,
  isPicking,
  pickError,
  flyToTarget,
  fitTrigger,
  onMapClick,
  onMapRect,
}: MapViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const layersRef = useRef<{
    ortho: L.TileLayer;
    europeOpen: L.TileLayer;
    europeEsri: L.TileLayer;
    plan: L.TileLayer;
    cadastre: L.TileLayer;
    lidar: L.TileLayer;
  } | null>(null);
  const parcelGroupRef = useRef<L.LayerGroup | null>(null);
  const footprintGroupRef = useRef<L.LayerGroup | null>(null);
  const clickMarkerRef = useRef<L.CircleMarker | null>(null);
  const dragRectRef = useRef<L.Rectangle | null>(null);
  const dragStartRef = useRef<{ latlng: L.LatLng; pt: L.Point } | null>(null);

  const onMapClickRef = useRef(onMapClick);
  onMapClickRef.current = onMapClick;
  const onMapRectRef = useRef(onMapRect);
  onMapRectRef.current = onMapRect;
  const multiRef = useRef(multiSelect);
  multiRef.current = multiSelect;
  const modeRef = useRef<SelectionMode>(selectionMode);
  modeRef.current = selectionMode;

  const [basemap, setBasemap] = useState<'ortho' | 'europe' | 'plan'>('ortho');
  const prevBorderRef = useRef(isBorderTerritory);
  const [showCadastre, setShowCadastre] = useState(true);
  const [showLidar, setShowLidar] = useState(false);
  const [zoom, setZoom] = useState(17);
  const [cursorCoords, setCursorCoords] = useState<{ lat: number; lon: number } | null>(null);

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = L.map(containerRef.current, {
      center: [45.4599, 6.7308],
      zoom: 17,
      minZoom: 3,
      maxZoom: 20,
      zoomControl: false,
      preferCanvas: true,
    });
    map.attributionControl.setPrefix(false);

    const ortho = L.tileLayer(URL_ORTHO, {
      maxNativeZoom: 19,
      maxZoom: 20,
      attribution: '© IGN Géoplateforme · <a href="https://mapterhorn.com/attribution" target="_blank" rel="noopener noreferrer">© Mapterhorn</a>',
      crossOrigin: true,
    });
    const europeOpen = L.tileLayer(URL_EUROPE_OPEN, {
      tileSize: 256,
      maxNativeZoom: 12,
      maxZoom: 20,
      attribution: '<a href="https://mapterhorn.com/attribution" target="_blank" rel="noopener noreferrer">© Mapterhorn</a> · © IGN Géoplateforme',
      crossOrigin: true,
    });
    const europeEsri = L.tileLayer(URL_EUROPE_ESRI, {
      maxNativeZoom: 18,
      maxZoom: 20,
      attribution: '© Esri, Maxar, Earthstar Geographics · <a href="https://mapterhorn.com/attribution" target="_blank" rel="noopener noreferrer">© Mapterhorn</a>',
      crossOrigin: true,
    });
    const plan = L.tileLayer(URL_PLAN, {
      maxNativeZoom: 18,
      maxZoom: 20,
      attribution: '© IGN Géoplateforme · Licence Ouverte 2.0',
      crossOrigin: true,
    });
    const lidar = L.tileLayer(URL_LIDAR_SHADOW, {
      maxNativeZoom: 16,
      maxZoom: 20,
      opacity: 0.45,
      crossOrigin: true,
    });
    const cadastre = L.tileLayer(URL_CADASTRE_ORTHO, {
      minZoom: 14,
      maxNativeZoom: 19,
      maxZoom: 20,
      opacity: 0.9,
      crossOrigin: true,
    });

    ortho.addTo(map);
    cadastre.addTo(map);

    const footprintGroup = L.layerGroup().addTo(map);
    const parcelGroup = L.layerGroup().addTo(map);

    map.on('zoomend', () => setZoom(map.getZoom()));
    map.on('mousemove', (e: L.LeafletMouseEvent) => {
      setCursorCoords({ lat: e.latlng.lat, lon: e.latlng.lng });
      if (modeRef.current === 'free_rect' && dragStartRef.current) {
        const bounds = L.latLngBounds(dragStartRef.current.latlng, e.latlng);
        if (!dragRectRef.current) {
          dragRectRef.current = L.rectangle(bounds, {
            color: '#fb923c',
            weight: 2,
            dashArray: '5 4',
            fillColor: '#f97316',
            fillOpacity: 0.2,
            interactive: false,
          }).addTo(map);
        } else {
          dragRectRef.current.setBounds(bounds);
        }
      }
    });
    map.on('mouseout', () => setCursorCoords(null));

    map.on('mousedown', (e: L.LeafletMouseEvent) => {
      if (modeRef.current !== 'free_rect' || e.originalEvent.button !== 0) return;
      dragStartRef.current = { latlng: e.latlng, pt: e.containerPoint };
    });

    const finishDrag = (endLatLng?: L.LatLng, endPt?: L.Point) => {
      if (!dragStartRef.current) return;
      const start = dragStartRef.current;
      dragStartRef.current = null;
      if (dragRectRef.current) {
        dragRectRef.current.remove();
        dragRectRef.current = null;
      }
      if (!endLatLng || !endPt) return;
      const dx = Math.abs(endPt.x - start.pt.x);
      const dy = Math.abs(endPt.y - start.pt.y);
      if (dx >= 10 && dy >= 10) {
        onMapRectRef.current(start.latlng.lat, start.latlng.lng, endLatLng.lat, endLatLng.lng);
      }
    };

    map.on('mouseup', (e: L.LeafletMouseEvent) => {
      if (modeRef.current === 'free_rect' && dragStartRef.current) {
        finishDrag(e.latlng, e.containerPoint);
      }
    });

    const onWinUp = () => finishDrag();
    window.addEventListener('mouseup', onWinUp);

    map.on('click', (e: L.LeafletMouseEvent) => {
      if (modeRef.current === 'free_rect') return;
      if (clickMarkerRef.current) clickMarkerRef.current.remove();
      clickMarkerRef.current = L.circleMarker(e.latlng, {
        radius: 6,
        color: '#f97316',
        weight: 2,
        fillColor: '#fff',
        fillOpacity: 0.9,
      }).addTo(map);
      const isShift = Boolean(e.originalEvent?.shiftKey) || multiRef.current;
      onMapClickRef.current(e.latlng.lat, e.latlng.lng, isShift);
    });

    mapRef.current = map;
    layersRef.current = { ortho, europeOpen, europeEsri, plan, cadastre, lidar };
    parcelGroupRef.current = parcelGroup;
    footprintGroupRef.current = footprintGroup;

    const ro = new ResizeObserver(() => map.invalidateSize({ animate: false }));
    ro.observe(containerRef.current);

    return () => {
      window.removeEventListener('mouseup', onWinUp);
      ro.disconnect();
      map.remove();
      mapRef.current = null;
      layersRef.current = null;
    };
  }, []);

  // Curseur & dragging selon le mode de sélection
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const el = map.getContainer();
    if (selectionMode === 'free_rect') {
      map.dragging.disable();
      el.style.cursor = 'crosshair';
    } else if (selectionMode === 'free_point') {
      map.dragging.enable();
      el.style.cursor = 'crosshair';
    } else {
      map.dragging.enable();
      el.style.cursor = '';
    }
    if (dragRectRef.current) {
      dragRectRef.current.remove();
      dragRectRef.current = null;
    }
    dragStartRef.current = null;
  }, [selectionMode]);

  useEffect(() => {
    if (visible && mapRef.current) {
      requestAnimationFrame(() => mapRef.current?.invalidateSize({ animate: false }));
    }
  }, [visible]);

  useEffect(() => {
    if (!isPicking && clickMarkerRef.current) {
      const t = setTimeout(() => {
        clickMarkerRef.current?.remove();
        clickMarkerRef.current = null;
      }, 280);
      return () => clearTimeout(t);
    }
  }, [isPicking]);

  useEffect(() => {
    if (isBorderTerritory !== prevBorderRef.current) {
      prevBorderRef.current = isBorderTerritory;
      setBasemap(isBorderTerritory ? 'europe' : 'ortho');
    }
  }, [isBorderTerritory]);

  useEffect(() => {
    const map = mapRef.current;
    const ly = layersRef.current;
    if (!map || !ly) return;
    for (const l of [ly.ortho, ly.europeOpen, ly.europeEsri, ly.plan]) {
      if (map.hasLayer(l)) map.removeLayer(l);
    }
    if (basemap === 'ortho') {
      ly.ortho.addTo(map).bringToBack();
      ly.cadastre.setUrl(URL_CADASTRE_ORTHO);
      ly.cadastre.setOpacity(0.9);
    } else if (basemap === 'europe') {
      (useEsriImagery ? ly.europeEsri : ly.europeOpen).addTo(map).bringToBack();
      ly.cadastre.setUrl(URL_CADASTRE_ORTHO);
      ly.cadastre.setOpacity(0.85);
    } else {
      ly.plan.addTo(map).bringToBack();
      ly.cadastre.setUrl(URL_CADASTRE_PLAN);
      ly.cadastre.setOpacity(0.65);
    }
  }, [basemap, useEsriImagery]);

  useEffect(() => {
    const map = mapRef.current;
    const ly = layersRef.current;
    if (!map || !ly) return;
    if (showLidar) {
      if (!map.hasLayer(ly.lidar)) ly.lidar.addTo(map);
    } else if (map.hasLayer(ly.lidar)) {
      map.removeLayer(ly.lidar);
    }
    if (showCadastre && hasCadastre) {
      if (!map.hasLayer(ly.cadastre)) ly.cadastre.addTo(map);
      ly.cadastre.setZIndex(4);
    } else if (map.hasLayer(ly.cadastre)) {
      map.removeLayer(ly.cadastre);
    }
  }, [showCadastre, showLidar, hasCadastre]);

  useEffect(() => {
    const group = parcelGroupRef.current;
    if (!group) return;
    group.clearLayers();
    for (const p of selectedParcels) {
      L.geoJSON(p.geometry_wgs84 as GeoJSON.GeoJsonObject, {
        style: {
          color: '#fb923c',
          weight: 2.5,
          dashArray: p.is_free_zone ? '6 4' : undefined,
          fillColor: '#f97316',
          fillOpacity: 0.26,
        },
        interactive: false,
      }).addTo(group);
      const [lon, lat] = p.centroid_wgs84;
      L.tooltip({
        permanent: true,
        direction: 'top',
        offset: [0, -14],
        className: 'parcel-tip',
      })
        .setLatLng([lat, lon])
        .setContent(`<span class="font-semibold">${p.label}</span>`)
        .addTo(group);
    }
  }, [selectedParcels]);

  useEffect(() => {
    const group = footprintGroupRef.current;
    if (!group) return;
    group.clearLayers();
    if (!footprints || selectedParcels.length === 0) return;

    if (footprints.outer && outerEnabled) {
      L.polygon(footprints.outer, {
        color: '#cbd5e1',
        weight: 1.6,
        dashArray: '8 6',
        fillColor: '#94a3b8',
        fillOpacity: 0.03,
        interactive: false,
      }).addTo(group);
    }
    if (footprints.inner) {
      L.polygon(footprints.inner, {
        color: '#2dd4bf',
        weight: 2,
        dashArray: '6 4',
        fillColor: '#14b8a6',
        fillOpacity: 0.05,
        interactive: false,
      }).addTo(group);
    }
  }, [footprints, outerEnabled, selectedParcels.length]);

  useEffect(() => {
    if (!flyToTarget || !mapRef.current) return;
    if (flyToTarget.satellite) setBasemap('europe');
    const map = mapRef.current;
    const zoom = flyToTarget.zoom ?? 17;
    const dist = map.distance(map.getCenter(), [flyToTarget.lat, flyToTarget.lon]);
    if (dist > 80000) {
      map.setView([flyToTarget.lat, flyToTarget.lon], zoom, { animate: false });
    } else {
      map.flyTo([flyToTarget.lat, flyToTarget.lon], zoom, { duration: 0.75 });
    }
  }, [flyToTarget]);

  useEffect(() => {
    if (!fitTrigger || !mapRef.current) return;
    const map = mapRef.current;
    if (fitTrigger.mode === 'outer' && footprints?.outer) {
      map.fitBounds(L.latLngBounds(footprints.outer), { padding: [48, 48], maxZoom: 15 });
    } else if (fitTrigger.mode === 'inner' && footprints?.inner) {
      map.fitBounds(L.latLngBounds(footprints.inner), { padding: [56, 56], maxZoom: 17 });
    } else if (fitTrigger.mode === 'parcel' && selectedParcels.length > 0) {
      const bounds = L.latLngBounds([]);
      for (const p of selectedParcels) bounds.extend(L.geoJSON(p.geometry_wgs84 as GeoJSON.GeoJsonObject).getBounds());
      if (bounds.isValid()) map.fitBounds(bounds, { padding: [110, 110], maxZoom: 18 });
    }
  }, [fitTrigger, footprints, selectedParcels]);

  const hintText =
    selectionMode === 'free_point'
      ? `Zone libre · cliquez sur la carte pour poser un carré de ${freeSizeM}×${freeSizeM} m`
      : selectionMode === 'free_rect'
      ? 'Zone libre · cliquez-glissez sur la carte pour tracer un rectangle'
      : zoom < 15
      ? 'Zoomez pour distinguer les parcelles, puis cliquez pour sélectionner'
      : 'Cliquez sur une parcelle · Maj + clic pour en regrouper plusieurs';

  return (
    <div className={`relative h-full w-full ${visible ? 'block' : 'hidden'}`}>
      <div ref={containerRef} className="h-full w-full" />

      <div className="pointer-events-auto absolute top-4 right-4 z-[500] flex flex-col items-end gap-2">
        <div className="flex items-center rounded-lg border border-[#2c3442] bg-[#12161d]/92 p-1 shadow-xl backdrop-blur-md">
          <button
            type="button"
            onClick={() => setBasemap('ortho')}
            className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
              basemap === 'ortho' ? 'bg-[#262e3b] text-white shadow-sm' : 'text-[#9aa4b4] hover:text-white'
            }`}
          >
            Ortho IGN
          </button>
          <button
            type="button"
            onClick={() => setBasemap('europe')}
            title={useEsriImagery ? 'Imagerie satellite Esri World Imagery' : 'Imagerie satellite mondiale (Mapterhorn open-data)'}
            className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
              basemap === 'europe' ? 'bg-[#262e3b] text-white shadow-sm' : 'text-[#9aa4b4] hover:text-white'
            }`}
          >
            Sat. Monde
          </button>
          <button
            type="button"
            onClick={() => setBasemap('plan')}
            className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
              basemap === 'plan' ? 'bg-[#262e3b] text-white shadow-sm' : 'text-[#9aa4b4] hover:text-white'
            }`}
          >
            Plan IGN
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setShowCadastre((v) => !v)}
            className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium shadow-lg backdrop-blur-md transition ${
              showCadastre
                ? 'border-[#f97316]/60 bg-[#f97316]/18 text-[#fed7aa]'
                : 'border-[#2c3442] bg-[#12161d]/90 text-[#9aa4b4] hover:text-white'
            }`}
          >
            <Layers className="h-3.5 w-3.5" />
            Cadastre
          </button>
          <button
            type="button"
            onClick={() => setShowLidar((v) => !v)}
            title="Affiche le relief ombré LiDAR HD 50 cm"
            className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium shadow-lg backdrop-blur-md transition ${
              showLidar
                ? 'border-[#2dd4bf]/60 bg-[#2dd4bf]/18 text-[#ccfbf1]'
                : 'border-[#2c3442] bg-[#12161d]/90 text-[#9aa4b4] hover:text-white'
            }`}
          >
            <Mountain className="h-3.5 w-3.5" />
            LiDAR HD
          </button>
        </div>
      </div>

      <div className="pointer-events-none absolute bottom-5 left-4 z-[500] flex flex-col gap-1.5">
        {isPicking && (
          <div className="flex items-center gap-2 self-start rounded-lg border border-[#f97316]/50 bg-[#12161d]/95 px-3 py-1.5 text-xs text-[#fed7aa] shadow-xl">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[#fb923c]" />
            Interrogation IGN et LiDAR HD…
          </div>
        )}
        {pickError && !isPicking && (
          <div className="max-w-sm self-start rounded-lg border border-rose-500/40 bg-[#1c1316]/95 px-3 py-1.5 text-xs text-rose-200 shadow-xl">
            {pickError}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-[#2c3442] bg-[#12161d]/88 px-3 py-1.5 text-[11px] text-[#c2cad6] shadow-xl backdrop-blur-md">
          {selectedParcels.length === 0 || selectionMode === 'free_rect' ? (
            <span className={selectionMode !== 'parcel' ? 'text-[#fed7aa]' : ''}>{hintText}</span>
          ) : (
            <>
              <span className="flex items-center gap-1.5">
                <span className="inline-block h-2.5 w-2.5 rounded-[2px] border border-[#fb923c] bg-[#f97316]/40" />
                {selectedParcels[0].is_free_zone ? 'Zone libre' : 'Parcelle'}
              </span>
              <span className="flex items-center gap-1.5">
                <span className="inline-block h-2.5 w-2.5 rounded-[2px] border border-dashed border-[#2dd4bf]" />
                Cœur HD ({innerSizeM} m)
              </span>
              {outerEnabled && (
                <span className="flex items-center gap-1.5">
                  <span className="inline-block h-2.5 w-2.5 rounded-[2px] border border-dashed border-[#cbd5e1]" />
                  Contexte ({(outerSizeM / 1000).toFixed(1).replace('.0', '')} km)
                </span>
              )}
            </>
          )}
          {cursorCoords && (
            <span className="font-mono-num border-l border-[#2c3442] pl-3 text-[10.5px] text-[#8d98a8]">
              {cursorCoords.lat.toFixed(5)}, {cursorCoords.lon.toFixed(5)} · z{zoom}
            </span>
          )}
        </div>
      </div>

      <div className="pointer-events-auto absolute right-4 bottom-8 z-[500] flex flex-col gap-1">
        <button
          type="button"
          onClick={() => mapRef.current?.zoomIn()}
          aria-label="Zoom avant"
          className="flex h-8 w-8 items-center justify-center rounded-lg border border-[#2c3442] bg-[#12161d]/92 text-[#d5dce6] shadow-lg backdrop-blur-md transition hover:bg-[#222936] hover:text-white"
        >
          <Plus className="h-4 w-4" />
        </button>
        <button
          type="button"
          onClick={() => mapRef.current?.zoomOut()}
          aria-label="Zoom arrière"
          className="flex h-8 w-8 items-center justify-center rounded-lg border border-[#2c3442] bg-[#12161d]/92 text-[#d5dce6] shadow-lg backdrop-blur-md transition hover:bg-[#222936] hover:text-white"
        >
          <Minus className="h-4 w-4" />
        </button>
        {selectedParcels.length > 0 && (
          <>
            <button
              type="button"
              onClick={() => footprints?.inner && mapRef.current?.fitBounds(L.latLngBounds(footprints.inner), { padding: [64, 64], maxZoom: 17 })}
              title="Cadrer sur le cœur HD"
              className="mt-1 flex h-8 w-8 items-center justify-center rounded-lg border border-[#2c3442] bg-[#12161d]/92 text-[#2dd4bf] shadow-lg backdrop-blur-md transition hover:bg-[#222936]"
            >
              <Crosshair className="h-4 w-4" />
            </button>
            {outerEnabled && footprints?.outer && (
              <button
                type="button"
                onClick={() => mapRef.current?.fitBounds(L.latLngBounds(footprints.outer!), { padding: [48, 48] })}
                title="Voir tout le grand contexte montagne"
                className="flex h-8 w-8 items-center justify-center rounded-lg border border-[#2c3442] bg-[#12161d]/92 text-[#cbd5e1] shadow-lg backdrop-blur-md transition hover:bg-[#222936]"
              >
                <Maximize2 className="h-3.5 w-3.5" />
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
