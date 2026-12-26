/**
 * Définition des territoires couverts par Parcelle 3D (France métropolitaine + DROM-COM).
 * Module pur (sans proj4) afin de rester partagé entre l'UI et le moteur statique.
 */

export type TerritoryId =
  | 'metro'
  | 'border'
  | 'reunion'
  | 'guadeloupe'
  | 'martinique'
  | 'guyane'
  | 'mayotte'
  | 'saint_martin'
  | 'saint_barthelemy'
  | 'spm';

export interface Territory {
  id: TerritoryId;
  name: string;
  shortName: string;
  code: string;
  crs: string;
  crsShort: string;
  crsLabel: string;
  verticalCrs: string;
  /** Suffixe IGN LiDAR HD WMS-R (ex. LAMB93, RGR92UTM40S, WGS84G). */
  lidarSuffix: string;
  /** [latMin, lonMin, latMax, lonMax] en WGS84. */
  bounds: [number, number, number, number];
  /** Point d'atterrissage par défaut [lat, lon, zoom]. */
  center: [number, number, number];
  /** Préfixes d'IDU cadastral associés (ex. ['974']). */
  iduPrefixes: string[];
  isIsland: boolean;
  /** Autorise le comblement transfrontalier (Mapterhorn + ortho Europe) hors couverture IGN. */
  hasBorders: boolean;
  hasCadastre: boolean;
  lidarNote: string;
}

