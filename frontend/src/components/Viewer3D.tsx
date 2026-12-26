import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  Box,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Eye,
  EyeOff,
  Grid3x3,
  Info,
  Layers,
  Loader2,
  Map as MapIcon,
  Sun,
} from 'lucide-react';
import { copyToClipboard, getGlbDownloadUrl, IS_STATIC, triggerGlbDownload, triggerZipDownload } from '../api';
import type { ExportMeta } from '../types';

interface Viewer3DProps {
  visible: boolean;
  exportMeta: ExportMeta | null;
  onGoToMap: () => void;
}

type CameraPreset = 'parcel' | 'aerial' | 'panorama' | 'top';

const ROOF_LABELS: Record<string, { label: string; color: string }> = {
  '2_pans': { label: '2 pans (bâtière)', color: '#fb923c' },
  '4_pans': { label: '4 pans (croupe)', color: '#f59e0b' },
  monopente: { label: 'Monopente', color: '#38bdf8' },
  multi_plans: { label: 'Multi-plans (RANSAC)', color: '#a78bfa' },
  plat: { label: 'Toit plat', color: '#94a3b8' },
  complexe_lidar: { label: 'Complexe (LiDAR)', color: '#2dd4bf' },
  lod1_bdtopo: { label: 'Repli BD TOPO', color: '#64748b' },
};

function createSkyDome(): THREE.Mesh {
  const geo = new THREE.SphereGeometry(55000, 32, 20);
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      topColor: { value: new THREE.Color(0x284b73) },
      horizonColor: { value: new THREE.Color(0xc7daec) },
      bottomColor: { value: new THREE.Color(0x526478) },
    },
    vertexShader: `
      varying vec3 vWorldPos;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: `
      uniform vec3 topColor;
      uniform vec3 horizonColor;
      uniform vec3 bottomColor;
      varying vec3 vWorldPos;
      void main() {
        float h = normalize(vWorldPos).y;
        vec3 col = h >= 0.0
          ? mix(horizonColor, topColor, pow(h, 0.55))
          : mix(horizonColor, bottomColor, pow(-h, 0.45));
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  return new THREE.Mesh(geo, mat);
}

