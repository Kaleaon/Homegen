// Plan state, edit helpers, kit placement and persistence. State is plain JSON.
import {
  WT,
  GRID,
  EPS,
  WALLS,
  LEGACY_WALL_NAMES,
  LEGACY_WALL_MAP,
  resolveWallIndex,
  getRoomWallKeys,
  getWallBulge as geomGetWallBulge,
  snap,
  wallSeg,
  wallLength,
  wallNeighbors,
  interior,
  wallPoint,
  footprint,
  lv,
  getRoomPoints,
  getRoomBoundingBox,
  pointInPolygon,
  polygonArea,
  computeGeoBounds,
  reproject,
} from './geometry.js';
import { isRegisteredEPSG, normalizeCode, getEPSGDefinition } from './epsgRegistry.js';
import { ITEM_BY_ID, OPENING_BY_ID, ROOM_TYPES, ROOM_KIT_BY_ID } from './catalog.js';
import { registerCustomWallFinish } from './presetRegistry.js';
import { deserializeElevationGrid } from './elevationEngine.js';
import { formatFractionalInches } from './dimensionFormatter.js';

export function defaultBranding() {
  return {
    logoDataUrl: null,
    stamp: {
      shape: 'circle',
      titleText: 'APPROVED',
      subtitleText: 'ARCHITECTURAL PLAN',
      licenseText: '',
      dateText: '',
      borderColor: '#d32f2f',
      borderStyle: 'solid',
      textColor: '#d32f2f',
      opacity: 0.9,
      enabled: true,
    },
    watermark: {
      text: '',
      color: '#9e9e9e',
      opacity: 0.2,
      fontSize: 24,
      angle: -45,
      enabled: true,
    },
  };
}

export function defaultCRS() {
  return {
    epsg: 'EPSG:4326',
    proj4: '+proj=longlat +datum=WGS84 +no_defs +type=crs',
    wkt: 'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]',
    origin: { longitude: -122.4194, latitude: 37.7749 },
    units: 'inches',
    geojson: {
      type: 'FeatureCollection',
      features: [],
    },
  };
}

export function isValidEPSGCode(code) {
  if (!code || typeof code !== 'string') return false;
  const normalized = normalizeCode(code);
  if (!/^EPSG:\d+$/.test(normalized)) return false;
  return isRegisteredEPSG(normalized);
}

export function normalizeEPSGCode(code) {
  if (code == null) return 'EPSG:4326';
  if (typeof code === 'number') return `EPSG:${code}`;
  const normalized = normalizeCode(String(code));
  if (/^EPSG:\d+$/.test(normalized)) return normalized;
  return 'EPSG:4326';
}

export function getEPSGWkt(epsg) {
  const code = normalizeEPSGCode(epsg);
  if (code === 'EPSG:3857') {
    return 'PROJCS["WGS 84 / Pseudo-Mercator",GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],PROJECTION["Mercator_1SP"],PARAMETER["central_meridian",0],PARAMETER["scale_factor",1],PARAMETER["false_easting",0],PARAMETER["false_northing",0],UNIT["metre",1]]';
  }
  const projStr = getEPSGDefinition(code) || '';
  const utmMatch = projStr.match(/\+proj=utm\s+\+zone=(\d+)/);
  if (utmMatch) {
    const zone = utmMatch[1];
    const isSouth = /\+south\b/.test(projStr);
    const datum = /\+datum=NAD83\b/.test(projStr) ? 'NAD83' : 'WGS 84';
    return `PROJCS["${datum} / UTM zone ${zone}${isSouth ? 'S' : 'N'}",UNIT["metre",1]]`;
  }
  if (/\+units=us-ft\b/.test(projStr)) {
    return `PROJCS["${code} / US State Plane (ftUS)",UNIT["US survey foot",0.304800609601219]]`;
  }
  if (/\+units=ft\b/.test(projStr)) {
    return `PROJCS["${code}",UNIT["foot",0.3048]]`;
  }
  return defaultCRS().wkt;
}

export function getEPSGUnits(epsg) {
  const projStr = getEPSGDefinition(normalizeEPSGCode(epsg)) || '';
  const unitMatch = projStr.match(/\+units=([a-zA-Z0-9_-]+)/);
  if (unitMatch) return unitMatch[1];
  return 'inches';
}

export function buildCanonicalSiteGeoJSON(features = [], epsg = 'EPSG:4326') {
  const out = [];
  const multiGroups = new Map();

  for (const feat of features || []) {
    if (!feat || !feat.geometry || !Array.isArray(feat.geometry.coordinates)) continue;
    const groupType = feat.sourceGeometryType;
    const parentId = feat.parentId;
    if (
      parentId &&
      (groupType === 'MultiLineString' || groupType === 'MultiPolygon') &&
      ((groupType === 'MultiLineString' && feat.geometry.type === 'LineString') ||
        (groupType === 'MultiPolygon' && feat.geometry.type === 'Polygon'))
    ) {
      const key = `${groupType}:${parentId}`;
      let group = multiGroups.get(key);
      if (!group) {
        group = {
          type: 'Feature',
          id: parentId,
          properties: feat.properties ? { ...feat.properties } : {},
          geometry: {
            type: groupType,
            coordinates: [],
          },
        };
        multiGroups.set(key, group);
        out.push(group);
      }
      group.geometry.coordinates.push(feat.geometry.coordinates);
    } else {
      out.push({
        type: 'Feature',
        id: feat.id,
        properties: feat.properties ? { ...feat.properties } : {},
        geometry: {
          type: feat.geometry.type,
          coordinates: feat.geometry.coordinates,
        },
      });
    }
  }

  return {
    type: 'FeatureCollection',
    crs: {
      type: 'name',
      properties: {
        name: normalizeEPSGCode(epsg),
      },
    },
    features: out,
  };
}

export function normalizeOriginObject(origin, fallback = defaultCRS().origin) {
  if (Array.isArray(origin) && origin.length >= 2) {
    const lon = Number(origin[0]);
    const lat = Number(origin[1]);
    if (Number.isFinite(lon) && Number.isFinite(lat)) {
      return { longitude: lon, latitude: lat };
    }
  }
  if (origin && typeof origin === 'object') {
    const lon = Number(origin.longitude ?? origin.lon ?? origin.x);
    const lat = Number(origin.latitude ?? origin.lat ?? origin.y);
    if (Number.isFinite(lon) && Number.isFinite(lat)) {
      return { longitude: lon, latitude: lat };
    }
  }
  return { ...fallback };
}

export function syncStateCRS(state, crsOverride = null, originOverride = null) {
  if (!state || typeof state !== 'object') return defaultCRS();
  const fallback = defaultCRS();
  const existing = state.crs && typeof state.crs === 'object' ? state.crs : {};
  const rawCandidate = crsOverride ?? state.site?.crs ?? existing.epsg ?? fallback.epsg;
  const epsg = isValidEPSGCode(rawCandidate) ? normalizeEPSGCode(rawCandidate) : fallback.epsg;
  const epsgChanged = normalizeEPSGCode(existing.epsg) !== epsg;
  const origin = normalizeOriginObject(
    originOverride ?? state.site?.origin ?? existing.origin,
    fallback.origin
  );

  state.crs = {
    epsg,
    proj4: getEPSGDefinition(epsg) || (!epsgChanged && existing.proj4) || fallback.proj4,
    wkt: !epsgChanged && existing.wkt ? existing.wkt : getEPSGWkt(epsg),
    origin,
    units: !epsgChanged && existing.units ? existing.units : getEPSGUnits(epsg),
    geojson:
      state.site && Array.isArray(state.site.features)
        ? buildCanonicalSiteGeoJSON(state.site.features, epsg)
        : existing.geojson || fallback.geojson,
  };

  if (state.site && typeof state.site === 'object') {
    state.site.crs = epsg;
    state.site.origin = { ...origin };
  }

  return state.crs;
}

export function validateLogoSize(dataUrl, maxKb = 500) {
  if (!dataUrl) return true;
  const base64Str = dataUrl.split(',')[1] || dataUrl;
  const sizeInBytes = Math.ceil((base64Str.length * 3) / 4);
  const maxBytes = maxKb * 1024;
  if (sizeInBytes > maxBytes) {
    throw new Error(
      `Logo asset exceeds maximum allowed size of ${maxKb}KB (${Math.round(sizeInBytes / 1024)}KB)`
    );
  }
  return true;
}