export const TERRITORIES: Territory[] = [
  {
    id: 'metro',
    name: 'France métropolitaine & Corse',
    shortName: 'Métropole',
    code: 'FR',
    crs: 'EPSG:2154',
    crsShort: 'Lambert-93',
    crsLabel: 'RGF93 v1 / Lambert-93 (EPSG:2154)',
    verticalCrs: 'IGN69 / IGN78',
    lidarSuffix: 'LAMB93',
    bounds: [40.5, -6.6, 52.1, 11.4],
    center: [45.4599, 6.7308, 17],
    iduPrefixes: [],
    isIsland: false,
    hasBorders: true,
    hasCadastre: true,
    lidarNote: 'LiDAR HD 50 cm',
  },
  {
    id: 'border',
    name: 'Massifs frontaliers (+50 km · CH · IT · ES · AD · DE · BE · LU · NL · AT)',
    shortName: 'Massifs frontaliers',
    code: 'EU',
    crs: 'EPSG:2154',
    crsShort: 'Lambert-93',
    crsLabel: 'RGF93 v1 / Lambert-93 (EPSG:2154)',
    verticalCrs: 'IGN69 / EGM',
    lidarSuffix: 'LAMB93',
    bounds: [40.5, -6.6, 52.1, 11.4],
    center: [45.7969, 6.9689, 14],
    iduPrefixes: [],
    isIsland: false,
    hasBorders: true,
    hasCadastre: false,
    lidarNote: 'Zone libre',
  },
  {
    id: 'reunion',
    name: 'La Réunion',
    shortName: 'La Réunion (974)',
    code: '974',
    crs: 'EPSG:2975',
    crsShort: 'RGR92 UTM 40S',
    crsLabel: 'RGR92 / UTM zone 40S (EPSG:2975)',
    verticalCrs: 'IGN 1989',
    lidarSuffix: 'RGR92UTM40S',
    bounds: [-21.55, 55.05, -20.75, 55.95],
    center: [-21.1338, 55.4718, 16],
    iduPrefixes: ['974'],
    isIsland: true,
    hasBorders: false,
    hasCadastre: true,
    lidarNote: 'LiDAR HD 50 cm',
  },
  {
    id: 'guadeloupe',
    name: 'Guadeloupe',
    shortName: 'Guadeloupe (971)',
    code: '971',
    crs: 'EPSG:5490',
    crsShort: 'RGAF09 UTM 20N',
    crsLabel: 'RGAF09 / UTM zone 20N (EPSG:5490)',
    verticalCrs: 'IGN 1988',
    lidarSuffix: 'WGS84G',
    bounds: [15.7, -61.95, 16.65, -60.85],
    center: [16.2413, -61.5331, 16],
    iduPrefixes: ['971'],
    isIsland: true,
    hasBorders: false,
    hasCadastre: true,
    lidarNote: 'LiDAR HD 50 cm',
  },
  {
    id: 'martinique',
    name: 'Martinique',
    shortName: 'Martinique (972)',
    code: '972',
    crs: 'EPSG:5490',
    crsShort: 'RGAF09 UTM 20N',
    crsLabel: 'RGAF09 / UTM zone 20N (EPSG:5490)',
    verticalCrs: 'IGN 1987',
    lidarSuffix: 'WGS84G',
    bounds: [14.25, -61.35, 15.0, -60.65],
    center: [14.6037, -61.0742, 16],
    iduPrefixes: ['972'],
    isIsland: true,
    hasBorders: false,
    hasCadastre: true,
    lidarNote: 'RGE ALTI 1 m',
  },
  {
    id: 'guyane',
    name: 'Guyane',
    shortName: 'Guyane (973)',
    code: '973',
    crs: 'EPSG:2972',
    crsShort: 'RGFG95 UTM 22N',
    crsLabel: 'RGFG95 / UTM zone 22N (EPSG:2972)',
    verticalCrs: 'NGG 1977',
    lidarSuffix: 'WGS84G',
    bounds: [1.45, -55.3, 6.55, -50.9],
    center: [4.9372, -52.326, 16],
    iduPrefixes: ['973'],
    isIsland: false,
    hasBorders: true,
    hasCadastre: true,
    lidarNote: 'RGE ALTI 1 m',
  },
  {
    id: 'mayotte',
    name: 'Mayotte',
    shortName: 'Mayotte (976)',
    code: '976',
    crs: 'EPSG:4471',
    crsShort: 'RGM04 UTM 38S',
    crsLabel: 'RGM04 / UTM zone 38S (EPSG:4471)',
    verticalCrs: 'SHOM 1953',
    lidarSuffix: 'WGS84G',
    bounds: [-13.15, 44.85, -12.5, 45.45],
    center: [-12.7809, 45.2279, 16],
    iduPrefixes: ['976'],
    isIsland: true,
    hasBorders: false,
    hasCadastre: true,
    lidarNote: 'RGE ALTI 1 m',
  },
  {
    id: 'saint_martin',
    name: 'Saint-Martin',
    shortName: 'Saint-Martin (978)',
    code: '978',
    crs: 'EPSG:5490',
    crsShort: 'RGAF09 UTM 20N',
    crsLabel: 'RGAF09 / UTM zone 20N (EPSG:5490)',
    verticalCrs: 'IGN 1988',
    lidarSuffix: 'WGS84G',
    bounds: [18.0, -63.22, 18.18, -62.94],
    center: [18.0675, -63.0825, 16],
    iduPrefixes: ['978'],
    isIsland: true,
    hasBorders: false,
    hasCadastre: true,
    lidarNote: 'RGE ALTI 1 m',
  },
  {
    id: 'saint_barthelemy',
    name: 'Saint-Barthélemy',
    shortName: 'Saint-Barthélemy (977)',
    code: '977',
    crs: 'EPSG:5490',
    crsShort: 'RGAF09 UTM 20N',
    crsLabel: 'RGAF09 / UTM zone 20N (EPSG:5490)',
    verticalCrs: 'IGN 1988',
    lidarSuffix: 'WGS84G',
    bounds: [17.82, -62.98, 17.98, -62.72],
    center: [17.899, -62.838, 16],
    iduPrefixes: ['977'],
    isIsland: true,
    hasBorders: false,
    hasCadastre: true,
    lidarNote: 'RGE ALTI 1 m',
  },
  {
    id: 'spm',
    name: 'Saint-Pierre-et-Miquelon',
    shortName: 'St-Pierre-et-Miquelon (975)',
    code: '975',
    crs: 'EPSG:4467',
    crsShort: 'RGSPM06 UTM 21N',
    crsLabel: 'RGSPM06 / UTM zone 21N (EPSG:4467)',
    verticalCrs: 'DANGER 1950',
    lidarSuffix: 'WGS84G',
    bounds: [46.6, -56.6, 47.25, -55.95],
    center: [46.7778, -56.1773, 16],
    iduPrefixes: ['975'],
    isIsland: true,
    hasBorders: false,
    hasCadastre: false,
    lidarNote: 'Zone libre',
  },
];

export const DEFAULT_TERRITORY = TERRITORIES[0];

export function getTerritoryById(id?: string | null): Territory {
  if (!id) return DEFAULT_TERRITORY;
  return TERRITORIES.find((t) => t.id === id) ?? DEFAULT_TERRITORY;
}

export function findTerritoryByLatLon(lat: number, lon: number): Territory | null {
  for (const t of TERRITORIES) {
    const [la0, lo0, la1, lo1] = t.bounds;
    if (lat >= la0 && lat <= la1 && lon >= lo0 && lon <= lo1) return t;
  }
  return null;
}

export function getTerritoryByIdu(idu: string): Territory {
  const clean = idu.trim().toUpperCase();
  for (const t of TERRITORIES) {
    for (const pref of t.iduPrefixes) {
      if (clean.startsWith(pref)) return t;
    }
  }
  return DEFAULT_TERRITORY;
}