export function Viewer3D({ visible, exportMeta, onGoToMap }: Viewer3DProps) {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const compassRef = useRef<HTMLDivElement | null>(null);

  const sceneRef = useRef<THREE.Scene | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const sunRef = useRef<THREE.DirectionalLight | null>(null);
  const modelRootRef = useRef<THREE.Group | null>(null);
  const origMaterialsRef = useRef<Map<THREE.Mesh, THREE.Material | THREE.Material[]>>(new Map());
  const maquetteMatRef = useRef<{
    terrain: THREE.MeshStandardMaterial;
    building: THREE.MeshStandardMaterial;
    roof: THREE.MeshStandardMaterial;
    tree: THREE.MeshStandardMaterial;
  } | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const loadedIdRef = useRef<string | null>(null);
  const animTargetRef = useRef<{
    startPos: THREE.Vector3;
    startTarget: THREE.Vector3;
    pos: THREE.Vector3;
    target: THREE.Vector3;
    startTime: number;
    durationMs: number;
    active: boolean;
  }>({
    startPos: new THREE.Vector3(),
    startTarget: new THREE.Vector3(),
    pos: new THREE.Vector3(),
    target: new THREE.Vector3(),
    startTime: 0,
    durationMs: 320,
    active: false,
  });
  const needsRenderRef = useRef(true);
  const requestRender = (updateShadow = false) => {
    needsRenderRef.current = true;
    if (updateShadow && rendererRef.current) {
      rendererRef.current.shadowMap.needsUpdate = true;
    }
  };

  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [layerVis, setLayerVis] = useState<Record<string, boolean>>({});
  const [wireframe, setWireframe] = useState(false);
  const [maquette, setMaquette] = useState(false);
  const [sunAzimuth, setSunAzimuth] = useState(148);
  const [sunElevation, setSunElevation] = useState(34);
  const [layersOpen, setLayersOpen] = useState(true);
  const [infoOpen, setInfoOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const handleCopy = async (key: string, value: string) => {
    await copyToClipboard(value);
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1400);
  };

  useEffect(() => {
    const el = mountRef.current;
    if (!el || rendererRef.current) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    } catch {
      setLoadError('WebGL indisponible dans ce navigateur.');
      return;
    }

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(el.clientWidth || 800, el.clientHeight || 600);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.96;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.shadowMap.autoUpdate = false;
    renderer.shadowMap.needsUpdate = true;
    el.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0xc7daec);
    scene.fog = new THREE.Fog(0xc7daec, 1400, 6800);
    scene.add(createSkyDome());

    const camera = new THREE.PerspectiveCamera(
      45,
      (el.clientWidth || 800) / Math.max(1, el.clientHeight || 600),
      0.5,
      90000
    );
    camera.position.set(180, 160, 220);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.maxPolarAngle = Math.PI * 0.495;
    controls.minDistance = 8;
    controls.maxDistance = 32000;
    controls.addEventListener('start', () => {
      animTargetRef.current.active = false;
      needsRenderRef.current = true;
    });
    controls.addEventListener('change', () => {
      needsRenderRef.current = true;
    });

    scene.add(new THREE.HemisphereLight(0xd8ecff, 0x3f4956, 0.65));

    const sun = new THREE.DirectionalLight(0xfff3dc, 2.1);
    sun.position.set(220, 260, 200);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.near = 20;
    sun.shadow.camera.far = 3200;
    sun.shadow.camera.left = -260;
    sun.shadow.camera.right = 260;
    sun.shadow.camera.top = 260;
    sun.shadow.camera.bottom = -260;
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.09;
    scene.add(sun);
    scene.add(sun.target);

    const rim = new THREE.DirectionalLight(0x9bc5f5, 0.34);
    rim.position.set(-280, 140, -240);
    scene.add(rim);

    const modelRoot = new THREE.Group();
    scene.add(modelRoot);

    maquetteMatRef.current = {
      terrain: new THREE.MeshStandardMaterial({ color: 0xe6e4df, roughness: 0.92, metalness: 0.0, side: THREE.DoubleSide }),
      building: new THREE.MeshStandardMaterial({ color: 0xd4d0c8, roughness: 0.85, metalness: 0.0 }),
      roof: new THREE.MeshStandardMaterial({ color: 0xbcb7ae, roughness: 0.82, metalness: 0.0 }),
      tree: new THREE.MeshStandardMaterial({ color: 0xc5ccc4, roughness: 0.9, metalness: 0.0 }),
    };

    sceneRef.current = scene;
    rendererRef.current = renderer;
    cameraRef.current = camera;
    controlsRef.current = controls;
    sunRef.current = sun;
    modelRootRef.current = modelRoot;

    const ro = new ResizeObserver(() => {
      if (!el) return;
      const w = Math.max(1, el.clientWidth);
      const h = Math.max(1, el.clientHeight);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      needsRenderRef.current = true;
    });
    ro.observe(el);

    let rafId = 0;
    const animate = () => {
      rafId = requestAnimationFrame(animate);
      if (!visibleRef.current) return;

      if (animTargetRef.current.active) {
        const a = animTargetRef.current;
        const rawT = Math.min(1, (performance.now() - a.startTime) / a.durationMs);
        const ease = 1 - Math.pow(1 - rawT, 3);
        camera.position.lerpVectors(a.startPos, a.pos, ease);
        controls.target.lerpVectors(a.startTarget, a.target, ease);
        needsRenderRef.current = true;
        if (rawT >= 1) {
          camera.position.copy(a.pos);
          controls.target.copy(a.target);
          a.active = false;
        }
      }

      if (!needsRenderRef.current) return;
      needsRenderRef.current = false;
      controls.update();

      if (compassRef.current) {
        const az = controls.getAzimuthalAngle();
        compassRef.current.style.transform = `rotate(${(az * 180) / Math.PI}deg)`;
      }

      renderer.render(scene, camera);
    };
    animate();

    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
      controls.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === el) el.removeChild(renderer.domElement);
      rendererRef.current = null;
      sceneRef.current = null;
      loadedIdRef.current = null;
    };
  }, []);

  useEffect(() => {
    const sun = sunRef.current;
    if (!sun) return;
    const azRad = (sunAzimuth * Math.PI) / 180;
    const elRad = (sunElevation * Math.PI) / 180;
    const dist = 900;
    const yOff = exportMeta && !exportMeta.origin.relative_altitude ? exportMeta.origin.parcel_z_med_m : 0;
    sun.position.set(
      dist * Math.cos(elRad) * Math.sin(azRad),
      yOff + dist * Math.sin(elRad),
      -dist * Math.cos(elRad) * Math.cos(azRad)
    );
    requestRender(true);
  }, [sunAzimuth, sunElevation, exportMeta]);

  useEffect(() => {
    if (!visible) return;
    const id = requestAnimationFrame(() => {
      const el = mountRef.current;
      const renderer = rendererRef.current;
      const camera = cameraRef.current;
      if (el && renderer && camera && el.clientWidth > 0 && el.clientHeight > 0) {
        camera.aspect = el.clientWidth / el.clientHeight;
        camera.updateProjectionMatrix();
        renderer.setSize(el.clientWidth, el.clientHeight);
        requestRender(false);
      }
    });
    return () => cancelAnimationFrame(id);
  }, [visible]);

  const setCameraPreset = (preset: CameraPreset, instant = false) => {
    const camera = cameraRef.current;
    const controls = controlsRef.current;
    if (!camera || !controls || !exportMeta) return;

    const inner = exportMeta.terrain.inner_size_m || 350;
    const outer = exportMeta.terrain.outer_enabled ? exportMeta.terrain.outer_size_m : inner;
    const span = Math.max(25, exportMeta.parcel_span_m || 40);
    const yOff = exportMeta.origin.relative_altitude ? 0 : exportMeta.origin.parcel_z_med_m;
    const target = new THREE.Vector3(0, yOff + 4, 0);
    const pos = new THREE.Vector3();

    if (preset === 'parcel') {
      const d = Math.max(58, Math.min(165, span * 2.1));
      pos.set(d * 0.72, yOff + d * 0.5, d * 0.82);
    } else if (preset === 'aerial') {
      const d = inner * 0.72;
      pos.set(d * 0.68, yOff + d * 0.48, d * 0.82);
    } else if (preset === 'panorama') {
      const d = outer * 0.62;
      const exag = exportMeta.options.exaggeration || 1.0;
      const ridgeRel = Math.max(0, (exportMeta.origin.scene_z_max_m - exportMeta.origin.parcel_z_med_m) * exag);
      const yCam =
        outer > 6000
          ? Math.max(d * 0.34, ridgeRel * 1.35 + 600)
          : Math.max(d * 0.68, ridgeRel * 0.95 + 180, 620);
      pos.set(d * 0.72, yOff + yCam, d * 0.78);
    } else {
      const d = inner * 1.15;
      pos.set(0.01, yOff + d, 0.01);
    }

    if (instant) {
      animTargetRef.current.active = false;
      camera.position.copy(pos);
      controls.target.copy(target);
      controls.update();
      requestRender(false);
    } else {
      animTargetRef.current = {
        startPos: camera.position.clone(),
        startTarget: controls.target.clone(),
        pos,
        target,
        startTime: performance.now(),
        durationMs: 320,
        active: true,
      };
      requestRender(false);
    }
  };

  useEffect(() => {
    if (!exportMeta || !modelRootRef.current || !rendererRef.current) return;
    if (loadedIdRef.current === exportMeta.id) return;

    const root = modelRootRef.current;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setMaquette(false);
    setWireframe(false);

    while (root.children.length > 0) {
      const child = root.children[0];
      child.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          const m = obj as THREE.Mesh;
          m.geometry?.dispose();
          const mats = Array.isArray(m.material) ? m.material : [m.material];
          for (const mat of mats) mat?.dispose();
        }
      });
      root.remove(child);
    }
    origMaterialsRef.current.clear();

    const loader = new GLTFLoader();
    loader.load(
      exportMeta.glb_url,
      (gltf) => {
        if (cancelled) return;
        const maxAniso = Math.min(8, rendererRef.current?.capabilities.getMaxAnisotropy() || 1);
        const seenTex = new Set<THREE.Texture>();
        gltf.scene.traverse((obj) => {
          if ((obj as THREE.Mesh).isMesh) {
            const mesh = obj as THREE.Mesh;
            origMaterialsRef.current.set(mesh, mesh.material);
            const nm = mesh.name;
            const isOverlay = nm.includes('Parcelle_Surface') || nm.includes('Parcelle_Contour');
            const isFar = nm.includes('Terrain_Contexte') || nm.includes('Lointains');
            mesh.castShadow = !isOverlay && !isFar;
            mesh.receiveShadow = !isOverlay;
            const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
            for (const mat of mats) {
              const std = mat as THREE.MeshStandardMaterial;
              for (const tex of [std.map, std.normalMap]) {
                if (tex && !seenTex.has(tex)) {
                  seenTex.add(tex);
                  tex.anisotropy = maxAniso;
                  tex.needsUpdate = true;
                }
              }
            }
          }
        });
        root.add(gltf.scene);
        loadedIdRef.current = exportMeta.id;

        const inner = exportMeta.terrain.inner_size_m || 350;
        const outer = exportMeta.terrain.outer_enabled ? exportMeta.terrain.outer_size_m : inner;
        const yOff = exportMeta.origin.relative_altitude ? 0 : exportMeta.origin.parcel_z_med_m;
        if (sunRef.current) {
          const half = Math.max(160, inner * 0.65);
          sunRef.current.shadow.camera.left = -half;
          sunRef.current.shadow.camera.right = half;
          sunRef.current.shadow.camera.top = half;
          sunRef.current.shadow.camera.bottom = -half;
          sunRef.current.shadow.camera.updateProjectionMatrix();
          sunRef.current.target.position.set(0, yOff, 0);
        }
        if (sceneRef.current && sceneRef.current.fog instanceof THREE.Fog) {
          sceneRef.current.fog.near = Math.max(800, outer * 0.52);
          sceneRef.current.fog.far = Math.max(3800, outer * 2.4);
        }

        const initVis: Record<string, boolean> = {};
        for (const l of exportMeta.layers) initVis[l.name] = true;
        setLayerVis(initVis);
        setLoading(false);
        setCameraPreset('aerial', true);
        requestRender(true);
      },
      undefined,
      (err) => {
        if (cancelled) return;
        setLoadError(`Impossible de charger l'aperçu 3D : ${err instanceof Error ? err.message : 'erreur réseau'}`);
        setLoading(false);
      }
    );

    return () => {
      cancelled = true;
    };
  }, [exportMeta]);

  useEffect(() => {
    const root = modelRootRef.current;
    if (!root) return;
    for (const [name, isVis] of Object.entries(layerVis)) {
      const node = root.getObjectByName(name);
      if (node) node.visible = isVis;
    }
    requestRender(true);
  }, [layerVis]);

  useEffect(() => {
    const mq = maquetteMatRef.current;
    if (!mq) return;

    origMaterialsRef.current.forEach((origMat, mesh) => {
      const nm = mesh.name;
      const keepAccent = nm.includes('Parcelle_Contour') || nm.includes('Parcelle_Surface');
      if (maquette && !keepAccent) {
        if (nm.includes('Terrain')) mesh.material = mq.terrain;
        else if (nm.includes('Arbre')) mesh.material = mq.tree;
        else if (nm.includes('Toits') || nm.includes('Rives')) mesh.material = mq.roof;
        else mesh.material = mq.building;
      } else {
        mesh.material = origMat;
      }

      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        if ('wireframe' in m) {
          (m as THREE.MeshStandardMaterial).wireframe = wireframe && !keepAccent;
        }
      }
    });
    requestRender(false);
  }, [maquette, wireframe]);

  const totalRoofs = exportMeta
    ? Object.values(exportMeta.buildings.roof_stats || {}).reduce((a, b) => a + b, 0)
    : 0;

  const copyRows = exportMeta
    ? [
        {
          key: 'sun',
          label: 'Soleil (lat, lon)',
          value: `${exportMeta.origin.lat.toFixed(6)}, ${exportMeta.origin.lon.toFixed(6)}`,
        },
        {
          key: 'l93',
          label: `${exportMeta.origin.crs_short || 'Lambert-93'} + Z₀`,
          value: `${(exportMeta.origin.proj_e ?? exportMeta.origin.lambert93_e).toFixed(2)}, ${(exportMeta.origin.proj_n ?? exportMeta.origin.lambert93_n).toFixed(2)}, ${(exportMeta.origin.z0_m ?? exportMeta.origin.z0_ign69_m).toFixed(1)}`,
        },
        {
          key: 'idu',
          label: 'IDU / Réf.',
          value: exportMeta.parcel_idus.join(', '),
        },
        ...(exportMeta.landscape?.inner
          ? [
              {
                key: 'lsz',
                label: `Landscape Z (${exportMeta.landscape.inner.size_m.toFixed(0)} m)`,
                value: `${exportMeta.landscape.inner.z_span_m.toFixed(3)}`,
              },
            ]
          : []),
      ]
    : [];

  return (
    <div className={`relative h-full w-full bg-[#10141b] ${visible ? 'block' : 'hidden'}`}>
      <div ref={mountRef} className="h-full w-full" />

      {!exportMeta && !loading && (
        <div className="absolute inset-0 flex items-center justify-center bg-[#101318]">
          <div className="max-w-sm rounded-2xl border border-[#262e3c] bg-[#161a22] p-7 text-center shadow-2xl">
            <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl border border-[#2dd4bf]/30 bg-[#2dd4bf]/10 text-[#2dd4bf]">
              <Box className="h-6 w-6" />
            </div>
            <h3 className="text-base font-semibold text-white">Aucun modèle 3D généré</h3>
            <p className="mt-1.5 text-xs leading-relaxed text-[#929dae]">
              Sélectionnez une parcelle (ou une zone libre) sur la carte IGN, ajustez le cœur HD et le grand contexte montagne, puis lancez la génération.
            </p>
            <button
              type="button"
              onClick={onGoToMap}
              className="mt-5 inline-flex items-center gap-2 rounded-lg bg-[#f97316] px-4 py-2 text-xs font-semibold text-white transition hover:bg-[#ea580c]"
            >
              <MapIcon className="h-3.5 w-3.5" />
              Aller sur la carte
            </button>
          </div>
        </div>
      )}

      {loading && (
        <div className="absolute inset-0 z-20 flex items-center justify-center bg-[#0e1218]/65 backdrop-blur-sm">
          <div className="flex items-center gap-3 rounded-xl border border-[#2c3442] bg-[#141922] px-5 py-3.5 text-sm text-white shadow-2xl">
            <Loader2 className="h-4 w-4 animate-spin text-[#2dd4bf]" />
            Chargement du modèle 3D ({exportMeta?.file_size_mb} Mo)…
          </div>
        </div>
      )}

      {loadError && (
        <div className="absolute top-16 left-1/2 z-20 -translate-x-1/2 rounded-lg border border-rose-500/40 bg-[#1f1317]/95 px-4 py-2 text-xs text-rose-200 shadow-xl">
          {loadError}
        </div>
      )}

      {/* Résumé & calage (haut gauche) */}
      {exportMeta && (
        <div className="pointer-events-auto absolute top-4 left-4 z-10 w-76">
          <button
            type="button"
            onClick={() => setInfoOpen((v) => !v)}
            className="flex w-full items-center justify-between gap-3 rounded-xl border border-[#2c3442] bg-[#12161d]/90 px-3.5 py-2 text-left shadow-xl backdrop-blur-md transition hover:border-[#3c4759]"
          >
            <div className="min-w-0">
              <div className="truncate text-xs font-semibold text-white">{exportMeta.title}</div>
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10.5px] text-[#9aa4b4] tabular-nums">
                <span>{(exportMeta.total_triangles / 1000).toFixed(0)}k tris</span>
                <span>·</span>
                <span>{exportMeta.file_size_mb} Mo</span>
                <span>·</span>
                <span>{exportMeta.elapsed_s} s</span>
                <span>·</span>
                <span className={exportMeta.terrain.lidar_ratio > 0 ? 'text-[#2dd4bf]' : 'text-amber-300'}>
                  {exportMeta.terrain.lidar_ratio > 0
                    ? 'LiDAR HD'
                    : exportMeta.terrain.inner_source.includes('Mapterhorn')
                    ? 'Mapterhorn'
                    : exportMeta.terrain.inner_source.includes('AWS')
                    ? 'AWS Terrain'
                    : 'RGE ALTI'}
                </span>
              </div>
            </div>
            <div className="flex items-center gap-1 text-[#8f9aaa]">
              <Info className="h-3.5 w-3.5" />
              {infoOpen ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
            </div>
          </button>

          {infoOpen && (
            <div className="studio-scroll mt-2 max-h-[75vh] space-y-3 overflow-y-auto rounded-xl border border-[#2c3442] bg-[#12161d]/94 p-3.5 text-[11px] shadow-2xl backdrop-blur-md">
              {/* Badges v2 */}
              <div className="flex flex-wrap gap-1 text-[9.5px]">
                {exportMeta.terrain.normal_map_embedded && (
                  <span className="rounded bg-[#2dd4bf]/15 px-1.5 py-0.5 text-[#5eead4]">Normal 50 cm</span>
                )}
                {exportMeta.terrain.harmonized && (
                  <span className="rounded bg-sky-400/15 px-1.5 py-0.5 text-sky-300">Ortho harmonisée</span>
                )}
                <span className="rounded bg-[#222936] px-1.5 py-0.5 text-[#cbd3df]">
                  Ortho {Math.round(exportMeta.terrain.ortho_inner_px / 1024)}K
                </span>
                {exportMeta.cache && (
                  <span className="font-mono-num rounded bg-[#222936] px-1.5 py-0.5 text-[#9aa4b4]">
                    Cache {exportMeta.cache.hits}/{exportMeta.cache.total}
                  </span>
                )}
                {(exportMeta.trees?.count ?? 0) > 0 && (
                  <span className="rounded bg-emerald-400/15 px-1.5 py-0.5 text-emerald-300">
                    {exportMeta.trees!.count} arbres (≤{exportMeta.trees!.max_height_m} m)
                  </span>
                )}
              </div>

              {/* Copier 1-clic Twinmotion */}
              <div>
                <div className="mb-1.5 text-[10px] font-semibold tracking-wider text-[#7f8a9c] uppercase">
                  Calage Twinmotion (copier 1 clic)
                </div>
                <div className="space-y-1">
                  {copyRows.map((row) => (
                    <button
                      key={row.key}
                      type="button"
                      onClick={() => handleCopy(row.key, row.value)}
                      className="group flex w-full items-center justify-between gap-2 rounded-lg border border-[#222936] bg-[#0e1218] px-2.5 py-1.5 text-left transition hover:border-[#2dd4bf]/45"
                    >
                      <div className="min-w-0">
                        <div className="text-[9.5px] text-[#7f8a9c]">{row.label}</div>
                        <div className="font-mono-num truncate text-[10.5px] text-[#e2e8f0]">{row.value}</div>
                      </div>
                      {copiedKey === row.key ? (
                        <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                      ) : (
                        <Copy className="h-3 w-3 shrink-0 text-[#6e798b] transition group-hover:text-[#2dd4bf]" />
                      )}
                    </button>
                  ))}
                </div>
              </div>

              <div className="border-t border-[#242b37] pt-2.5">
                <div className="mb-1 text-[10px] font-semibold tracking-wider text-[#7f8a9c] uppercase">
                  Grilles terrain & altitudes
                </div>
                <div className="space-y-1 text-[10.5px] text-[#c7d0dc] tabular-nums">
                  <div className="flex justify-between">
                    <span className="text-[#2dd4bf]">Cœur HD</span>
                    <span>
                      {exportMeta.terrain.inner_size_m.toFixed(0)} m · pas {exportMeta.terrain.inner_step_m.toFixed(2)} m
                    </span>
                  </div>
                  {exportMeta.terrain.outer_enabled && (
                    <div className="flex justify-between">
                      <span className="text-[#cbd5e1]">Contexte</span>
                      <span>
                        {exportMeta.terrain.outer_size_m.toFixed(0)} m · pas {exportMeta.terrain.outer_step_m.toFixed(0)} m
                      </span>
                    </div>
                  )}
                  <div className="flex justify-between">
                    <span className="text-[#8893a5]">Dénivelé scène</span>
                    <span>
                      {exportMeta.origin.scene_z_min_m.toFixed(0)} → {exportMeta.origin.scene_z_max_m.toFixed(0)} m
                    </span>
                  </div>
                </div>
              </div>

              {totalRoofs > 0 && (
                <div className="border-t border-[#242b37] pt-2.5">
                  <div className="mb-1.5 flex justify-between text-[10px] font-semibold tracking-wider text-[#7f8a9c] uppercase">
                    <span>Toitures ({exportMeta.buildings.mode.toUpperCase()})</span>
                    <span className="text-[#c7d0dc]">
                      {totalRoofs}
                      {(exportMeta.buildings.count_distant ?? 0) > 0
                        ? ` (+${exportMeta.buildings.count_distant} loint.)`
                        : ''}
                    </span>
                  </div>
                  <div className="space-y-1">
                    {Object.entries(ROOF_LABELS).map(([key, cfg]) => {
                      const val = exportMeta.buildings.roof_stats[key] || 0;
                      if (val === 0) return null;
                      const pct = Math.round((val / totalRoofs) * 100);
                      return (
                        <div key={key} className="space-y-0.5">
                          <div className="flex justify-between text-[10.5px] text-[#c7d0dc] tabular-nums">
                            <span>{cfg.label}</span>
                            <span>
                              {val} ({pct}%)
                            </span>
                          </div>
                          <div className="h-1 w-full overflow-hidden rounded-full bg-[#222936]">
                            <div
                              className="h-full rounded-full"
                              style={{ width: `${pct}%`, backgroundColor: cfg.color }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="flex gap-2 border-t border-[#242b37] pt-2.5">
                <a
                  href={getGlbDownloadUrl(exportMeta)}
                  download={exportMeta.filename}
                  onClick={(e) => {
                    if (IS_STATIC && !exportMeta.glb_url.startsWith('blob:')) {
                      e.preventDefault();
                      void triggerGlbDownload(exportMeta);
                    }
                  }}
                  className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-[#f97316] py-1.5 text-[11px] font-semibold text-white transition hover:bg-[#ea580c]"
                >
                  <Download className="h-3 w-3" />
                  .GLB
                </a>
                <a
                  href={IS_STATIC ? '#' : exportMeta.zip_url}
                  download={exportMeta.filename.replace(/\.glb$/i, '_Twinmotion.zip')}
                  onClick={(e) => {
                    if (IS_STATIC) {
                      e.preventDefault();
                      void triggerZipDownload(exportMeta);
                    }
                  }}
                  className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[#323c4c] bg-[#1a202a] py-1.5 text-[11px] font-medium text-[#e2e8f0] transition hover:bg-[#242c39]"
                >
                  <Download className="h-3 w-3" />
                  Pack .ZIP
                </a>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Panneau Calques & Soleil (haut droit) */}
      {exportMeta && (
        <div className="pointer-events-auto absolute top-4 right-4 z-10 w-62 rounded-xl border border-[#2c3442] bg-[#12161d]/90 shadow-xl backdrop-blur-md">
          <button
            type="button"
            onClick={() => setLayersOpen((v) => !v)}
            className="flex w-full items-center justify-between px-3 py-2 text-xs font-semibold text-[#e4e9f0]"
          >
            <span className="flex items-center gap-1.5">
              <Layers className="h-3.5 w-3.5 text-[#2dd4bf]" />
              Calques Twinmotion
            </span>
            {layersOpen ? <ChevronUp className="h-3.5 w-3.5 text-[#8893a5]" /> : <ChevronDown className="h-3.5 w-3.5 text-[#8893a5]" />}
          </button>

          {layersOpen && (
            <div className="space-y-3 border-t border-[#242b37] p-3 text-xs">
              <div className="space-y-1">
                {exportMeta.layers.map((layer) => {
                  const on = layerVis[layer.name] ?? true;
                  const accent =
                    layer.name === 'Batiments_Parcelle'
                      ? 'bg-[#f97316]/14 text-[#fed7aa] hover:bg-[#f97316]/22'
                      : layer.name === 'Terrain_Parcelle'
                      ? 'bg-[#2dd4bf]/12 text-[#99f6e4] hover:bg-[#2dd4bf]/20'
                      : layer.name === 'Arbres_Reperes'
                      ? 'bg-emerald-400/12 text-emerald-200 hover:bg-emerald-400/20'
                      : 'text-[#dce2eb] hover:bg-[#1e2430]';
                  return (
                    <button
                      key={layer.name}
                      type="button"
                      onClick={() => setLayerVis((prev) => ({ ...prev, [layer.name]: !on }))}
                      className={`flex w-full items-center justify-between rounded-md px-2 py-1 text-left text-[11px] transition ${
                        on ? accent : 'text-[#677284] line-through hover:bg-[#1a1f29]'
                      }`}
                    >
                      <span className="truncate pr-2">{layer.label}</span>
                      {on ? (
                        <Eye className="h-3.5 w-3.5 shrink-0 text-[#9aa4b4]" />
                      ) : (
                        <EyeOff className="h-3.5 w-3.5 shrink-0 text-[#556070]" />
                      )}
                    </button>
                  );
                })}
              </div>

              <div className="flex gap-1.5 border-t border-[#242b37] pt-2.5">
                <button
                  type="button"
                  onClick={() => setMaquette((v) => !v)}
                  className={`flex flex-1 items-center justify-center gap-1 rounded-md border py-1 text-[11px] font-medium transition ${
                    maquette
                      ? 'border-white/40 bg-white/15 text-white'
                      : 'border-[#2c3442] bg-[#181d26] text-[#9aa4b4] hover:text-white'
                  }`}
                >
                  <Box className="h-3 w-3" />
                  Maquette
                </button>
                <button
                  type="button"
                  onClick={() => setWireframe((v) => !v)}
                  className={`flex flex-1 items-center justify-center gap-1 rounded-md border py-1 text-[11px] font-medium transition ${
                    wireframe
                      ? 'border-[#2dd4bf]/50 bg-[#2dd4bf]/15 text-[#ccfbf1]'
                      : 'border-[#2c3442] bg-[#181d26] text-[#9aa4b4] hover:text-white'
                  }`}
                >
                  <Grid3x3 className="h-3 w-3" />
                  Maillage
                </button>
              </div>

              <div className="space-y-2 border-t border-[#242b37] pt-2.5">
                <div className="flex items-center justify-between text-[10.5px] text-[#9aa4b4]">
                  <span className="flex items-center gap-1 font-medium text-[#cbd3df]">
                    <Sun className="h-3 w-3 text-amber-300" />
                    Soleil
                  </span>
                  <span className="font-mono-num">
                    {sunAzimuth}° · {sunElevation}°
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={360}
                  value={sunAzimuth}
                  onChange={(e) => setSunAzimuth(Number(e.target.value))}
                  aria-label="Azimut du soleil"
                  className="studio-slider"
                />
                <input
                  type="range"
                  min={12}
                  max={78}
                  value={sunElevation}
                  onChange={(e) => setSunElevation(Number(e.target.value))}
                  aria-label="Hauteur du soleil"
                  className="studio-slider slider-teal"
                />
              </div>
            </div>
          )}
        </div>
      )}

      {/* Barre caméras + boussole Nord */}
      {exportMeta && (
        <div className="pointer-events-auto absolute bottom-5 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 rounded-xl border border-[#2c3442] bg-[#12161d]/90 p-1 shadow-xl backdrop-blur-md">
          {(
            [
              ['parcel', 'Parcelle'],
              ['aerial', 'Aérienne'],
              ['panorama', 'Panorama'],
              ['top', 'Plan'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setCameraPreset(id)}
              className="rounded-lg px-3 py-1.5 text-xs font-medium text-[#c8d0dc] transition hover:bg-[#222936] hover:text-white"
            >
              {label}
            </button>
          ))}
          <div className="mx-1 h-4 w-px bg-[#2b3340]" />
          <div
            title="Orientation Nord (-Z glTF)"
            className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#1a202b]"
          >
            <div ref={compassRef} className="flex flex-col items-center leading-none">
              <span className="text-[8px] font-bold text-[#fb923c]">N</span>
              <span className="h-2.5 w-[2px] rounded-full bg-gradient-to-b from-[#fb923c] to-[#94a3b8]" />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