function createMapPresetSvgDataUrl(name, primaryColor = '#e2e8f0', gridColor = '#cbd5e1') {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600" viewBox="0 0 800 600"><rect width="800" height="600" fill="${primaryColor}"/><path d="M0 100 H800 M0 200 H800 M0 300 H800 M0 400 H800 M0 500 H800 M100 0 V600 M200 0 V600 M300 0 V600 M400 0 V600 M500 0 V600 M600 0 V600 M700 0 V600" stroke="${gridColor}" stroke-width="1" stroke-dasharray="4 4"/><text x="400" y="300" font-family="sans-serif" font-size="22" font-weight="bold" fill="#475569" text-anchor="middle" dominant-baseline="middle">${name}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

export const MAP_PRESETS = {
  openstreetmap: {
    id: 'openstreetmap',
    aliases: ['osm'],
    name: 'OpenStreetMap',
    provider: 'OpenStreetMap',
    attributionText: '© OpenStreetMap contributors',
    licenseUrl: 'https://www.openstreetmap.org/copyright',
    tileUrlTemplate: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    defaultZoom: 18,
    maxZoom: 19,
    isGeospatial: true,
    description: 'Open community-mapped global topographic & road base layer',
    dataUrl: createMapPresetSvgDataUrl('OpenStreetMap', '#f1f5f9', '#cbd5e1'),
  },
  'carto-positron': {
    id: 'carto-positron',
    aliases: ['carto', 'positron'],
    name: 'CARTO Positron',
    provider: 'CARTO',
    attributionText: '© OpenStreetMap contributors, © CARTO',
    licenseUrl: 'https://carto.com/attributions',
    tileUrlTemplate: 'https://a.basemaps.cartocdn.com/light_all/{z}/{x}/{y}.png',
    defaultZoom: 18,
    maxZoom: 20,
    isGeospatial: true,
    description: 'Light-toned minimalist basemap designed for architectural overlays',
    dataUrl: createMapPresetSvgDataUrl('CARTO Positron', '#f8fafc', '#e2e8f0'),
  },
  'usgs-topo': {
    id: 'usgs-topo',
    aliases: ['usgs', 'usgs-quad'],
    name: 'USGS Topo',
    provider: 'USGS',
    attributionText: 'Map Data © USGS Topo / U.S. Geological Survey',
    licenseUrl: 'https://www.usgs.gov/information-policies-and-instructions/copyrights-and-credits',
    tileUrlTemplate:
      'https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/{z}/{y}/{x}',
    defaultZoom: 16,
    maxZoom: 16,
    isGeospatial: true,
    description: 'Official U.S. Geological Survey national topographic map quadrangle data',
    dataUrl: createMapPresetSvgDataUrl('USGS Topo', '#f0fdf4', '#bbf7d0'),
  },
  'copernicus-sentinel': {
    id: 'copernicus-sentinel',
    aliases: ['sentinel', 'copernicus'],
    name: 'Copernicus Sentinel',
    provider: 'Copernicus',
    attributionText: 'Imagery © Copernicus Sentinel Data',
    licenseUrl:
      'https://sentinels.copernicus.eu/documents/247904/685211/Sentinel_Data_Legal_Notice.pdf',
    tileUrlTemplate:
      'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2021_3857/default/g/{z}/{y}/{x}.jpg',
    defaultZoom: 15,
    maxZoom: 15,
    isGeospatial: true,
    description: 'European Space Agency Earth observation satellite multispectral imagery',
    dataUrl: createMapPresetSvgDataUrl('Copernicus Sentinel', '#f0f9ff', '#bae6fd'),
  },
};

export const GEOSPATIAL_MAP_PRESETS = MAP_PRESETS;

export function isCustomBlueprintBackground(bg) {
  return Boolean(bg && bg.dataUrl && !bg.presetKey);
}

export function getMapPreset(key) {
  if (!key || typeof key !== 'string') return null;
  const k = key.trim().toLowerCase();
  if (MAP_PRESETS[k]) return MAP_PRESETS[k];
  for (const preset of Object.values(MAP_PRESETS)) {
    if (preset.id === k || (preset.aliases && preset.aliases.includes(k))) {
      return preset;
    }
  }
  return null;
}

export function applyMapPreset(state, presetKeyOrObj, opts = {}) {
  if (!state) return null;
  const preset =
    typeof presetKeyOrObj === 'object' && presetKeyOrObj
      ? presetKeyOrObj
      : getMapPreset(presetKeyOrObj);

  if (!preset) {
    if (!presetKeyOrObj && state.background) {
      if (state.background.presetKey) {
        state.background = null;
      } else {
        state.background.presetKey = null;
      }
    }
    return state.background || null;
  }

  const existing = state.background || {};
  const isCustomBlueprint = isCustomBlueprintBackground(existing);
  if (isCustomBlueprint && opts.confirmOverwrite === false) {
    return state.background;
  }

  const { confirmOverwrite: _ignoredConfirm, ...restOpts } = opts || {};
  const preservePlacement = !isCustomBlueprint;

  state.background = {
    dataUrl: restOpts.dataUrl || preset.dataUrl,
    x: preservePlacement ? (existing.x ?? 0) : 0,
    y: preservePlacement ? (existing.y ?? 0) : 0,
    scale: preservePlacement ? (existing.scale ?? 1) : 1,
    opacity: existing.opacity ?? 0.5,
    visible: existing.visible ?? true,
    locked: preservePlacement ? (existing.locked ?? false) : false,
    width: restOpts.width || (preservePlacement && existing.width ? existing.width : 800),
    height: restOpts.height || (preservePlacement && existing.height ? existing.height : 600),
    attributionText: preset.attributionText,
    provider: preset.provider,
    licenseUrl: preset.licenseUrl,
    logoUrl: preset.logoUrl || null,
    isGeospatial: true,
    presetKey: preset.id,
    ...restOpts,
  };

  return state.background;
}

/**
 * Aggregates deduplicated attributions and license URLs across all active geospatial layers:
 * 1. Basemap (`state.background`)
 * 2. Vector parcels & footprints (`state.site`)
 * 3. Elevation grid (`state.elevationGrid`)
 */
export function resolveGeospatialAttributions(state, options = {}) {
  const attributions = [];
  const licenseUrls = [];
  const providers = [];

  const pushUnique = (arr, value) => {
    if (!value || typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed && !arr.includes(trimmed)) {
      arr.push(trimmed);
    }
  };

  const bg = state?.background;
  const bgVisible = Boolean(bg && bg.visible !== false);
  const hasExplicitBgOpts = Boolean(
    options.attributionText || options.provider || options.licenseUrl || options.isGeospatial
  );

  if (bgVisible || hasExplicitBgOpts) {
    const bgAttr = options.attributionText || (bgVisible ? bg?.attributionText : null);
    const bgProv = options.provider || (bgVisible ? bg?.provider : null);
    const bgLic = options.licenseUrl || (bgVisible ? bg?.licenseUrl : null);
    const bgGeo = options.isGeospatial || (bgVisible ? bg?.isGeospatial : false);
    const fallbackFormat = options.providerPrefix || 'Map Data ©';

    if (bgAttr) {
      pushUnique(attributions, bgAttr);
    } else if (bgProv) {
      pushUnique(attributions, `${fallbackFormat} ${bgProv}`);
    } else if (bgGeo) {
      pushUnique(attributions, options.geospatialFallback || 'Geospatial Background Layer');
    }
    if (bgProv) pushUnique(providers, bgProv);
    if (bgLic) pushUnique(licenseUrls, bgLic);
  }

  const site = state?.site;
  const hasActiveSite = Boolean(
    site &&
    ((Array.isArray(site.features) && site.features.length > 0) ||
      (Array.isArray(site.layers) && site.layers.length > 0) ||
      (Array.isArray(site.segments) && site.segments.length > 0))
  );
  if (hasActiveSite) {
    if (site.attributionText) {
      pushUnique(attributions, site.attributionText);
    } else if (site.provider) {
      pushUnique(attributions, `Parcels © ${site.provider}`);
    }
    if (site.provider) pushUnique(providers, site.provider);
    if (site.licenseUrl) pushUnique(licenseUrls, site.licenseUrl);
  }

  const elev = state?.elevationGrid;
  if (elev && elev.visible !== false) {
    if (elev.attributionText) {
      pushUnique(attributions, elev.attributionText);
    } else if (elev.provider) {
      pushUnique(attributions, `Elevation © ${elev.provider}`);
    }
    if (elev.provider) pushUnique(providers, elev.provider);
    if (elev.licenseUrl) pushUnique(licenseUrls, elev.licenseUrl);
  }

  return {
    attributions,
    licenseUrls,
    providers,
  };
}

export const DEFAULT_STORY_HEIGHT = 106; // 96" ceiling + 10" slab
export const DEFAULT_CEILING_HEIGHT = 96;
export const DEFAULT_SLAB_THICKNESS = 10;

export function defaultLevelDescriptor(index = 0, name = null) {
  const isSub = index < 0;
  return {
    index,
    name: name || (isSub ? `Basement ${Math.abs(index)}` : `Floor ${index + 1}`),
    elevation: index * DEFAULT_STORY_HEIGHT,
    storyHeight: DEFAULT_STORY_HEIGHT,
    ceilingHeight: DEFAULT_CEILING_HEIGHT,
    slabThickness: DEFAULT_SLAB_THICKNESS,
    subterranean: isSub,
  };
}

export function getLevelMetadata(state, levelIndex = 0) {
  if (Array.isArray(state?.levelMetadata)) {
    const found = state.levelMetadata.find((m) => m && m.index === levelIndex);
    if (found) return found;
  }
  return defaultLevelDescriptor(levelIndex);
}

export function calculateLevelElevations(state) {
  const elev = [];
  const meta = state?.levelMetadata;
  if (Array.isArray(meta) && meta.length > 0) {
    for (const lvl of meta) {
      if (lvl && typeof lvl.index === 'number') {
        const e =
          typeof lvl.elevation === 'number' && !isNaN(lvl.elevation)
            ? lvl.elevation
            : lvl.index * DEFAULT_STORY_HEIGHT;
        elev[lvl.index] = e;
      }
    }
  } else {
    const n = Math.max(1, state?.levels || 1);
    elev[0] = 0;
    for (let l = 1; l < n; l++) {
      const rs = (state?.rooms || []).filter((r) => lv(r) === l - 1);
      const ceil = rs.length ? Math.max(...rs.map((r) => r.ceiling || 96)) : 96;
      elev[l] = elev[l - 1] + ceil + DEFAULT_SLAB_THICKNESS;
    }
    const minRoomLevel = Math.min(0, ...(state?.rooms || []).map((r) => lv(r)));
    for (let l = -1; l >= minRoomLevel; l--) {
      const rs = (state?.rooms || []).filter((r) => lv(r) === l);
      const ceil = rs.length ? Math.max(...rs.map((r) => r.ceiling || 96)) : 96;
      elev[l] = (elev[l + 1] !== undefined ? elev[l + 1] : 0) - (ceil + DEFAULT_SLAB_THICKNESS);
    }
  }
  return elev;
}

export function getLevelElevation(state, levelIndex = 0) {
  const elevs = calculateLevelElevations(state);
  if (elevs[levelIndex] !== undefined) return elevs[levelIndex];
  return levelIndex * DEFAULT_STORY_HEIGHT;
}

export function validateLevelHierarchy(metadataArray) {
  const errors = [];
  if (!Array.isArray(metadataArray) || metadataArray.length === 0) {
    return { valid: true, errors: [] };
  }

  const seenIndices = new Set();
  for (const lvl of metadataArray) {
    if (!lvl) continue;
    if (seenIndices.has(lvl.index)) {
      errors.push(`Duplicate level index ${lvl.index}.`);
    }
    seenIndices.add(lvl.index);
    if (typeof lvl.storyHeight === 'number' && lvl.storyHeight <= 0) {
      errors.push(`Level ${lvl.name || lvl.index} story height must be greater than 0.`);
    }
    const slab = lvl.slabThickness || DEFAULT_SLAB_THICKNESS;
    if (typeof lvl.ceilingHeight === 'number' && lvl.ceilingHeight <= 0) {
      errors.push(`Level ${lvl.name || lvl.index} ceiling height must be positive.`);
    }
    if (typeof lvl.storyHeight === 'number' && lvl.storyHeight < slab) {
      errors.push(
        `Level ${lvl.name || lvl.index} story height (${lvl.storyHeight}") cannot be less than slab thickness (${slab}").`
      );
    }
  }

  const sorted = [...metadataArray].sort((a, b) => (a.elevation ?? 0) - (b.elevation ?? 0));
  for (let i = 0; i < sorted.length - 1; i++) {
    const cur = sorted[i];
    const next = sorted[i + 1];
    const slabCur = cur.slabThickness || DEFAULT_SLAB_THICKNESS;
    if (next.elevation < cur.elevation + slabCur) {
      errors.push(
        `Level ${next.name || next.index} overlaps with level ${cur.name || cur.index} (minimum separation ${slabCur}").`
      );
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

export function setLevelMetadata(state, metadataArray) {
  if (!state) return { valid: false, errors: ['Invalid state'] };
  const validation = validateLevelHierarchy(metadataArray);
  if (!validation.valid) {
    return validation;
  }
  state.levelMetadata = metadataArray.map((m) => ({ ...m }));
  state.levelMetadata.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const maxIdx = Math.max(0, ...state.levelMetadata.map((m) => m.index));
  state.levels = maxIdx + 1;
  return { valid: true, errors: [] };
}

export function formatElevationBadge(inches) {
  if (typeof inches !== 'number' || isNaN(inches)) return '+0\' 0"';
  const roundedSixteenths = Math.round(Math.abs(inches) * 16);
  const sign = inches < 0 && roundedSixteenths > 0 ? '-' : '+';
  const ft = Math.floor(roundedSixteenths / 192);
  const remSixteenths = roundedSixteenths % 192;
  const wholeInches = Math.floor(remSixteenths / 16);
  let num = remSixteenths % 16;
  let den = 16;
  while (num > 0 && num % 2 === 0) {
    num /= 2;
    den /= 2;
  }
  if (num === 0) {
    return `${sign}${ft}' ${wholeInches}"`;
  }
  const inchPart = wholeInches > 0 ? `${wholeInches} ${num}/${den}` : `${num}/${den}`;
  return `${sign}${ft}' ${inchPart}"`;
}

export function newState() {
  return {
    version: 2,
    name: 'My home',
    nextId: 1,
    levels: 1,
    levelMetadata: [defaultLevelDescriptor(0, 'Floor 1')],
    rooms: [],
    background: null,
    site: null, // { crs: 'EPSG:4326', features: [], segments: [], layers: [] }
    elevationGrid: null,
    customFinishes: [],
    crs: defaultCRS(),
    settings: {
      branding: defaultBranding(),
    },
  };
}

export const clone = (s) => JSON.parse(JSON.stringify(s));

export function isRoomEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

export function cloneWithSharing(state, prevState = null) {
  if (!state) return state;
  const clonedBase = clone(state);
  if (!prevState || !Array.isArray(prevState.rooms)) {
    return clonedBase;
  }

  const prevRoomMap = new Map();
  for (const r of prevState.rooms) {
    if (r && r.id != null) {
      prevRoomMap.set(r.id, r);
    }
  }

  clonedBase.rooms = (state.rooms || []).map((room) => {
    const prevRoom = prevRoomMap.get(room.id);
    if (prevRoom && isRoomEqual(room, prevRoom)) {
      return prevRoom;
    }
    return clone(room);
  });

  return clonedBase;
}

export function ensureRoomCopy(state, room) {
  if (!state || !Array.isArray(state.rooms) || !room || !room.id) {
    return room;
  }
  const idx = state.rooms.findIndex((r) => r.id === room.id);
  if (idx === -1) {
    return room;
  }
  return state.rooms[idx];
}

export const nid = (state, p) => `${p}${state.nextId++}`;

export const DEFAULT_UV_TRANSFORM = {
  scaleU: 1.0,
  scaleV: 1.0,
  rotation: 0,
  offsetU: 0,
  offsetV: 0,
};

export function createDefaultWallUV(room = null) {
  const keys = room ? getRoomWallKeys(room) : WALLS;
  const out = {};
  for (const w of keys) {
    out[w] = { ...DEFAULT_UV_TRANSFORM };
  }
  return out;
}

export function createMeshGraphFromPolygon(points, baseZ = 0, zOffsets = null) {
  const n = points ? points.length : 0;
  if (n === 0) {
    return {
      vertices: [],
      VertexZArray: [],
      triangles: [],
      edges: [],
    };
  }

  const VertexZArray = new Array(n);
  for (let i = 0; i < n; i++) {
    const offset = zOffsets && typeof zOffsets[i] === 'number' ? zOffsets[i] : 0;
    VertexZArray[i] = baseZ + offset;
  }

  const vertices = points.map((p, i) => ({
    x: p.x,
    y: p.y,
    z: VertexZArray[i],
  }));

  const triangles = [];
  if (n >= 3) {
    for (let i = 1; i < n - 1; i++) {
      triangles.push([0, i, i + 1]);
    }
  }

  const edges = [];
  for (let i = 0; i < n; i++) {
    edges.push({ v1: i, v2: (i + 1) % n });
  }

  return {
    vertices,
    VertexZArray,
    triangles,
    edges,
  };
}

export function updateMeshVertexZ(room, meshType, vertexIndex, newZ) {
  if (!room) return;
  const mesh = meshType === 'ceiling' ? room.ceilingMesh : room.floorMesh;
  if (!mesh || !mesh.VertexZArray || vertexIndex < 0 || vertexIndex >= mesh.VertexZArray.length) {
    return;
  }
  mesh.VertexZArray[vertexIndex] = newZ;
  if (mesh.vertices && mesh.vertices[vertexIndex]) {
    mesh.vertices[vertexIndex].z = newZ;
  }
}

export function migratePlanTo3DMeshGraph(state) {
  if (!state || !Array.isArray(state.rooms)) return state;
  for (const room of state.rooms) {
    const pts = getRoomPoints(room);
    if (!room.floorMesh || !Array.isArray(room.floorMesh.VertexZArray)) {
      const zOffsets = room.floorZOffsets || null;
      room.floorMesh = createMeshGraphFromPolygon(pts, 0, zOffsets);
    }
    if (!room.ceilingMesh || !Array.isArray(room.ceilingMesh.VertexZArray)) {
      const ceilingHeight = room.ceiling ?? 96;
      const zOffsets = room.ceilingZOffsets || null;
      room.ceilingMesh = createMeshGraphFromPolygon(pts, ceilingHeight, zOffsets);
    }
  }
  return state;
}

export function createRoom(state, type, x, y, w, h, opts = {}) {
  const points =
    opts.points || opts.corners || opts.vertices
      ? opts.points || opts.corners || opts.vertices
      : [
          { x, y },
          { x: x + w, y },
          { x: x + w, y: y + h },
          { x, y: y + h },
        ];
  const bbox = getRoomBoundingBox(points);
  const wallKeys = getRoomWallKeys({ points });
  const defaultFinish = opts.wallFinish ?? 'paint_white';
  const rawWalls = opts.walls && typeof opts.walls === 'object' ? opts.walls : {};
  const walls = { ...rawWalls };
  for (const w of wallKeys) {
    if (walls[w] === undefined) {
      walls[w] = getWallFinish({ points, walls: rawWalls }, w, defaultFinish);
    }
  }
  const rawWallUV = opts.wallUV ? JSON.parse(JSON.stringify(opts.wallUV)) : {};
  const wallUV = { ...rawWallUV };
  for (const w of wallKeys) {
    if (wallUV[w] === undefined) {
      wallUV[w] = getWallUV({ points, wallUV: rawWallUV }, w);
    } else {
      wallUV[w] = getWallUV({ points, wallUV }, w);
    }
  }
  const room = {
    id: nid(state, 'r'),
    type,
    name: opts.name ?? ROOM_TYPES[type]?.name ?? 'Room',
    level: opts.level ?? 0,
    x: bbox.x,
    y: bbox.y,
    w: bbox.w,
    h: bbox.h,
    points,
    ceiling: opts.ceiling ?? 96,
    floor: opts.floor ?? 'floor_oak',
    cladding: opts.cladding ?? undefined,
    walls,
    wallUV,
    ...(opts.wallAssemblyOverrides
      ? { wallAssemblyOverrides: JSON.parse(JSON.stringify(opts.wallAssemblyOverrides)) }
      : {}),
    floorMesh:
      opts.floorMesh ||
      createMeshGraphFromPolygon(points, 0, opts.floorZOffsets || opts.VertexZArray),
    ceilingMesh:
      opts.ceilingMesh ||
      createMeshGraphFromPolygon(points, opts.ceiling ?? 96, opts.ceilingZOffsets),
    openings: [],
    items: [],
  };
  if (opts.bulges) {
    if (Array.isArray(opts.bulges)) {
      if (points.length === 4) {
        room.bulges = {
          N: Number(opts.bulges[0]) || 0,
          E: Number(opts.bulges[1]) || 0,
          S: Number(opts.bulges[2]) || 0,
          W: Number(opts.bulges[3]) || 0,
        };
      } else {
        room.bulges = opts.bulges.map((b) => Number(b) || 0);
      }
    } else if (typeof opts.bulges === 'object') {
      room.bulges = { ...opts.bulges };
    }
  }
  state.rooms.push(room);
  return room;
}

export function addRoom(state, x, y, w, h, type = 'living', opts = {}) {
  if (typeof x === 'string') {
    return createRoom(state, x, y, w, h, type, opts);
  }
  return createRoom(state, type || 'living', x, y, w, h, opts);
}

export function clampOpeningOffset(room, wallOrOpening, offset, openingWidth) {
  let wall = wallOrOpening;
  let width = openingWidth;
  if (typeof wallOrOpening === 'object' && wallOrOpening !== null) {
    wall = wallOrOpening.wall;
    if (width === undefined) {
      width = wallOrOpening.width ?? OPENING_BY_ID[wallOrOpening.type]?.w ?? 0;
    }
  }
  const len = room ? wallLength(room, wall) : 0;
  const w = typeof width === 'number' && Number.isFinite(width) && width > 0 ? width : 0;
  const maxOffset = Math.max(0, len - w);
  const raw = typeof offset === 'number' && Number.isFinite(offset) ? offset : 0;
  return Math.max(0, Math.min(raw, maxOffset));
}

export function getOpeningCornerDistance(room, opening) {
  if (!room || !opening) return 0;
  const width = opening.width ?? OPENING_BY_ID[opening.type]?.w ?? 0;
  const len = wallLength(room, opening.wall);
  const clamped = clampOpeningOffset(room, opening.wall, opening.offset ?? 0, width);
  return Math.max(0, len - width - clamped);
}

export function hasOpeningOverlap(
  state,
  room,
  wall,
  offset,
  openingWidth,
  ignoreId = null,
  minClearance = 0
) {
  if (!room) return false;
  const w =
    typeof openingWidth === 'number' && Number.isFinite(openingWidth) && openingWidth > 0
      ? openingWidth
      : 0;
  const start = offset;
  const end = offset + w;
  const targetWallIdx = resolveWallIndex(wall);

  for (const other of room.openings || []) {
    if (!other || other.id === ignoreId) continue;
    if (other.wall !== wall && resolveWallIndex(other.wall) !== targetWallIdx) continue;
    const ow = other.width ?? OPENING_BY_ID[other.type]?.w ?? 0;
    const from = other.offset ?? 0;
    const to = from + ow;
    if (Math.min(to, end) - Math.max(from, start) > -minClearance + 1e-6) {
      return true;
    }
  }

  if (state && Array.isArray(state.rooms)) {
    const s1 = wallSeg(room, wall);
    if (s1.len > EPS) {
      for (const n of wallNeighbors(state.rooms, room, wall)) {
        const nWallIdx = n.wall !== undefined ? n.wall : n.neighborWall;
        for (const other of n.room.openings || []) {
          if (!other || other.id === ignoreId) continue;
          if (nWallIdx !== undefined && resolveWallIndex(other.wall) !== resolveWallIndex(nWallIdx))
            continue;
          const ow = other.width ?? OPENING_BY_ID[other.type]?.w ?? 0;
          const p1 = wallPoint(n.room, other.wall, other.offset ?? 0, 0);
          const p2 = wallPoint(n.room, other.wall, (other.offset ?? 0) + ow, 0);
          const t1 = (p1.x - s1.ax) * s1.dx + (p1.y - s1.ay) * s1.dy;
          const t2 = (p2.x - s1.ax) * s1.dx + (p2.y - s1.ay) * s1.dy;
          const from = Math.min(t1, t2);
          const to = Math.max(t1, t2);
          if (to > n.from + EPS && from < n.to - EPS) {
            if (Math.min(to, end) - Math.max(from, start) > -minClearance + 1e-6) {
              return true;
            }
          }
        }
      }
    }
  }

  return false;
}

export function setOpeningOffset(state, openingId, rawOffset, opts = {}) {
  if (!state || !openingId) return { ok: false, reason: 'not-found' };
  const hit = findOwner(state, openingId);
  if (!hit || hit.kind !== 'opening') return { ok: false, reason: 'not-found' };

  const room = ensureRoomCopy(state, hit.room);
  const o = room.openings.find((x) => x.id === openingId);
  if (!o) return { ok: false, reason: 'not-found' };

  const width = o.width ?? OPENING_BY_ID[o.type]?.w ?? 0;
  const len = wallLength(room, o.wall);

  if (typeof rawOffset !== 'number' || !Number.isFinite(rawOffset)) {
    return {
      ok: false,
      reason: 'invalid-number',
      offset: o.offset,
      cornerDistance: Math.max(0, len - width - o.offset),
    };
  }

  const clamped = clampOpeningOffset(room, o.wall, rawOffset, width);
  const minClearance = opts.minClearance ?? 0;
  if (
    opts.preventOverlap !== false &&
    hasOpeningOverlap(state, room, o.wall, clamped, width, o.id, minClearance)
  ) {
    return {
      ok: false,
      reason: 'overlap',
      offset: o.offset,
      cornerDistance: Math.max(0, len - width - o.offset),
    };
  }

  o.offset = clamped;
  return {
    ok: true,
    offset: clamped,
    cornerDistance: Math.max(0, len - width - clamped),
  };
}

export function setOpeningCornerDistance(state, openingId, rawCornerDistance, opts = {}) {
  if (!state || !openingId) return { ok: false, reason: 'not-found' };
  const hit = findOwner(state, openingId);
  if (!hit || hit.kind !== 'opening') return { ok: false, reason: 'not-found' };

  const width = hit.obj.width ?? OPENING_BY_ID[hit.obj.type]?.w ?? 0;
  const len = wallLength(hit.room, hit.obj.wall);
  const maxDist = Math.max(0, len - width);

  if (typeof rawCornerDistance !== 'number' || !Number.isFinite(rawCornerDistance)) {
    return {
      ok: false,
      reason: 'invalid-number',
      offset: hit.obj.offset,
      cornerDistance: Math.max(0, maxDist - hit.obj.offset),
    };
  }

  const clampedCorner = clampOpeningOffset(hit.room, hit.obj.wall, rawCornerDistance, width);
  const targetOffset = Math.max(0, maxDist - clampedCorner);
  return setOpeningOffset(state, openingId, targetOffset, opts);
}

export function addOpening(state, room, type, wall, offset, props = {}) {
  room = ensureRoomCopy(state, room);
  const def = OPENING_BY_ID[type] || {};
  const { preventOverlap = false, minClearance = 0, ...restProps } = props || {};
  const width = restProps.width ?? def.w ?? 0;
  const rawOffset = restProps.offset !== undefined ? restProps.offset : offset;
  const clampedOffset = clampOpeningOffset(room, wall, rawOffset, width);
  if (
    preventOverlap &&
    hasOpeningOverlap(state, room, wall, clampedOffset, width, null, minClearance)
  ) {
    return null;
  }
  const o = {
    id: nid(state, 'o'),
    type,
    kind: def.kind,
    wall,
    offset: clampedOffset,
    width,
    swing: 'in',
    ...restProps,
  };
  o.offset = clampOpeningOffset(room, o.wall, o.offset, o.width);
  if (def.presetKey && !o.presetKey) o.presetKey = def.presetKey;
  if (def.frameMaterial && !o.frameMaterial) o.frameMaterial = def.frameMaterial;
  if (def.frameColor && !o.frameColor) o.frameColor = def.frameColor;
  if (def.mullions && !o.mullions)
    o.mullions = typeof def.mullions === 'object' ? { ...def.mullions } : def.mullions;
  if (def.casing && !o.casing)
    o.casing = typeof def.casing === 'object' ? { ...def.casing } : def.casing;
  room.openings.push(o);
  return o;
}

/** Adds an item. Floor/ceiling items take x/y, wall items take wall+offset. */
export function addItem(state, room, type, props) {
  room = ensureRoomCopy(state, room);
  const def = ITEM_BY_ID[type];
  const item = { id: nid(state, 'i'), type, ...props };
  if (def.mount !== 'wall') item.rot = item.rot ?? 0;
  room.items.push(item);
  return item;
}

export function findOwner(state, id) {
  for (const room of state.rooms) {
    if (room.id === id) return { room, kind: 'room', obj: room };
    const o = room.openings.find((x) => x.id === id);
    if (o) return { room, kind: 'opening', obj: o };
    const i = room.items.find((x) => x.id === id);
    if (i) return { room, kind: 'item', obj: i };
  }
  return null;
}

export function removeById(state, id) {
  const hit = findOwner(state, id);
  if (!hit) return false;
  if (hit.kind === 'room') {
    state.rooms = state.rooms.filter((r) => r.id !== id);
  } else if (hit.kind === 'opening') {
    const r = ensureRoomCopy(state, hit.room);
    r.openings = r.openings.filter((x) => x.id !== id);
  } else {
    const r = ensureRoomCopy(state, hit.room);
    r.items = r.items.filter((x) => x.id !== id);
  }
  return true;
}

export function moveRoom(room, nx, ny, state = null) {
  if (state) room = ensureRoomCopy(state, room);
  const dx = nx - room.x;
  const dy = ny - room.y;
  room.x = nx;
  room.y = ny;
  const pts = getRoomPoints(room);
  room.points = pts.map((p) => ({ x: p.x + dx, y: p.y + dy }));
  if (room.floorMesh && Array.isArray(room.floorMesh.vertices)) {
    for (const v of room.floorMesh.vertices) {
      v.x += dx;
      v.y += dy;
    }
  }
  if (room.ceilingMesh && Array.isArray(room.ceilingMesh.vertices)) {
    for (const v of room.ceilingMesh.vertices) {
      v.x += dx;
      v.y += dy;
    }
  }
  for (const it of room.items)
    if (it.x !== undefined) {
      it.x += dx;
      it.y += dy;
    }
}

export function resizeRoom(room, x, y, w, h, state = null) {
  if (state) room = ensureRoomCopy(state, room);
  room.x = x;
  room.y = y;
  room.w = w;
  room.h = h;
  room.points = [
    { x, y },
    { x: x + w, y },
    { x: x + w, y: y + h },
    { x, y: y + h },
  ];
  const floorZ = room.floorMesh?.VertexZArray || null;
  const ceilingZ = room.ceilingMesh?.VertexZArray || null;
  room.floorMesh = createMeshGraphFromPolygon(room.points, 0, floorZ);
  room.ceilingMesh = createMeshGraphFromPolygon(room.points, room.ceiling ?? 96, ceilingZ);
  for (const o of room.openings) {
    o.offset = clampOpeningOffset(room, o.wall, o.offset, o.width);
  }
}

function hasPolygonSelfIntersection(points) {
  if (!Array.isArray(points) || points.length < 3) return true;
  const n = points.length;

  function ccw(A, B, C) {
    return (C.y - A.y) * (B.x - A.x) > (B.y - A.y) * (C.x - A.x);
  }

  function properIntersect(A, B, C, D) {
    return ccw(A, C, D) !== ccw(B, C, D) && ccw(A, B, C) !== ccw(A, B, D);
  }

  for (let i = 0; i < n; i++) {
    const pPrev = points[(i - 1 + n) % n];
    const pCurr = points[i];
    const pNext = points[(i + 1) % n];
    const v1x = pCurr.x - pPrev.x;
    const v1y = pCurr.y - pPrev.y;
    const v2x = pNext.x - pCurr.x;
    const v2y = pNext.y - pCurr.y;
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(v2x, v2y);
    if (l1 < 1e-4 || l2 < 1e-4) return true;
    // Detect 180-degree folded edge
    const cos = (v1x * v2x + v1y * v2y) / (l1 * l2);
    if (cos < -0.9999) return true;
  }

  for (let i = 0; i < n; i++) {
    const a1 = points[i];
    const a2 = points[(i + 1) % n];
    for (let j = i + 1; j < n; j++) {
      if (Math.abs(i - j) <= 1 || (i === 0 && j === n - 1)) continue;
      const b1 = points[j];
      const b2 = points[(j + 1) % n];
      if (properIntersect(a1, a2, b1, b2)) return true;
    }
  }
  return false;
}

export function updateRoomPoints(room, points, state = null) {
  if (state) room = ensureRoomCopy(state, room);
  room.points = points.map((p) => ({ x: p.x, y: p.y }));
  const bbox = getRoomBoundingBox(room.points);
  room.x = bbox.x;
  room.y = bbox.y;
  room.w = bbox.w;
  room.h = bbox.h;
  const floorZ = room.floorMesh?.VertexZArray || null;
  const ceilingZ = room.ceilingMesh?.VertexZArray || null;
  room.floorMesh = createMeshGraphFromPolygon(room.points, 0, floorZ);
  room.ceilingMesh = createMeshGraphFromPolygon(room.points, room.ceiling ?? 96, ceilingZ);
  room.walls ||= {};
  room.wallUV ||= {};
  for (const w of getRoomWallKeys(room)) {
    if (room.walls[w] === undefined) {
      room.walls[w] = getWallFinish(room, w);
    }
    if (room.wallUV[w] === undefined) {
      room.wallUV[w] = getWallUV(room, w);
    }
  }
  for (const o of room.openings) {
    const clamped = clampOpeningOffset(room, o.wall, o.offset, o.width);
    const len = wallLength(room, o.wall);
    if (len >= o.width + 12) {
      o.offset = Math.max(6, Math.min(clamped, len - o.width - 6));
    } else {
      o.offset = clamped;
    }
  }
  for (const it of room.items) {
    const def = ITEM_BY_ID[it.type];
    if (def && def.mount === 'wall' && it.wall !== undefined) {
      const len = wallLength(room, it.wall);
      if (len >= 16) {
        it.offset = Math.max(8, Math.min(it.offset, len - 8));
      } else {
        it.offset = Math.max(0, Math.min(it.offset, Math.max(0, len)));
      }
    }
  }
}

/**
 * Compute updated room polygon vertices when setting a single wall segment's length
 * along its existing wall vector while preserving room closure.
 */
export function computeAdjustedWallPoints(room, wallKeyOrIndex, targetLength, opts = {}) {
  const minClearSpan = typeof opts.minClearSpan === 'number' ? opts.minClearSpan : 36;
  if (!room) {
    return { ok: false, error: 'Room is required.' };
  }
  if (typeof targetLength !== 'number' || !Number.isFinite(targetLength) || targetLength <= 0) {
    return { ok: false, error: 'Enter a valid positive wall length.' };
  }
  if (targetLength < minClearSpan) {
    return {
      ok: false,
      error: `Wall length must be at least ${minClearSpan} in (${(minClearSpan / 12).toFixed(0)} ft) clear span.`,
    };
  }

  const pts = getRoomPoints(room).map((p) => ({ x: p.x, y: p.y }));
  const n = pts.length;
  if (n < 3) {
    return { ok: false, error: 'Room polygon requires at least 3 vertices.' };
  }

  const idx = resolveWallIndex(wallKeyOrIndex) % n;
  let startIdx;
  let endIdx;
  if (n === 4) {
    if (idx === 0) {
      startIdx = 0;
      endIdx = 1;
    } else if (idx === 1) {
      startIdx = 1;
      endIdx = 2;
    } else if (idx === 2) {
      startIdx = 3;
      endIdx = 2;
    } else {
      startIdx = 0;
      endIdx = 3;
    }
  } else {
    startIdx = idx;
    endIdx = (idx + 1) % n;
  }

  const seg = wallSeg(room, idx);
  const clean = (val) => {
    const rounded = Math.round(val);
    return Math.abs(val - rounded) < 1e-9 ? rounded : Number(val.toFixed(6));
  };

  const nextPts = pts.map((p) => ({ ...p }));
  nextPts[endIdx] = {
    x: clean(pts[startIdx].x + seg.dx * targetLength),
    y: clean(pts[startIdx].y + seg.dy * targetLength),
  };

  if (hasPolygonSelfIntersection(nextPts)) {
    return {
      ok: false,
      error: 'Wall length causes polygon self-intersection.',
      points: nextPts,
    };
  }

  const area = polygonArea(nextPts);
  const bbox = getRoomBoundingBox(nextPts);
  if (area < minClearSpan * minClearSpan * 0.25 || bbox.w < minClearSpan || bbox.h < minClearSpan) {
    return {
      ok: false,
      error: `Room clear span must be at least ${minClearSpan} in (${(minClearSpan / 12).toFixed(0)} ft).`,
      points: nextPts,
    };
  }

  return {
    ok: true,
    points: nextPts,
    wallIndex: idx,
    startIndex: startIdx,
    endIndex: endIdx,
    lengthInches: targetLength,
  };
}

/**
 * Adjust a single wall segment's length along its wall vector and update the room polygon.
 */
export function adjustRoomWallLength(room, wallKeyOrIndex, targetLength, state = null, opts = {}) {
  const computed = computeAdjustedWallPoints(room, wallKeyOrIndex, targetLength, opts);
  if (!computed.ok) {
    return computed;
  }
  updateRoomPoints(room, computed.points, state);
  return computed;
}

const wallDir = { N: 0, S: 180, E: 90, W: 270 }; // item rotation for a back against that wall

/** Position an item with its back on `wall`. along: 'start'|'center'|'end'|inches. Returns item props. */
export function backToWall(room, def, wall, along, off = 0) {
  const ir = interior(room);
  const rot = wallDir[wall];
  const swap = rot % 180 !== 0;
  const w = swap ? def.d : def.w;
  const d = swap ? def.w : def.d;
  const span = wall === 'N' || wall === 'S' ? ir.w : ir.h;
  const itemLen = wall === 'N' || wall === 'S' ? w : d;
  let c;
  if (along === 'start') c = itemLen / 2;
  else if (along === 'end') c = span - itemLen / 2;
  else if (along === 'center') c = span / 2;
  else c = along + itemLen / 2;
  c += off;
  if (wall === 'N') return { x: ir.x + c, y: ir.y + d / 2, rot };
  if (wall === 'S') return { x: ir.x + c, y: ir.y + ir.h - d / 2, rot };
  if (wall === 'W') return { x: ir.x + w / 2, y: ir.y + c, rot };
  return { x: ir.x + ir.w - w / 2, y: ir.y + c, rot };
}

export function placeFromSpec(state, room, spec) {
  const def = ITEM_BY_ID[spec.type];
  const ir = interior(room);
  if (spec.pos) {
    return addItem(state, room, spec.type, {
      x: ir.x + ir.w * spec.pos[0] + (spec.dx || 0),
      y: ir.y + ir.h * spec.pos[1] + (spec.dy || 0),
      rot: spec.rot || 0,
    });
  }
  return addItem(state, room, spec.type, backToWall(room, def, spec.wall, spec.along, spec.off));
}

/** Create a full room from a room kit at (x,y). Opening offsets are in wall coordinates. */
export function placeRoomKit(state, kitId, x, y, level = 0) {
  const kit = ROOM_KIT_BY_ID[kitId];
  const room = createRoom(state, kit.type, snap(x), snap(y), kit.w, kit.h, {
    floor: kit.floor,
    wallFinish: kit.wallFinish,
    level,
  });
  for (const o of kit.openings) addOpening(state, room, o.type, o.wall, o.offset);
  for (const spec of kit.items) placeFromSpec(state, room, spec);
  return room;
}

// ---- persistence ----
export function getWallBulge(room, wall) {
  return geomGetWallBulge(room, wall);
}

export function setWallBulge(room, wall, bulge, state = null) {
  if (!room || wall === undefined || wall === null) return 0;
  if (state) room = ensureRoomCopy(state, room);
  const pts = getRoomPoints(room);
  const idx = resolveWallIndex(wall) % pts.length;
  const cleanBulge = !Number.isFinite(bulge) || Math.abs(bulge) < 1e-12 ? 0 : bulge;

  if (Array.isArray(room.bulges)) {
    const next = Array.from({ length: pts.length }, (_, i) => Number(room.bulges[i]) || 0);
    next[idx] = cleanBulge;
    room.bulges = next;
  } else if (pts.length === 4) {
    const wallKey = LEGACY_WALL_NAMES[idx];
    room.bulges = {
      N: geomGetWallBulge(room, 'N'),
      E: geomGetWallBulge(room, 'E'),
      S: geomGetWallBulge(room, 'S'),
      W: geomGetWallBulge(room, 'W'),
      ...(room.bulges && typeof room.bulges === 'object' ? room.bulges : {}),
      [wallKey]: cleanBulge,
    };
  } else {
    const next = Array.from({ length: pts.length }, (_, i) => geomGetWallBulge(room, i));
    next[idx] = cleanBulge;
    room.bulges = next;
  }

  const rawPts = room.points || room.corners || room.vertices;
  if (Array.isArray(rawPts) && rawPts[idx] && typeof rawPts[idx].bulge === 'number') {
    rawPts[idx] = { ...rawPts[idx], bulge: cleanBulge };
  }
  return cleanBulge;
}

function isValidWallKey(wall) {
  if (wall === undefined || wall === null || wall === '') return false;
  if (typeof wall === 'number') return Number.isFinite(wall) && wall >= 0;
  return typeof wall === 'string' && wall.trim() !== '';
}

function parseWallIndex(wall) {
  if (typeof wall === 'number') {
    return Number.isFinite(wall) && wall >= 0 ? Math.trunc(wall) : null;
  }
  if (typeof wall === 'string') {
    const trimmed = wall.trim();
    if (LEGACY_WALL_MAP[trimmed] !== undefined) return LEGACY_WALL_MAP[trimmed];
    if (/^\d+$/.test(trimmed)) return parseInt(trimmed, 10);
  }
  return null;
}

function resolveCanonicalWallKey(room, wall) {
  if (!isValidWallKey(wall)) return null;
  const idx = parseWallIndex(wall);
  if (idx === null) return String(wall).trim();
  const pts = getRoomPoints(room);
  if (pts.length === 4 && idx < LEGACY_WALL_NAMES.length) {
    return LEGACY_WALL_NAMES[idx];
  }
  return idx;
}

function getWallLookupKeys(room, wall) {
  if (!isValidWallKey(wall)) return [];
  const keys = [];
  const pushKey = (k) => {
    if (k !== undefined && k !== null && k !== '') {
      const str = String(k);
      if (!keys.some((existing) => String(existing) === str)) {
        keys.push(k);
      }
    }
  };
  const canonical = resolveCanonicalWallKey(room, wall);
  const idx = parseWallIndex(wall);
  pushKey(wall);
  pushKey(canonical);
  if (idx !== null) {
    pushKey(idx);
    if (idx >= 0 && idx < LEGACY_WALL_NAMES.length) {
      pushKey(LEGACY_WALL_NAMES[idx]);
    }
  }
  return keys;
}

function clearNonCanonicalWallAliases(map, room, wall, canonicalKey) {
  if (!map || typeof map !== 'object') return;
  const canonicalStr = String(canonicalKey);
  for (const k of getWallLookupKeys(room, wall)) {
    if (String(k) !== canonicalStr && Object.prototype.hasOwnProperty.call(map, k)) {
      delete map[k];
    }
  }
}

export function getWallFinish(room, wall, fallback = 'paint_white') {
  if (!room || !isValidWallKey(wall)) return fallback;
  if (!room.walls || typeof room.walls !== 'object') return fallback;
  for (const k of getWallLookupKeys(room, wall)) {
    const val = room.walls[k];
    if (typeof val === 'string' && val !== '') return val;
  }
  return fallback;
}

export function setWallFinish(room, wall, finishId) {
  if (!room || !isValidWallKey(wall) || !finishId) return;
  room.walls ||= {};
  const canonicalKey = resolveCanonicalWallKey(room, wall);
  if (canonicalKey === null) return;
  clearNonCanonicalWallAliases(room.walls, room, wall, canonicalKey);
  room.walls[canonicalKey] = finishId;
}

export function getWallUV(room, wall) {
  if (!room || !isValidWallKey(wall)) return { ...DEFAULT_UV_TRANSFORM };
  room.wallUV ||= {};
  let uv = null;
  for (const k of getWallLookupKeys(room, wall)) {
    if (room.wallUV[k] && typeof room.wallUV[k] === 'object') {
      uv = room.wallUV[k];
      break;
    }
  }
  uv ||= {};
  return {
    scaleU: typeof uv.scaleU === 'number' ? uv.scaleU : 1.0,
    scaleV: typeof uv.scaleV === 'number' ? uv.scaleV : 1.0,
    rotation: typeof uv.rotation === 'number' ? uv.rotation : 0,
    offsetU: typeof uv.offsetU === 'number' ? uv.offsetU : 0,
    offsetV: typeof uv.offsetV === 'number' ? uv.offsetV : 0,
  };
}

export function setWallUV(room, wall, params = {}) {
  if (!room || !isValidWallKey(wall)) return;
  room.wallUV ||= {};
  const current = getWallUV(room, wall);
  const canonicalKey = resolveCanonicalWallKey(room, wall);
  if (canonicalKey === null) return;
  clearNonCanonicalWallAliases(room.wallUV, room, wall, canonicalKey);
  room.wallUV[canonicalKey] = {
    scaleU: typeof params.scaleU === 'number' ? params.scaleU : current.scaleU,
    scaleV: typeof params.scaleV === 'number' ? params.scaleV : current.scaleV,
    rotation: typeof params.rotation === 'number' ? params.rotation : current.rotation,
    offsetU: typeof params.offsetU === 'number' ? params.offsetU : current.offsetU,
    offsetV: typeof params.offsetV === 'number' ? params.offsetV : current.offsetV,
  };
}

export function applyWallUV(state, params, { scope = 'single', room, wall, level = 0 } = {}) {
  const applyToRoomWall = (r, w) => setWallUV(r, w, params);
  if (scope === 'plan') {
    for (const r of state.rooms) for (const w of getRoomWallKeys(r)) applyToRoomWall(r, w);
  } else if (scope === 'level') {
    for (const r of state.rooms.filter((rm) => (rm.level || 0) === level))
      for (const w of getRoomWallKeys(r)) applyToRoomWall(r, w);
  } else if (scope === 'room') {
    if (room) for (const w of getRoomWallKeys(room)) applyToRoomWall(room, w);
  } else {
    if (room && isValidWallKey(wall)) applyToRoomWall(room, wall);
  }
}

export function applyWallFinish(state, finishId, { scope = 'single', room, wall, level = 0 } = {}) {
  if (scope === 'plan') {
    for (const r of state.rooms) for (const w of getRoomWallKeys(r)) setWallFinish(r, w, finishId);
  } else if (scope === 'level') {
    for (const r of state.rooms.filter((rm) => (rm.level || 0) === level))
      for (const w of getRoomWallKeys(r)) setWallFinish(r, w, finishId);
  } else if (scope === 'room') {
    if (room) for (const w of getRoomWallKeys(room)) setWallFinish(room, w, finishId);
  } else {
    if (room && isValidWallKey(wall)) setWallFinish(room, wall, finishId);
  }
}

const WALL_ASSEMBLY_LAYER_BOUNDS = {
  gypsumThickness: { min: 0, max: 48 },
  studDepth: { min: 1.5, max: 48 },
  sheathingThickness: { min: 0, max: 48 },
  airGapThickness: { min: 0, max: 48 },
  claddingThickness: { min: 0, max: 48 },
};

export function clampWallAssemblyOverrides(overrides) {
  if (!overrides || typeof overrides !== 'object') return {};
  const normalized = { ...overrides };
  if (normalized.gypsumThickness === undefined && normalized.layerThickness !== undefined) {
    normalized.gypsumThickness = normalized.layerThickness;
  }
  if (normalized.airGapThickness === undefined && normalized.claddingOffset !== undefined) {
    normalized.airGapThickness = normalized.claddingOffset;
  }
  const clamped = {};
  for (const [key, bounds] of Object.entries(WALL_ASSEMBLY_LAYER_BOUNDS)) {
    const raw = normalized[key];
    if (raw === undefined || raw === null || raw === '') continue;
    const num = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(num)) continue;
    clamped[key] = Math.min(bounds.max, Math.max(bounds.min, num));
  }
  return clamped;
}

export function getWallAssemblyOverrides(room, wall) {
  if (!room || !isValidWallKey(wall)) return {};
  if (!room.wallAssemblyOverrides || typeof room.wallAssemblyOverrides !== 'object') return {};
  for (const k of getWallLookupKeys(room, wall)) {
    const existing = room.wallAssemblyOverrides[k];
    if (existing && typeof existing === 'object') {
      return clampWallAssemblyOverrides(existing);
    }
  }
  return {};
}

export function setWallAssemblyOverrides(room, wall, overrides) {
  if (!room || !isValidWallKey(wall)) return;
  const canonicalKey = resolveCanonicalWallKey(room, wall);
  if (canonicalKey === null) return;
  const isReset =
    overrides == null ||
    overrides.reset === true ||
    (typeof overrides === 'object' && Object.keys(overrides).length === 0);
  if (isReset) {
    if (room.wallAssemblyOverrides && typeof room.wallAssemblyOverrides === 'object') {
      for (const k of getWallLookupKeys(room, wall)) {
        delete room.wallAssemblyOverrides[k];
      }
    }
    return;
  }
  const sanitized = clampWallAssemblyOverrides(overrides);
  if (Object.keys(sanitized).length === 0) return;
  room.wallAssemblyOverrides ||= {};
  const current = getWallAssemblyOverrides(room, wall);
  clearNonCanonicalWallAliases(room.wallAssemblyOverrides, room, wall, canonicalKey);
  room.wallAssemblyOverrides[canonicalKey] = {
    ...current,
    ...sanitized,
  };
}

export function applyWallAssemblyOverrides(
  state,
  overrides,
  { scope = 'single', room, wall, level = 0 } = {}
) {
  if (scope === 'plan') {
    if (!state || !Array.isArray(state.rooms)) return;
    for (const r of state.rooms) {
      const target = ensureRoomCopy(state, r);
      for (const w of getRoomWallKeys(target)) setWallAssemblyOverrides(target, w, overrides);
    }
  } else if (scope === 'level') {
    if (!state || !Array.isArray(state.rooms)) return;
    for (const r of state.rooms.filter((rm) => (rm.level || 0) === level)) {
      const target = ensureRoomCopy(state, r);
      for (const w of getRoomWallKeys(target)) setWallAssemblyOverrides(target, w, overrides);
    }
  } else if (scope === 'room') {
    const target = ensureRoomCopy(state, room);
    if (target) {
      for (const w of getRoomWallKeys(target)) setWallAssemblyOverrides(target, w, overrides);
    }
  } else {
    const target = ensureRoomCopy(state, room);
    if (target && isValidWallKey(wall)) {
      setWallAssemblyOverrides(target, wall, overrides);
    }
  }
}

export function applyFloorFinish(state, finishId, { scope = 'single', room, level = 0 } = {}) {
  if (scope === 'plan') {
    for (const r of state.rooms) r.floor = finishId;
  } else if (scope === 'level') {
    for (const r of state.rooms.filter((rm) => (rm.level || 0) === level)) r.floor = finishId;
  } else {
    if (room) room.floor = finishId;
  }
}

export function nearestWallOnLevel(state, p, level = 0, maxDist = 24, onlyRoom = null) {
  let best = null;
  const rooms = onlyRoom ? [onlyRoom] : state.rooms.filter((r) => (r.level || 0) === level);
  for (const room of rooms) {
    const pts = getRoomPoints(room);
    const inside = pointInPolygon(p, pts) ? 0 : 1;
    for (const wall of getRoomWallKeys(room)) {
      const s = wallSeg(room, wall);
      const t = Math.max(0, Math.min(s.len, (p.x - s.ax) * s.dx + (p.y - s.ay) * s.dy));
      const cx = s.ax + s.dx * t;
      const cy = s.ay + s.dy * t;
      const d = Math.hypot(p.x - cx, p.y - cy);
      const score = d + inside * 0.3;
      if (d <= maxDist && (!best || score < best.score)) best = { room, wall, t, d, score };
    }
  }
  return best;
}

export function roomAtOnLevel(state, p, level = 0) {
  return (
    state.rooms
      .filter(
        (r) =>
          (r.level || 0) === level &&
          p.x >= r.x - WT / 2 &&
          p.x <= r.x + r.w + WT / 2 &&
          p.y >= r.y - WT / 2 &&
          p.y <= r.y + r.h + WT / 2
      )
      .sort((a, b) => a.w * a.h - b.w * b.h)[0] || null
  );
}

export function sampleFinishAt(state, p, level = 0, maxDist = 24) {
  const nw = nearestWallOnLevel(state, p, level, maxDist);
  if (nw)
    return {
      kind: 'wall',
      finishId: getWallFinish(nw.room, nw.wall),
      room: nw.room,
      wall: nw.wall,
    };
  const r = roomAtOnLevel(state, p, level);
  if (r) return { kind: 'floor', finishId: r.floor, room: r };
  return null;
}

const SECRET_KEY_FIELD_NAMES = new Set([
  'googleMapsApiKey',
  'googleApiKey',
  'mapsApiKey',
  'apiKey',
]);

export function serialize(state) {
  return JSON.stringify(
    state,
    (key, val) => {
      if (SECRET_KEY_FIELD_NAMES.has(key)) return undefined;
      if (typeof val === 'string' && val.startsWith('http') && /[?&]key=[^&]+/i.test(val)) {
        return val.replace(/([?&])key=[^&]+(&?)/gi, (_, p1, p2) => (p2 ? p1 : ''));
      }
      return val;
    },
    1
  );
}
export function deserialize(text) {
  const s = JSON.parse(text);
  if (!s || !Array.isArray(s.rooms)) throw new Error('Not a Homegen plan');
  s.nextId = s.nextId || 1000;
  if (s.background) {
    if (s.background.attributionText !== undefined)
      s.background.attributionText = s.background.attributionText || null;
    if (s.background.provider !== undefined) s.background.provider = s.background.provider || null;
    if (s.background.licenseUrl !== undefined)
      s.background.licenseUrl = s.background.licenseUrl || null;
    if (s.background.logoUrl !== undefined) s.background.logoUrl = s.background.logoUrl || null;
    if (s.background.isGeospatial !== undefined)
      s.background.isGeospatial = !!s.background.isGeospatial;
    if (s.background.presetKey !== undefined)
      s.background.presetKey = s.background.presetKey || null;

    if (s.background.affineMatrix && Array.isArray(s.background.affineMatrix)) {
      s.background.x = s.background.affineMatrix[4];
      s.background.y = s.background.affineMatrix[5];
      s.background.scale = Math.hypot(s.background.affineMatrix[0], s.background.affineMatrix[1]);

      if (!s.background.geoBounds || typeof s.background.geoBounds !== 'object') {
        const w = s.background.width || 1000;
        const h = s.background.height || 1000;
        s.background.geoBounds = computeGeoBounds(
          s.background.affineMatrix,
          w,
          h,
          s.background.worldfileCRS || 'PLAN'
        );
      }
    }
  } else {
    s.background = null;
  }
  s.customFinishes = s.customFinishes || [];
  if (!s.crs || typeof s.crs !== 'object' || !isValidEPSGCode(s.crs.epsg)) {
    const fallback = defaultCRS();
    const existingCrs = s.crs && typeof s.crs === 'object' ? s.crs : {};
    const epsg = isValidEPSGCode(existingCrs.epsg)
      ? normalizeEPSGCode(existingCrs.epsg)
      : fallback.epsg;
    s.crs = {
      epsg,
      proj4: getEPSGDefinition(epsg) || existingCrs.proj4 || fallback.proj4,
      wkt: existingCrs.wkt || getEPSGWkt(epsg),
      origin: normalizeOriginObject(existingCrs.origin, fallback.origin),
      units: existingCrs.units || fallback.units,
      geojson: existingCrs.geojson || fallback.geojson,
    };
  } else {
    const fallback = defaultCRS();
    s.crs.epsg = normalizeEPSGCode(s.crs.epsg);
    s.crs.proj4 = s.crs.proj4 || getEPSGDefinition(s.crs.epsg) || fallback.proj4;
    s.crs.wkt = s.crs.wkt || fallback.wkt;
    s.crs.origin = s.crs.origin || s.site?.origin || fallback.origin;
    s.crs.units = s.crs.units || fallback.units;
    s.crs.geojson = s.crs.geojson || fallback.geojson;
  }
  if (s.site && typeof s.site === 'object') {
    const rawOrigin = s.site.origin;
    let siteOrigin = null;
    if (Array.isArray(rawOrigin) && rawOrigin.length >= 2) {
      const lon = Number(rawOrigin[0]);
      const lat = Number(rawOrigin[1]);
      if (Number.isFinite(lon) && Number.isFinite(lat)) {
        siteOrigin = { longitude: lon, latitude: lat };
      }
    } else if (rawOrigin && typeof rawOrigin === 'object') {
      const lon = Number(rawOrigin.longitude ?? rawOrigin.lon ?? rawOrigin.x);
      const lat = Number(rawOrigin.latitude ?? rawOrigin.lat ?? rawOrigin.y);
      if (Number.isFinite(lon) && Number.isFinite(lat)) {
        siteOrigin = { longitude: lon, latitude: lat };
      }
    }
    const siteCrs = s.site.crs
      ? isValidEPSGCode(s.site.crs)
        ? normalizeEPSGCode(s.site.crs)
        : String(s.site.crs)
      : s.crs.epsg;
    const siteSourceCrs = s.site.sourceCRS
      ? isValidEPSGCode(s.site.sourceCRS)
        ? normalizeEPSGCode(s.site.sourceCRS)
        : String(s.site.sourceCRS)
      : siteCrs;
    s.site.crs = siteCrs;
    s.site.sourceCRS = siteSourceCrs;
    s.site.origin = siteOrigin || (s.crs?.origin ? { ...s.crs.origin } : null);
    s.site.rawGeoJSON =
      s.site.rawGeoJSON && typeof s.site.rawGeoJSON === 'object' ? s.site.rawGeoJSON : null;
    s.site.features = Array.isArray(s.site.features) ? s.site.features : [];
    s.site.segments = Array.isArray(s.site.segments) ? s.site.segments : [];
    s.site.layers = Array.isArray(s.site.layers) ? s.site.layers : [];
    if (s.site.spatialIndex && typeof s.site.spatialIndex.querySetbackViolations !== 'function') {
      delete s.site.spatialIndex;
    }
    const canonicalOrigin = normalizeOriginObject(s.site.origin ?? s.crs.origin, s.crs.origin);
    const siteEpsg = isValidEPSGCode(s.site.crs) ? normalizeEPSGCode(s.site.crs) : s.crs.epsg;
    const planSource = {
      epsg: 'PLAN',
      origin: [canonicalOrigin.longitude, canonicalOrigin.latitude],
    };

    if (Array.isArray(s.site.features)) {
      for (const feat of s.site.features) {
        if (!feat || typeof feat !== 'object') continue;
        feat.type = 'Feature';
        if (!feat.geometry && Array.isArray(feat.points) && feat.points.length >= 2) {
          const validPts = feat.points.filter(
            (p) => p && Number.isFinite(p.x) && Number.isFinite(p.y)
          );
          if (validPts.length >= 2) {
            const rawCoords = validPts.map((p) => reproject([p.x, p.y], planSource, siteEpsg));
            const firstPt = validPts[0];
            const lastPt = validPts[validPts.length - 1];
            const isClosedRing =
              validPts.length >= 4 && firstPt.x === lastPt.x && firstPt.y === lastPt.y;
            const isPolygon = isClosedRing || (feat.layerKind === 'lot' && validPts.length >= 3);
            if (isPolygon) {
              const firstC = rawCoords[0];
              const lastC = rawCoords[rawCoords.length - 1];
              const ringCoords =
                firstC[0] === lastC[0] && firstC[1] === lastC[1]
                  ? rawCoords
                  : [...rawCoords, [...firstC]];
              feat.geometry = {
                type: 'Polygon',
                coordinates: [ringCoords],
              };
            } else {
              feat.geometry = {
                type: 'LineString',
                coordinates: rawCoords,
              };
            }
          }
        }
      }
    }

    if (Array.isArray(s.site.segments)) {
      for (const seg of s.site.segments) {
        if (seg && seg.p1 && seg.p2 && !Array.isArray(seg.pts)) {
          seg.pts = [seg.p1, seg.p2];
        }
      }
    }

    if (isValidEPSGCode(s.site.crs)) {
      syncStateCRS(s, s.site.crs, canonicalOrigin);
    }
  } else {
    s.site = null;
  }
  s.settings ||= {};
  s.settings.branding = {
    logoDataUrl: s.settings.branding?.logoDataUrl || null,
    stamp: {
      shape: 'circle',
      titleText: 'APPROVED',
      subtitleText: 'ARCHITECTURAL PLAN',
      licenseText: '',
      dateText: '',
      borderColor: '#d32f2f',
      borderStyle: 'solid',
      textColor: '#d32f2f',
      opacity: 0.9,
      enabled: true,
      ...s.settings.branding?.stamp,
    },
    watermark: {
      text: '',
      color: '#9e9e9e',
      opacity: 0.2,
      fontSize: 24,
      angle: -45,
      enabled: true,
      ...s.settings.branding?.watermark,
    },
  };
  for (const r of s.rooms) {
    r.openings ||= [];
    r.items ||= [];
    if (r.level == null) r.level = 0;
    r.walls ||= {};
    r.wallUV ||= {};
    const pts = getRoomPoints(r);
    r.points = pts;
    const bbox = getRoomBoundingBox(pts);
    r.x = bbox.x;
    r.y = bbox.y;
    r.w = bbox.w;
    r.h = bbox.h;
    for (const w of getRoomWallKeys(r)) {
      if (r.walls[w] === undefined) {
        r.walls[w] = getWallFinish(r, w);
      }
      r.wallUV[w] = getWallUV(r, w);
    }
    if (r.wallAssemblyOverrides && typeof r.wallAssemblyOverrides === 'object') {
      const sanitizedOverrides = {};
      for (const [wKey, wOverrides] of Object.entries(r.wallAssemblyOverrides)) {
        const cleaned = clampWallAssemblyOverrides(wOverrides);
        if (Object.keys(cleaned).length > 0) {
          sanitizedOverrides[wKey] = cleaned;
        }
      }
      r.wallAssemblyOverrides = sanitizedOverrides;
    }
  }
  const maxRoomLevel = s.rooms.length
    ? Math.max(...s.rooms.map((r) => (r.level != null ? r.level : 0)))
    : 0;
  const minRoomLevel = s.rooms.length
    ? Math.min(...s.rooms.map((r) => (r.level != null ? r.level : 0)))
    : 0;
  s.levels = Math.max(s.levels || 1, maxRoomLevel + 1);

  if (!Array.isArray(s.levelMetadata) || s.levelMetadata.length === 0) {
    s.levelMetadata = [];
    const minL = Math.min(0, minRoomLevel);
    const maxL = Math.max((s.levels || 1) - 1, maxRoomLevel);
    for (let l = minL; l <= maxL; l++) {
      s.levelMetadata.push(defaultLevelDescriptor(l));
    }
  } else {
    for (const r of s.rooms) {
      const l = r.level != null ? r.level : 0;
      if (!s.levelMetadata.some((m) => m && m.index === l)) {
        s.levelMetadata.push(defaultLevelDescriptor(l));
      }
    }
    s.levelMetadata.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  }
  s.elevationGrid = s.elevationGrid ? deserializeElevationGrid(s.elevationGrid) : null;
  for (const finish of s.customFinishes) {
    registerCustomWallFinish(finish, s);
  }
  migratePlanTo3DMeshGraph(s);
  return s;
}

const UNICODE_FRACTIONS = {
  '¼': ' 1/4',
  '½': ' 1/2',
  '¾': ' 3/4',
  '⅓': ' 1/3',
  '⅔': ' 2/3',
  '⅛': ' 1/8',
  '⅜': ' 3/8',
  '⅝': ' 5/8',
  '⅞': ' 7/8',
};

const DISTANCE_NUM_PATTERN =
  '(?:\\d+\\s*(?:\\s+|-)\\s*\\d+\\s*\\/\\s*\\d+|\\d+\\s*\\/\\s*\\d+|\\d+(?:\\.\\d+)?|\\.\\d+)';
const FT_UNIT_PATTERN = "(?:'|feet(?![a-z])|foot(?![a-z])|ft(?:\\.(?!\\d))?(?![a-z]))";
const IN_UNIT_PATTERN = '(?:"|inches(?![a-z])|inch(?![a-z])|in(?:\\.(?!\\d))?(?![a-z]))';

const FT_IN_DISTANCE_RE = new RegExp(
  `^(${DISTANCE_NUM_PATTERN})\\s*${FT_UNIT_PATTERN}(?:\\s*(?:-\\s*)?(${DISTANCE_NUM_PATTERN})\\s*(?:${IN_UNIT_PATTERN})?\\s*)?$`
);
const IN_ONLY_DISTANCE_RE = new RegExp(`^(${DISTANCE_NUM_PATTERN})\\s*${IN_UNIT_PATTERN}$`);
const METRIC_DISTANCE_RE = new RegExp(
  `^(${DISTANCE_NUM_PATTERN})\\s*(mm|millimet(?:er|re)s?|cm|centimet(?:er|re)s?|m|met(?:er|re)s?)$`
);
const UNITLESS_DISTANCE_RE = new RegExp(`^(${DISTANCE_NUM_PATTERN})$`);

function parseNumericToken(raw) {
  const s = raw.trim();
  const mixedMatch = s.match(/^(\d+)\s*(?:\s+|-)\s*(\d+)\s*\/\s*(\d+)$/);
  if (mixedMatch) {
    const whole = parseInt(mixedMatch[1], 10);
    const num = parseInt(mixedMatch[2], 10);
    const den = parseInt(mixedMatch[3], 10);
    if (den === 0) return NaN;
    return whole + num / den;
  }
  const fracMatch = s.match(/^(\d+)\s*\/\s*(\d+)$/);
  if (fracMatch) {
    const num = parseInt(fracMatch[1], 10);
    const den = parseInt(fracMatch[2], 10);
    if (den === 0) return NaN;
    return num / den;
  }
  const val = Number(s);
  return Number.isFinite(val) ? val : NaN;
}

export function parseDistanceInInches(str, options = {}) {
  const {
    defaultUnit = 'auto',
    allowZero = false,
    allowNegative = false,
  } = options && typeof options === 'object' ? options : {};

  if (str === null || str === undefined) return null;
  if (typeof str === 'number') {
    if (!Number.isFinite(str)) return null;
    if (str < 0 && !allowNegative) return null;
    if (str === 0) return allowZero ? 0 : null;
    const absNum = Math.abs(str);
    const sign = str < 0 ? -1 : 1;
    if (defaultUnit === 'in') return sign * absNum;
    if (defaultUnit === 'ft') return sign * absNum * 12;
    return sign * (absNum <= 50 ? absNum * 12 : absNum);
  }

  let normalized = String(str)
    .trim()
    .toLowerCase()
    .replace(/[’‘′]/g, "'")
    .replace(/[”“″]/g, '"')
    .replace(/''/g, '"')
    .replace(/[¼½¾⅓⅔⅛⅜⅝⅞]/g, (ch) => UNICODE_FRACTIONS[ch] || ch)
    .trim();

  if (!normalized) return null;

  let isNegative = false;
  if (normalized.startsWith('-')) {
    if (!allowNegative) return null;
    isNegative = true;
    normalized = normalized.slice(1).trim();
  } else if (normalized.startsWith('+')) {
    normalized = normalized.slice(1).trim();
  }
  if (!normalized) return null;

  const applySign = (val) => {
    if (val === null || !Number.isFinite(val)) return null;
    if (val === 0) return allowZero ? 0 : null;
    return isNegative ? -val : val;
  };

  const metricMatch = normalized.match(METRIC_DISTANCE_RE);
  if (metricMatch) {
    const val = parseNumericToken(metricMatch[1]);
    if (isNaN(val)) return null;
    const unit = metricMatch[2];
    if (unit === 'mm' || unit.startsWith('millimet')) return applySign(val * 0.0393701);
    if (unit === 'cm' || unit.startsWith('centimet')) return applySign(val * 0.393701);
    return applySign(val * 39.3701);
  }

  const ftInMatch = normalized.match(FT_IN_DISTANCE_RE);
  if (ftInMatch) {
    const feet = parseNumericToken(ftInMatch[1]);
    const inches = ftInMatch[2] !== undefined ? parseNumericToken(ftInMatch[2]) : 0;
    if (isNaN(feet) || isNaN(inches)) return null;
    return applySign(feet * 12 + inches);
  }

  const inMatch = normalized.match(IN_ONLY_DISTANCE_RE);
  if (inMatch) {
    const inches = parseNumericToken(inMatch[1]);
    return isNaN(inches) ? null : applySign(inches);
  }

  const unitlessMatch = normalized.match(UNITLESS_DISTANCE_RE);
  if (unitlessMatch) {
    const num = parseNumericToken(unitlessMatch[1]);
    if (isNaN(num)) return null;
    if (num === 0) return allowZero ? 0 : null;
    if (defaultUnit === 'ft') return applySign(num * 12);
    if (defaultUnit === 'in') return applySign(num);
    if (normalized.includes('/')) return applySign(num);
    return applySign(num <= 50 ? num * 12 : num);
  }

  return null;
}

export function formatDistanceInInches(inches, options = {}) {
  const {
    zeroInchesSuffix = false,
    includeZeroInches = false,
    emptyOnInvalid = false,
  } = options && typeof options === 'object' ? options : {};
  if (
    inches === null ||
    inches === undefined ||
    typeof inches !== 'number' ||
    !Number.isFinite(inches)
  ) {
    return emptyOnInvalid ? '' : zeroInchesSuffix || includeZeroInches ? '0\' 0"' : '0"';
  }
  return formatFractionalInches(inches, {
    includeZeroInches: Boolean(zeroInchesSuffix || includeZeroInches),
  });
}

export function normalizeOpeningUnit(unit) {
  if (!unit || typeof unit !== 'string') return 'ft-in';
  const u = unit.trim().toLowerCase();
  if (u === 'in' || u === 'inch' || u === 'inches') return 'in';
  return 'ft-in';
}

export function formatOpeningOffset(inches, unit = 'ft-in') {
  const mode = normalizeOpeningUnit(unit);
  if (typeof inches !== 'number' || !Number.isFinite(inches)) {
    return mode === 'ft-in' ? '0\' 0"' : '0"';
  }
  const clean = Math.round(inches * 100) / 100;
  const sign = clean < 0 ? '-' : '';
  const abs = Math.abs(clean);
  if (mode === 'ft-in') {
    let ft = Math.floor((abs + 1e-6) / 12);
    let rem = Math.round((abs - ft * 12) * 100) / 100;
    if (rem >= 12) {
      ft += 1;
      rem = 0;
    }
    const remStr = Number.isInteger(rem) ? String(rem) : String(Number(rem.toFixed(2)));
    return `${sign}${ft}' ${remStr}"`;
  }
  const inStr = Number.isInteger(abs) ? String(abs) : String(Number(abs.toFixed(2)));
  return `${sign}${inStr}"`;
}

function parseFractionalOrDecimal(raw) {
  const s = raw.trim();
  if (!s) return 0;
  const mixed = s.match(/^(\d+)\s+(\d+)\s*\/\s*(\d+)$/);
  if (mixed) {
    const den = parseFloat(mixed[3]);
    if (den === 0) return null;
    return parseFloat(mixed[1]) + parseFloat(mixed[2]) / den;
  }
  const frac = s.match(/^(\d+)\s*\/\s*(\d+)$/);
  if (frac) {
    const den = parseFloat(frac[2]);
    if (den === 0) return null;
    return parseFloat(frac[1]) / den;
  }
  const dec = s.match(/^(\d+(?:\.\d+)?|\.\d+)$/);
  if (dec) {
    return parseFloat(dec[1]);
  }
  return null;
}

export function parseOpeningOffset(input, unit = 'in') {
  if (typeof input === 'number') {
    return Number.isFinite(input) ? input : null;
  }
  if (input === null || input === undefined) return null;
  let str = String(input).trim().toLowerCase();
  if (!str) return null;

  let sign = 1;
  if (str.startsWith('-')) {
    sign = -1;
    str = str.slice(1).trim();
  } else if (str.startsWith('+')) {
    str = str.slice(1).trim();
  }
  if (!str) return null;

  if (/'|ft|feet/.test(str)) {
    const ftMatch = str.match(/^(\d+(?:\.\d+)?|\.\d+)\s*(?:'|feet|ft)\s*(?:-\s*)?(.*)$/);
    if (!ftMatch) return null;
    const feet = parseFloat(ftMatch[1]);
    const rest = ftMatch[2].trim();
    if (!rest) return sign * (feet * 12);
    const strippedIn = rest.replace(/\s*(?:"|inches|inch|in)\s*$/, '').trim();
    const inches = parseFractionalOrDecimal(strippedIn);
    if (inches === null) return null;
    return sign * (feet * 12 + inches);
  }

  if (/"|in|inch|inches/.test(str)) {
    const strippedIn = str.replace(/\s*(?:"|inches|inch|in)\s*$/, '').trim();
    const inches = parseFractionalOrDecimal(strippedIn);
    if (inches === null) return null;
    return sign * inches;
  }

  const plainVal = parseFractionalOrDecimal(str);
  if (plainVal === null) return null;
  const rawUnit = typeof unit === 'string' ? unit.trim().toLowerCase() : 'in';
  if (rawUnit === 'ft' || rawUnit === 'feet') {
    return sign * (plainVal * 12);
  }
  return sign * plainVal;
}

export function parseElevationInInches(str) {
  if (str === null || str === undefined) return null;
  str = String(str).trim().toLowerCase();
  if (!str) return null;
  if (str === '0' || str === '0"' || str === "0'") return 0;
  const isNegative = str.startsWith('-');
  if (isNegative) str = str.slice(1).trim();
  const val = parseDistanceInInches(str);
  if (val === null) {
    const num = parseFloat(str);
    if (!isNaN(num)) return isNegative ? -num : num;
    return null;
  }
  return isNegative ? -val : val;
}

export class History {
  constructor(state, label = 'Initial State') {
    this.stack = [
      {
        state: cloneWithSharing(state),
        label: label || 'Initial State',
        timestamp: Date.now(),
      },
    ];
    this.i = 0;
  }
  push(state, label = 'Action', timestamp = Date.now()) {
    this.stack = this.stack.slice(0, this.i + 1);
    const prev = this.stack[this.i]?.state;
    this.stack.push({
      state: cloneWithSharing(state, prev),
      label: label || 'Action',
      timestamp: timestamp || Date.now(),
    });
    this.i++;
    if (this.stack.length > 100) {
      this.stack.shift();
      this.i--;
    }
  }
  canUndo() {
    return this.i > 0;
  }
  canRedo() {
    return this.i < this.stack.length - 1;
  }
  undo() {
    return this.canUndo() ? clone(this.stack[--this.i].state) : null;
  }
  redo() {
    return this.canRedo() ? clone(this.stack[++this.i].state) : null;
  }
  peekUndoLabel() {
    return this.canUndo() ? this.stack[this.i].label : null;
  }
  peekRedoLabel() {
    return this.canRedo() ? this.stack[this.i + 1].label : null;
  }
  jumpTo(index) {
    if (typeof index !== 'number' || index < 0 || index >= this.stack.length) {
      return null;
    }
    this.i = index;
    return clone(this.stack[this.i].state);
  }
  getTimeline() {
    return this.stack.map((entry, idx) => ({
      index: idx,
      label: entry.label,
      timestamp: entry.timestamp,
      active: idx === this.i,
    }));
  }
}

export const ModelHistory = History;

export function getBounds(state, id) {
  const hit = findOwner(state, id);
  if (!hit) return null;
  const { room, kind, obj } = hit;
  if (kind === 'room') {
    return {
      id,
      kind,
      room,
      obj,
      x: obj.x,
      y: obj.y,
      w: obj.w,
      h: obj.h,
      cx: obj.x + obj.w / 2,
      cy: obj.y + obj.h / 2,
    };
  }
  if (kind === 'item') {
    const def = ITEM_BY_ID[obj.type] || {};
    if (def.mount === 'floor') {
      const fp = footprint(obj, def);
      return {
        id,
        kind,
        room,
        obj,
        def,
        x: fp.x,
        y: fp.y,
        w: fp.w,
        h: fp.h,
        cx: obj.x !== undefined ? obj.x : fp.x + fp.w / 2,
        cy: obj.y !== undefined ? obj.y : fp.y + fp.h / 2,
      };
    }
    if (def.mount === 'ceiling') {
      const w = def.w || 12;
      const h = def.w || 12;
      return {
        id,
        kind,
        room,
        obj,
        def,
        x: obj.x - w / 2,
        y: obj.y - h / 2,
        w,
        h,
        cx: obj.x,
        cy: obj.y,
      };
    }
    if (def.mount === 'wall') {
      const p = wallPoint(room, obj.wall, obj.offset, 0);
      return {
        id,
        kind,
        room,
        obj,
        def,
        x: p.x - 4,
        y: p.y - 4,
        w: 8,
        h: 8,
        cx: p.x,
        cy: p.y,
      };
    }
  }
  if (kind === 'opening') {
    const p1 = wallPoint(room, obj.wall, obj.offset, 0);
    const p2 = wallPoint(room, obj.wall, obj.offset + obj.width, 0);
    const minX = Math.min(p1.x, p2.x);
    const maxX = Math.max(p1.x, p2.x);
    const minY = Math.min(p1.y, p2.y);
    const maxY = Math.max(p1.y, p2.y);
    const w = Math.max(4, maxX - minX);
    const h = Math.max(4, maxY - minY);
    return {
      id,
      kind,
      room,
      obj,
      x: minX,
      y: minY,
      w,
      h,
      cx: (p1.x + p2.x) / 2,
      cy: (p1.y + p2.y) / 2,
    };
  }
  return null;
}

function roundCoord(value) {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 1e10) / 1e10;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function setItemPosition(state, hit, targetCenterX, targetCenterY) {
  const { room, kind, obj } = hit;
  if (kind === 'room') {
    const newX = roundCoord(targetCenterX - obj.w / 2);
    const newY = roundCoord(targetCenterY - obj.h / 2);
    moveRoom(obj, newX, newY, state);
    return;
  }
  if (kind === 'item') {
    const def = ITEM_BY_ID[obj.type] || {};
    if (def.mount === 'floor' || def.mount === 'ceiling') {
      obj.x = roundCoord(targetCenterX);
      obj.y = roundCoord(targetCenterY);
      const targetRoom = roomAtOnLevel(state, { x: obj.x, y: obj.y }, room.level || 0);
      if (targetRoom && targetRoom.id !== room.id) {
        room.items = room.items.filter((i) => i.id !== obj.id);
        targetRoom.items.push(obj);
      }
    } else if (def.mount === 'wall') {
      const len = wallLength(room, obj.wall);
      if (obj.wall === 'N' || obj.wall === 'S') {
        const localX = targetCenterX - room.x;
        obj.offset = roundCoord(Math.max(8, Math.min(len - 8, localX)));
      } else {
        const localY = targetCenterY - room.y;
        obj.offset = roundCoord(Math.max(8, Math.min(len - 8, localY)));
      }
    }
  }
  if (kind === 'opening') {
    if (obj.wall === 'N' || obj.wall === 'S') {
      const localX = targetCenterX - room.x - obj.width / 2;
      obj.offset = roundCoord(clampOpeningOffset(room, obj.wall, localX, obj.width));
    } else {
      const localY = targetCenterY - room.y - obj.width / 2;
      obj.offset = roundCoord(clampOpeningOffset(room, obj.wall, localY, obj.width));
    }
  }
}

export function alignItems(state, ids, alignment) {
  const idArray = Array.from(ids || []);
  const boundsList = idArray.map((id) => getBounds(state, id)).filter((b) => b !== null);

  if (boundsList.length < 2) return false;

  const minX = Math.min(...boundsList.map((b) => b.x));
  const maxX = Math.max(...boundsList.map((b) => b.x + b.w));
  const centerX = (minX + maxX) / 2;
  const minY = Math.min(...boundsList.map((b) => b.y));
  const maxY = Math.max(...boundsList.map((b) => b.y + b.h));
  const centerY = (minY + maxY) / 2;

  for (const b of boundsList) {
    const hit = findOwner(state, b.id);
    if (!hit) continue;

    let targetCX = b.cx;
    let targetCY = b.cy;

    switch (alignment) {
      case 'left':
        targetCX = minX + b.w / 2;
        break;
      case 'center':
        targetCX = centerX;
        break;
      case 'right':
        targetCX = maxX - b.w / 2;
        break;
      case 'top':
        targetCY = minY + b.h / 2;
        break;
      case 'middle':
        targetCY = centerY;
        break;
      case 'bottom':
        targetCY = maxY - b.h / 2;
        break;
      default:
        break;
    }

    setItemPosition(state, hit, targetCX, targetCY);
  }

  return true;
}

export function distributeItems(state, ids, direction, spacing = null, spacingType = 'center') {
  if (spacing !== null && typeof spacing === 'object') {
    const opts = spacing;
    spacingType = opts.spacingType ?? opts.type ?? opts.mode ?? 'center';
    spacing = opts.spacing ?? opts.distance ?? null;
  }

  let resolvedSpacing = null;
  if (typeof spacing === 'number') {
    resolvedSpacing = Number.isFinite(spacing) && spacing > 0 ? spacing : null;
  } else if (typeof spacing === 'string') {
    const parsed = parseDistanceInInches(spacing);
    resolvedSpacing =
      typeof parsed === 'number' && Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }

  const idArray = Array.from(ids || []);
  const boundsList = idArray.map((id) => getBounds(state, id)).filter((b) => b !== null);

  const minCount = resolvedSpacing !== null ? 2 : 3;
  if (boundsList.length < minCount) return false;

  const isGap = spacingType === 'gap' || spacingType === 'edge' || spacingType === 'edge-to-edge';

  if (direction === 'horizontal') {
    if (resolvedSpacing !== null) {
      boundsList.sort((a, b) => (isGap ? a.x - b.x || a.w - b.w : a.cx - b.cx));
      const first = boundsList[0];
      let prevRight = first.x + first.w;
      for (let i = 1; i < boundsList.length; i++) {
        const b = boundsList[i];
        const hit = findOwner(state, b.id);
        const targetCX = isGap
          ? prevRight + resolvedSpacing + b.w / 2
          : first.cx + i * resolvedSpacing;
        if (hit) {
          setItemPosition(state, hit, targetCX, b.cy);
        }
        prevRight = isGap ? prevRight + resolvedSpacing + b.w : targetCX + b.w / 2;
      }
    } else {
      boundsList.sort((a, b) => a.x - b.x || a.w - b.w);
      const first = boundsList[0];
      const last = boundsList[boundsList.length - 1];
      const outerSpan = last.x + last.w - first.x;
      const totalWidth = boundsList.reduce((sum, b) => sum + b.w, 0);
      const gap = (outerSpan - totalWidth) / (boundsList.length - 1);

      let currentX = first.x + first.w + gap;
      for (let i = 1; i < boundsList.length - 1; i++) {
        const b = boundsList[i];
        const hit = findOwner(state, b.id);
        if (hit) {
          setItemPosition(state, hit, currentX + b.w / 2, b.cy);
        }
        currentX += b.w + gap;
      }
    }
  } else if (direction === 'vertical') {
    if (resolvedSpacing !== null) {
      boundsList.sort((a, b) => (isGap ? a.y - b.y || a.h - b.h : a.cy - b.cy));
      const first = boundsList[0];
      let prevBottom = first.y + first.h;
      for (let i = 1; i < boundsList.length; i++) {
        const b = boundsList[i];
        const hit = findOwner(state, b.id);
        const targetCY = isGap
          ? prevBottom + resolvedSpacing + b.h / 2
          : first.cy + i * resolvedSpacing;
        if (hit) {
          setItemPosition(state, hit, b.cx, targetCY);
        }
        prevBottom = isGap ? prevBottom + resolvedSpacing + b.h : targetCY + b.h / 2;
      }
    } else {
      boundsList.sort((a, b) => a.y - b.y || a.h - b.h);
      const first = boundsList[0];
      const last = boundsList[boundsList.length - 1];
      const outerSpan = last.y + last.h - first.y;
      const totalHeight = boundsList.reduce((sum, b) => sum + b.h, 0);
      const gap = (outerSpan - totalHeight) / (boundsList.length - 1);

      let currentY = first.y + first.h + gap;
      for (let i = 1; i < boundsList.length - 1; i++) {
        const b = boundsList[i];
        const hit = findOwner(state, b.id);
        if (hit) {
          setItemPosition(state, hit, b.cx, currentY + b.h / 2);
        }
        currentY += b.h + gap;
      }
    }
  } else {
    return false;
  }

  return true;
}

export function removeSet(state, ids) {
  const idArray = Array.from(ids || []);
  let removedCount = 0;
  for (const id of idArray) {
    if (removeById(state, id)) {
      removedCount++;
    }
  }
  return removedCount > 0;
}

export { WT, GRID, EPS, wallPoint, wallSeg };
