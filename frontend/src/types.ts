export interface ParcelInfo {
  idu: string;
  section: string;
  numero: string;
  label: string;
  nom_com: string;
  code_insee: string;
  code_dep: string;
  contenance: number;
  area_geom_m2: number;
  span_m: number;
  centroid_l93: [number, number];
  centroid_wgs84: [number, number];
  geometry_l93: GeoJSON.Geometry;
  geometry_wgs84: GeoJSON.Geometry;
  territory_id?: string;
  territory_name?: string;
  crs?: string;
  crs_short?: string;
  vertical_crs?: string;
  is_free_zone?: boolean;
  lidar_hd?: boolean;
  source?: string;
  elevation_m?: number | null;
}

export type SelectionMode = 'parcel' | 'free_point' | 'free_rect';

export interface SearchResult {
  label: string;
  context?: string;
  city?: string;
  postcode?: string;
  is_foreign?: boolean;
  lat: number;
  lon: number;
}

export interface BuildOptions {
  inner_size_m: number;
  inner_step_m: number;
  outer_enabled: boolean;
  outer_size_m: number;
  ortho_px: number;
  harmonize_ortho: boolean;
  normal_map: boolean;
  border_imagery_esri?: boolean;
  parcel_terrain_mode: 'separate' | 'merged' | 'cutout' | 'flatten';
  parcel_pad_z_m: number | null;
  buildings_mode: 'lod2' | 'lod1' | 'none';
  buildings_style: 'textured' | 'procedural' | 'maquette';
  parcel_buildings: 'separate' | 'exclude';
  roof_overhang_m: number;
  distant_buildings: boolean;
  distant_radius_m: number;
  include_trees: boolean;
  export_masks: boolean;
  show_parcel_markers: boolean;
  exaggeration: number;
  relative_altitude: boolean;
  diorama_plinth: boolean;
}

export interface ExportLayer {
  name: string;
  label: string;
  triangles: number;
}

export interface LandscapeItem {
  file: string;
  px: number;
  size_m: number;
  z_min_m: number;
  z_max_m: number;
  z_span_m: number;
}

export interface ExportMeta {
  id: string;
  version?: string;
  title: string;
  filename: string;
  commune: string;
  parcel_idus: string[];
  parcel_labels: string[];
  parcel_area_m2: number;
  parcel_span_m: number;
  created_at: string;
  elapsed_s: number;
  cache?: { hits: number; misses: number; total: number };
  file_size_bytes: number;
  file_size_mb: number;
  total_vertices: number;
  total_triangles: number;
  glb_url: string;
  zip_url: string;
  options: BuildOptions;
  origin: {
    territory_id?: string;
    territory_name?: string;
    crs?: string;
    crs_short?: string;
    crs_label?: string;
    vertical_crs?: string;
    lambert93_e: number;
    lambert93_n: number;
    proj_e?: number;
    proj_n?: number;
    z0_ign69_m: number;
    z0_m?: number;
    relative_altitude: boolean;
    lon: number;
    lat: number;
    parcel_z_min_m: number;
    parcel_z_med_m: number;
    parcel_z_max_m: number;
    parcel_pad_z_m?: number | null;
    scene_z_min_m: number;
    scene_z_max_m: number;
  };
  terrain: {
    inner_size_m: number;
    inner_step_m: number;
    inner_grid: string;
    inner_source: string;
    lidar_ratio: number;
    normal_map_embedded?: boolean;
    harmonized?: boolean;
    outer_enabled: boolean;
    outer_size_m: number;
    outer_step_m: number;
    outer_grid: string;
    outer_source: string;
    ortho_inner_px: number;
    ortho_outer_px: number;
    border_sources?: string[];
  };
  buildings: {
    mode: string;
    style: string;
    mns_source: string;
    roof_overhang_m?: number;
    count_total: number;
    count_on_parcel: number;
    count_neighbors: number;
    count_distant?: number;
    roof_stats: Record<string, number>;
  };
  trees?: {
    enabled: boolean;
    count: number;
    max_height_m: number;
  };
  landscape?: {
    inner?: LandscapeItem;
    outer?: LandscapeItem;
  };
  masks?: string[];
  layers: ExportLayer[];
}

export interface JobStatus {
  task_id: string;
  status: 'running' | 'done' | 'error';
  progress: number;
  message: string;
  elapsed_s: number;
  result: ExportMeta | null;
  error: string | null;
}

export interface Footprints {
  inner: [number, number][];
  outer: [number, number][] | null;
}

export interface CacheStats {
  files: number;
  size_mb: number;
  max_mb: number;
}
