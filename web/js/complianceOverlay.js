// Spatial compliance adapter converting document state & rule reports into an overlay scene graph.
import {
  WALLS,
  wallSeg,
  wallPoint,
  interior,
  interiorPolygonData,
  polygonContainsZone,
  getRoomPoints,
  footprint,
  fixtureZone,
  rectsOverlap,
  floorAreaSqFt,
  getRoomClearSpan,
} from './geometry.js';
import { ROOM_TYPES, ITEM_BY_ID, OPENING_BY_ID, openingMetrics } from './catalog.js';
import { openingInfo } from './codes.js';
import { getToken, subscribe, clearTokenCache } from './kthemeTokens.js';
import { formatFractionalInches } from './dimensionFormatter.js';

const fmt = (inches) => formatFractionalInches(inches, { includeZeroInches: true });

const SPATIAL_GRID_CELL_SIZE = 64;

export function getSpatialCellKey(col, row) {
  return ((col + 0x8000) << 16) | ((row + 0x8000) & 0xffff);
}

function fnv1aHash(str) {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function computeStateHash(state) {
  if (!state) return '';
  if (state._hash) return String(state._hash);
  if (state.hash) return String(state.hash);

  let str = `${state.version || 0}:${state.levels || 1}:${state.rooms?.length || 0};`;
  for (const r of state.rooms || []) {
    const ptsKey = Array.isArray(r.points) ? r.points.map((p) => `${p.x},${p.y}`).join('|') : '';
    str += `${r.id}:${r.type}:${r.level || 0}:${r.x}:${r.y}:${r.w}:${r.h}:${ptsKey}:${r.ceiling}:${r.floor}:${r.cladding};`;
    if (r.items) {
      for (const i of r.items) {
        str += `${i.id}:${i.type}:${i.x}:${i.y}:${i.rot}:${i.wall}:${i.offset};`;
      }
    }
    if (r.openings) {
      for (const o of r.openings) {
        str += `${o.id}:${o.type}:${o.wall}:${o.offset}:${o.width}:${o.swing};`;
      }
    }
  }
  return fnv1aHash(str);
}

class SpatialOverlayNode {
  constructor(id, type, bounds, data = {}) {
    this.id = id;
    this.type = type; // 'violation' | 'fixtureClearance' | 'egressReach' | 'constraintHandle' | 'dimensionLabel' | 'activeDragRejection'
    this.bounds = bounds; // { x, y, w, h } or { x, y }
    this.data = data;
    this.visible = data.visible !== false;
  }
}

export class ComplianceOverlayScene {
  constructor(options = {}) {
    this.nodes = [];
    this.nodesById = new Map();
    this.roomIndex = new Map();
    this.itemIndex = new Map();
    this.openingIndex = new Map();
    this.spatialGrid = new Map();
    this._seenItemIds = new Set();
    this.lastState = null;
    this.lastStateNextId = null;
    this.lastRooms = null;
    this.lastExplicitStateHash = null;
    this.lastStateHash = null;
    this.lastReport = null;
    this.lastOptions = null;
    this.options = options;
    this._themeRafId = null;
    this._unsubscribeTheme = subscribe(() => this._handleThemeChange());
  }

  /**
   * Handles Ktheme token / theme mutations by refreshing node token colors
   * and scheduling a safe animation-frame re-query and canvas redraw.
   */
  _handleThemeChange() {
    if (this.lastState) {
      this.update(this.lastState, this.lastReport, this.lastOptions || {});
    }

    const raf =
      typeof globalThis.requestAnimationFrame === 'function'
        ? globalThis.requestAnimationFrame.bind(globalThis)
        : null;

    const runDeferredRefresh = () => {
      this._themeRafId = null;
      const targetCanvas = this.options?.canvas || this.lastOptions?.canvas || null;
      if (
        targetCanvas &&
        typeof targetCanvas.isConnected === 'boolean' &&
        !targetCanvas.isConnected
      ) {
        return;
      }
      clearTokenCache();
      if (this.lastState) {
        this.update(this.lastState, this.lastReport, this.lastOptions || {});
      }
      const onRedraw = this.options?.onRedraw || this.options?.redraw;
      if (typeof onRedraw === 'function') {
        onRedraw();
      }
    };

    if (raf) {
      if (this._themeRafId !== null && typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(this._themeRafId);
      }
      this._themeRafId = raf(runDeferredRefresh);
    } else {
      const targetCanvas = this.options?.canvas || this.lastOptions?.canvas || null;
      if (
        targetCanvas &&
        typeof targetCanvas.isConnected === 'boolean' &&
        !targetCanvas.isConnected
      ) {
        return;
      }
      const onRedraw = this.options?.onRedraw || this.options?.redraw;
      if (typeof onRedraw === 'function') {
        onRedraw();
      }
    }
  }

  /**
   * Rebuilds index Maps (roomIndex, itemIndex, openingIndex) and 2D spatialGrid.
   */
  rebuildIndexes(state) {
    this.roomIndex.clear();
    this.itemIndex.clear();
    this.openingIndex.clear();
    this.spatialGrid.clear();

    if (!state || !Array.isArray(state.rooms)) return;

    for (const room of state.rooms) {
      const polyData = interiorPolygonData(room);
      const roomInterior = interior(room);
      const roomEntry = {
        room,
        polyData,
        interior: roomInterior,
        isSleeping: !!ROOM_TYPES[room.type]?.sleeping,
        isHabitable: !!ROOM_TYPES[room.type]?.habitable && room.type !== 'kitchen',
        minDim: getRoomClearSpan(room),
        areaSqFt: floorAreaSqFt(room),
      };
      this.roomIndex.set(room.id, roomEntry);

      if (Array.isArray(room.items)) {
        for (const item of room.items) {
          const def = ITEM_BY_ID[item.type];
          let fp = null;
          if (def && def.mount === 'floor') {
            fp = footprint(item, def);
          }
          const itemEntry = {
            item,
            room,
            def,
            footprint: fp,
          };
          this.itemIndex.set(item.id, itemEntry);

          if (def && def.mount === 'floor' && !def.flat && fp) {
            const minCol = Math.floor(fp.x / SPATIAL_GRID_CELL_SIZE);
            const maxCol = Math.floor((fp.x + fp.w) / SPATIAL_GRID_CELL_SIZE);
            const minRow = Math.floor(fp.y / SPATIAL_GRID_CELL_SIZE);
            const maxRow = Math.floor((fp.y + fp.h) / SPATIAL_GRID_CELL_SIZE);

            for (let col = minCol; col <= maxCol; col++) {
              for (let row = minRow; row <= maxRow; row++) {
                const cellKey = getSpatialCellKey(col, row);
                let bin = this.spatialGrid.get(cellKey);
                if (!bin) {
                  bin = [];
                  this.spatialGrid.set(cellKey, bin);
                }
                bin.push(itemEntry);
              }
            }
          }
        }
      }

      if (Array.isArray(room.openings)) {
        for (const opening of room.openings) {
          const def = OPENING_BY_ID[opening.type];
          const info = openingInfo(state, room, opening);
          const p0 = wallPoint(room, opening.wall, opening.offset, 0);
          const p1 = wallPoint(room, opening.wall, opening.offset + opening.width, 0);
          const midX = (p0.x + p1.x) / 2;
          const midY = (p0.y + p1.y) / 2;
          const metrics = def ? openingMetrics(def) : null;

          const openingEntry = {
            opening,
            room,
            def,
            info,
            p0,
            p1,
            midX,
            midY,
            metrics,
          };
          this.openingIndex.set(opening.id, openingEntry);
        }
      }
    }
  }

  /**
   * Queries spatial grid for candidate floor items in grid bins overlapping `zone`.
   */
  querySpatialGrid(zone, roomId) {
    const minCol = Math.floor(zone.x / SPATIAL_GRID_CELL_SIZE);
    const maxCol = Math.floor((zone.x + zone.w) / SPATIAL_GRID_CELL_SIZE);
    const minRow = Math.floor(zone.y / SPATIAL_GRID_CELL_SIZE);
    const maxRow = Math.floor((zone.y + zone.h) / SPATIAL_GRID_CELL_SIZE);

    const seenItemIds = this._seenItemIds;
    seenItemIds.clear();
    const candidates = [];

    for (let col = minCol; col <= maxCol; col++) {
      for (let row = minRow; row <= maxRow; row++) {
        const bin = this.spatialGrid.get(getSpatialCellKey(col, row));
        if (bin) {
          for (const itemEntry of bin) {
            if (itemEntry.room.id === roomId && !seenItemIds.has(itemEntry.item.id)) {
              seenItemIds.add(itemEntry.item.id);
              candidates.push(itemEntry);
            }
          }
        }
      }
    }

    seenItemIds.clear();
    return candidates;
  }

  /**
   * Updates the overlay scene graph from current state, report, and UI state options.
   * Pure adapter: does NOT modify state or doc.
   */
  update(state, report, options = {}) {
    if (!state) return this;
    const curLevel = options.curLevel ?? 0;
    const selection = options.selection || null;
    const drag = options.drag || null;
    const view = options.view || { scale: 1, ox: 0, oy: 0 };
    const scale = Math.max(0.01, view.scale || 1);

    const explicitStateHash = state._hash ?? state.hash ?? null;
    const canReuseStateHash =
      state === this.lastState &&
      this.lastStateHash !== null &&
      state.nextId === this.lastStateNextId &&
      state.rooms === this.lastRooms &&
      explicitStateHash === this.lastExplicitStateHash;
    const stateHash =
      options.stateHash ?? (canReuseStateHash ? this.lastStateHash : computeStateHash(state));
    if (state !== this.lastState || stateHash !== this.lastStateHash) {
      this.rebuildIndexes(state);
      this.lastState = state;
      this.lastStateHash = stateHash;
    }
    this.lastStateNextId = state.nextId;
    this.lastRooms = state.rooms;
    this.lastExplicitStateHash = explicitStateHash;
    this.lastReport = report;
    this.lastOptions = options;

    // Filter rooms for current level
    const levelRooms = (state.rooms || []).filter((r) => (r.level || 0) === curLevel);

    const nextNodes = [];
    const fixBadgeCounts = new Map();

    // 1. Compile violation nodes
    if (report && report.violations) {
      for (const v of report.violations) {
        let bounds = null;
        let targetId = v.itemId || v.openingId || v.roomId;
        if (v.itemId) {
          const itemEntry = this.itemIndex.get(v.itemId);
          if (itemEntry && (itemEntry.room.level || 0) === curLevel) {
            const it = itemEntry.item;
            const def = itemEntry.def;
            if (def) {
              if (def.mount === 'floor') {
                bounds = itemEntry.footprint || footprint(it, def);
              } else {
                bounds = { x: it.x - 12, y: it.y - 12, w: 24, h: 24 };
              }
            }
          }
        } else if (v.openingId) {
          const openingEntry = this.openingIndex.get(v.openingId);
          if (openingEntry && (openingEntry.room.level || 0) === curLevel) {
            const o = openingEntry.opening;
            const p = openingEntry.p0;
            bounds = { x: p.x - 12, y: p.y - 12, w: o.width + 24, h: 24 };
          }
        } else if (v.roomId) {
          const roomEntry = this.roomIndex.get(v.roomId);
          if (roomEntry && (roomEntry.room.level || 0) === curLevel) {
            const room = roomEntry.room;
            bounds = { x: room.x, y: room.y, w: room.w, h: room.h };
          }
        }

        if (bounds) {
          const isFixable = !!v.fixable;
          let fixButtonBounds = null;
          if (isFixable) {
            // Project screen-space hit button dimensions (36px x 16px) to world coordinates
            const btnW = 36 / scale;
            const btnH = 16 / scale;
            const pad = 4 / scale;
            const spacing = 4 / scale;
            const minMargin = 8 / scale;

            const key = `${Math.round(bounds.x)},${Math.round(bounds.y)},${Math.round(bounds.w)},${Math.round(bounds.h)}`;
            const idx = fixBadgeCounts.get(key) || 0;
            fixBadgeCounts.set(key, idx + 1);

            const fx =
              bounds.w >= btnW + minMargin
                ? bounds.x + bounds.w - btnW - pad
                : bounds.x + (bounds.w - btnW) / 2;
            const fy =
              bounds.w >= btnW + minMargin
                ? bounds.y + pad + idx * (btnH + spacing)
                : bounds.y - btnH - 2 / scale - idx * (btnH + spacing);
            fixButtonBounds = { x: fx, y: fy, w: btnW, h: btnH };
          }
          nextNodes.push(
            new SpatialOverlayNode(`node:violation:${v.id}`, 'violation', bounds, {
              violation: v,
              severity: v.severity,
              message: v.msg,
              ref: v.ref,
              targetId,
              fixable: isFixable,
              fixButtonBounds,
            })
          );
        }
      }
    }

    // 2. Compile fixture clearance zone nodes
    for (const room of levelRooms) {
      const roomEntry = this.roomIndex.get(room.id);
      const polyData = roomEntry ? roomEntry.polyData : interiorPolygonData(room);
      const innerPoly = polyData.points;

      for (const it of room.items) {
        const itemEntry = this.itemIndex.get(it.id);
        const def = itemEntry?.def || ITEM_BY_ID[it.type];
        if (!def) continue;

        if (
          def.clearance ||
          ['toilet', 'sink', 'tub', 'shower'].includes(def.shape) ||
          def.fixture
        ) {
          const zone = fixtureZone(it, def, 15, 21);
          const insideRoom = polygonContainsZone(innerPoly, zone);

          const candidates = this.querySpatialGrid(zone, room.id);
          let overlapsOther = false;
          for (const candidate of candidates) {
            if (candidate.item.id === it.id) continue;
            const od = candidate.def;
            if (od && od.mount === 'floor' && !od.flat) {
              const candidateFp = candidate.footprint || footprint(candidate.item, od);
              if (rectsOverlap(zone, candidateFp)) {
                overlapsOther = true;
                break;
              }
            }
          }

          const isColliding = !insideRoom || overlapsOther;

          nextNodes.push(
            new SpatialOverlayNode(`node:clearance:${it.id}`, 'fixtureClearance', zone, {
              itemId: it.id,
              roomId: room.id,
              itemName: def.name,
              isColliding,
              fillColor: isColliding
                ? getToken('--ktheme-critical-muted')
                : getToken('--ktheme-accent-muted'),
              borderColor: isColliding
                ? getToken('--ktheme-critical')
                : getToken('--ktheme-accent'),
              label: `${def.name} Clearance`,
            })
          );
        }
      }
    }

    // 3. Compile egress reach nodes for sleeping room windows & exterior openings
    for (const room of levelRooms) {
      const roomEntry = this.roomIndex.get(room.id);
      const isSleeping = roomEntry ? roomEntry.isSleeping : !!ROOM_TYPES[room.type]?.sleeping;

      for (const o of room.openings) {
        const openingEntry = this.openingIndex.get(o.id);
        if (!openingEntry) continue;

        const def = openingEntry.def;
        if (!def) continue;

        const info = openingEntry.info;
        const isExterior = info.kind === 'exterior';

        if (def.kind === 'window' && (isSleeping || isExterior)) {
          const m = openingEntry.metrics;
          const midX = openingEntry.midX;
          const midY = openingEntry.midY;

          const satisfiesWidth = m.clearW >= 20;
          const satisfiesHeight = m.clearH >= 24;
          const satisfiesArea = m.clearW * m.clearH >= 5.7 * 144;
          const satisfiesSill = def.sill <= 44;

          const isEgressCompliant =
            isExterior && satisfiesWidth && satisfiesHeight && satisfiesArea && satisfiesSill;
          const areaSqFt = ((m.clearW * m.clearH) / 144).toFixed(1);

          let badgeText = isEgressCompliant ? `Egress OK (${areaSqFt} sf)` : `Egress non-compliant`;
          if (!isExterior) badgeText = 'Interior window';
          else if (!satisfiesSill) badgeText = `Sill ${def.sill}" > 44"`;
          else if (!satisfiesArea) badgeText = `Opening ${areaSqFt} sf < 5.7 sf`;

          nextNodes.push(
            new SpatialOverlayNode(
              `node:egress:${o.id}`,
              'egressReach',
              {
                x: midX - 30,
                y: midY - 12,
                w: 60,
                h: 24,
                anchorX: midX,
                anchorY: midY,
              },
              {
                openingId: o.id,
                roomId: room.id,
                isSleeping,
                isExterior,
                isEgressCompliant,
                badgeText,
                clearW: m.clearW,
                clearH: m.clearH,
                sill: def.sill,
                wall: o.wall,
              }
            )
          );
        }
      }
    }

    // 4. Compile constraint handle nodes & live dimension nodes
    const activeRoomId =
      selection && levelRooms.some((r) => r.id === selection)
        ? selection
        : drag && drag.id && levelRooms.some((r) => r.id === drag.id)
          ? drag.id
          : null;

    const activeRooms = activeRoomId ? levelRooms.filter((r) => r.id === activeRoomId) : levelRooms;

    for (const room of activeRooms) {
      const roomEntry = this.roomIndex.get(room.id);
      const isSelected = room.id === selection || (drag && drag.id === room.id);
      const minDim = roomEntry ? roomEntry.minDim : Math.min(room.w, room.h);
      const areaSqFt = roomEntry ? roomEntry.areaSqFt : floorAreaSqFt(room);
      const isHabitable = roomEntry
        ? roomEntry.isHabitable
        : !!ROOM_TYPES[room.type]?.habitable && room.type !== 'kitchen';

      let isValid = true;
      const dimViolations = [];
      if (minDim < 36) {
        isValid = false;
        dimViolations.push('Width/depth < 36"');
      }
      if (isHabitable && areaSqFt < 70) {
        isValid = false;
        dimViolations.push('Area < 70 sq ft');
      }
      if (isHabitable && minDim < 84) {
        isValid = false;
        dimViolations.push('Min dim < 7 ft');
      }

      const roomViolations = (report?.violations || []).filter(
        (v) =>
          v.roomId === room.id &&
          v.severity === 'error' &&
          (v.rule === 'room_overlap' ||
            v.rule === 'undersized' ||
            v.rule === 'room_bounds' ||
            v.rule === 'min_dim' ||
            v.blocking)
      );
      if (roomViolations.length > 0) {
        isValid = false;
        for (const rv of roomViolations) {
          if (!dimViolations.includes(rv.msg)) dimViolations.push(rv.msg);
        }
      }

      // N-vertex constraint handles
      const pts = getRoomPoints(room);
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        const handleId =
          pts.length === 4 ? (i === 0 ? 'nw' : i === 1 ? 'ne' : i === 2 ? 'se' : 'sw') : `v_${i}`;
        nextNodes.push(
          new SpatialOverlayNode(
            `node:handle:${room.id}:${handleId}`,
            'constraintHandle',
            {
              x: p.x,
              y: p.y,
              w: 8,
              h: 8,
            },
            {
              roomId: room.id,
              handleIndex: i,
              handleId,
              isSelected,
              isValid,
              color: isValid
                ? isSelected
                  ? getToken('--ktheme-accent')
                  : getToken('--ktheme-border')
                : getToken('--ktheme-critical'),
            }
          )
        );
      }

      // Per-wall dimension label nodes for selected/active rooms
      if (isSelected) {
        const wallCount = pts.length;
        for (let wIdx = 0; wIdx < wallCount; wIdx++) {
          const wallKey = wallCount === 4 ? WALLS[wIdx] : String(wIdx);
          const seg = wallSeg(room, wIdx);
          if (seg.len <= 0) continue;
          const p1 = { x: seg.ax, y: seg.ay };
          const p2 = { x: seg.ax + seg.dx * seg.len, y: seg.ay + seg.dy * seg.len };
          const midX = (p1.x + p2.x) / 2 - seg.nx * 10;
          const midY = (p1.y + p2.y) / 2 - seg.ny * 10;
          const wallDimText = fmt(seg.len);
          nextNodes.push(
            new SpatialOverlayNode(
              `node:wall-dim:${room.id}:${wallKey}`,
              'wallDimensionLabel',
              {
                x: midX - 24,
                y: midY - 10,
                w: 48,
                h: 20,
              },
              {
                roomId: room.id,
                wallKey,
                wallIndex: wIdx,
                lengthInches: seg.len,
                dimensionText: wallDimText,
                midX,
                midY,
                p1,
                p2,
                isValid: isValid && seg.len >= 36,
                isSelected,
              }
            )
          );
        }
      }

      // Live dimension label node centered at interior polygon centroid
      const { centroid } = roomEntry?.polyData || interiorPolygonData(room);
      const polyData = roomEntry ? roomEntry.polyData : interiorPolygonData(room);
      const centroid = polyData ? polyData.centroid : polygonCentroid(pts);
      const clearSpan = getRoomClearSpan(room);
      const minDimVal = clearSpan;
      const dimText =
        pts.length === 4 ? `${fmt(room.w)} × ${fmt(room.h)}` : `${fmt(clearSpan)} min clear`;
      nextNodes.push(
        new SpatialOverlayNode(
          `node:dimension:${room.id}`,
          'dimensionLabel',
          {
            x: centroid.x,
            y: centroid.y,
            w: 100,
            h: 20,
          },
          {
            roomId: room.id,
            dimensionText: dimText,
            clearSpan,
            areaSqFt,
            minWidth: minDimVal,
            minDim: minDimVal,
            isValid,
            isSelected,
            violations: dimViolations,
          }
        )
      );
    }

    // 5. Compile active drag rejection node & conflict indicators during active drag
    if (drag) {
      const preview = options.preview || null;
      const freshViolations = options.freshViolations || preview?.fresh || [];
      const dragBlocked = preview ? !preview.ok : false;

      let relevantViolations = [...freshViolations];
      if (report && report.violations) {
        for (const v of report.violations) {
          if (v.severity === 'error') {
            if (
              (drag.id &&
                (v.itemId === drag.id || v.openingId === drag.id || v.roomId === drag.id)) ||
              (drag.kind === 'room-new' && v.roomId)
            ) {
              if (!relevantViolations.some((rv) => (rv.id && rv.id === v.id) || rv.msg === v.msg)) {
                relevantViolations.push(v);
              }
            }
          }
        }
      }

      if (dragBlocked || relevantViolations.length > 0) {
        let rejectionBounds = null;
        let targetId = drag.id || null;

        if (drag.kind === 'item' && drag.id) {
          const itemEntry = this.itemIndex.get(drag.id);
          if (itemEntry) {
            rejectionBounds = itemEntry.footprint || footprint(itemEntry.item, itemEntry.def);
          }
        } else if (drag.kind === 'opening' && drag.id) {
          const openingEntry = this.openingIndex.get(drag.id);
          if (openingEntry) {
            const p = openingEntry.p0;
            rejectionBounds = {
              x: p.x - 12,
              y: p.y - 12,
              w: openingEntry.opening.width + 24,
              h: 24,
            };
          }
        } else if ((drag.kind === 'room' || drag.kind === 'resize') && drag.id) {
          const roomEntry = this.roomIndex.get(drag.id);
          if (roomEntry) {
            rejectionBounds = {
              x: roomEntry.room.x,
              y: roomEntry.room.y,
              w: roomEntry.room.w,
              h: roomEntry.room.h,
            };
          }
        } else if (drag.kind === 'room-new' && drag.rect) {
          rejectionBounds = { ...drag.rect };
        }

        if (rejectionBounds) {
          const mainMsg =
            relevantViolations.length > 0
              ? relevantViolations[0].msg || relevantViolations[0]
              : 'Placement Violation';
          nextNodes.push(
            new SpatialOverlayNode(
              `node:rejection:${drag.kind}:${drag.id || 'new'}`,
              'activeDragRejection',
              rejectionBounds,
              {
                dragKind: drag.kind,
                targetId,
                violations: relevantViolations,
                message: mainMsg,
                haloColor: getToken('--ktheme-critical'),
                fillColor: getToken('--ktheme-critical-muted'),
              }
            )
          );
        }
      }
    }

    // 5. Compile GIS site layer overlay nodes
    if (state.site && Array.isArray(state.site.layers)) {
      for (const layer of state.site.layers) {
        const nodeType = layer.type || 'gisLotLine';
        const bounds = layer.bounds || { minX: 0, minY: 0, maxX: 0, maxY: 0 };
        const nodeW = bounds.maxX - bounds.minX || 0;
        const nodeH = bounds.maxY - bounds.minY || 0;
        const rectBounds = { x: bounds.minX, y: bounds.minY, w: nodeW, h: nodeH };

        nextNodes.push(
          new SpatialOverlayNode(layer.id || `gis-${Math.random()}`, nodeType, rectBounds, {
            layer,
            points: layer.points || [],
            innerPoints: layer.innerPoints || [],
            name: layer.name,
          })
        );
      }
    }

    // Replace current nodes map and list cleanly
    this.nodes = nextNodes;
    this.nodesById.clear();
    for (const node of nextNodes) {
      this.nodesById.set(node.id, node);
    }

    return this;
  }

  /**
   * Returns array of current overlay nodes.
   */
  getNodes() {
    return this.nodes;
  }

  /**
   * Returns overlay nodes filtered by type.
   */
  getNodesByType(type) {
    return this.nodes.filter((n) => n.type === type);
  }

  /**
   * Returns a specific node by ID.
   */
  getNodeById(id) {
    return this.nodesById.get(id) || null;
  }

  /**
   * Hit test point against interactive nodes (handles, badges, clearance nodes).
   */
  hitTest(point, view = { scale: 1 }, isScreen = false) {
    if (!point) return null;
    const scale = view.scale || 1;
    const testPoint = isScreen
      ? { x: (point.x - (view.ox || 0)) / scale, y: (point.y - (view.oy || 0)) / scale }
      : point;
    const tol = 8 / scale;

    // Test constraint handles first
    for (const n of this.getNodesByType('constraintHandle')) {
      const dx = testPoint.x - n.bounds.x;
      const dy = testPoint.y - n.bounds.y;
      if (Math.hypot(dx, dy) <= tol + 4) return n;
    }

    // Test per-wall dimension badges (interactive inline HUD triggers)
    for (const n of this.getNodesByType('wallDimensionLabel')) {
      const b = n.bounds;
      if (
        testPoint.x >= b.x - tol * 0.5 &&
        testPoint.x <= b.x + b.w + tol * 0.5 &&
        testPoint.y >= b.y - tol * 0.5 &&
        testPoint.y <= b.y + b.h + tol * 0.5
      ) {
        return n;
      }
    }

    // Test room center dimension labels
    for (const n of this.getNodesByType('dimensionLabel')) {
      const b = n.bounds;
      const halfW = (b.w || 80) / 2;
      const halfH = (b.h || 20) / 2;
      if (
        testPoint.x >= b.x - halfW &&
        testPoint.x <= b.x + halfW &&
        testPoint.y >= b.y - halfH &&
        testPoint.y <= b.y + halfH
      ) {
        return n;
      }
    }

    // Test violation fix buttons (topmost first)
    const violationNodes = this.getNodesByType('violation');
    for (let i = violationNodes.length - 1; i >= 0; i--) {
      const n = violationNodes[i];
      const fb = n.data?.fixButtonBounds;
      if (
        fb &&
        testPoint.x >= fb.x &&
        testPoint.x <= fb.x + fb.w &&
        testPoint.y >= fb.y &&
        testPoint.y <= fb.y + fb.h
      ) {
        return n;
      }
    }

    // Test egress badges
    for (const n of this.getNodesByType('egressReach')) {
      const b = n.bounds;
      if (
        testPoint.x >= b.x &&
        testPoint.x <= b.x + b.w &&
        testPoint.y >= b.y &&
        testPoint.y <= b.y + b.h
      )
        return n;
    }

    // Test fixture clearance
    for (const n of this.getNodesByType('fixtureClearance')) {
      const b = n.bounds;
      if (
        testPoint.x >= b.x &&
        testPoint.x <= b.x + b.w &&
        testPoint.y >= b.y &&
        testPoint.y <= b.y + b.h
      )
        return n;
    }

    return null;
  }

  /**
   * Manually invalidate index cache.
   */
  invalidateCache() {
    this.lastState = null;
    this.lastStateNextId = null;
    this.lastRooms = null;
    this.lastExplicitStateHash = null;
    this.lastStateHash = null;
    this.roomIndex.clear();
    this.itemIndex.clear();
    this.openingIndex.clear();
    this.spatialGrid.clear();
    this._seenItemIds.clear();
  }

  /**
   * Clean up resources / cached nodes.
   */
  dispose() {
    if (this._themeRafId !== null && typeof globalThis.cancelAnimationFrame === 'function') {
      globalThis.cancelAnimationFrame(this._themeRafId);
      this._themeRafId = null;
    }
    if (this._unsubscribeTheme) {
      this._unsubscribeTheme();
      this._unsubscribeTheme = null;
    }
    this.lastReport = null;
    this.lastOptions = null;
    this.nodes = [];
    this.nodesById.clear();
    this.invalidateCache();
  }
}
