// 3D view: builds a three.js scene from the plan. Units are feet; plan x -> x, plan y -> z, up is +y.
import * as THREE from '#three';
import { OrbitControls } from '#three/addons/OrbitControls.js';
import { RoomEnvironment } from '#three/addons/RoomEnvironment.js';
import { HDRLoader } from '#three/addons/HDRLoader.js';
import {
  WT,
  wallSeg,
  wallLength,
  wallNeighbors,
  subtractInterval,
  interior,
  footprint,
  csgExteriorCladdingIntervals,
  subtractInterval,
  lv,
  getRoomPoints,
  getRoomWallKeys,
  getRoomBoundingBox,
  resolveWallIndex,
  getArcParameters,
  pointOnArc,
  tessellateArc,
  getWallBulge,
} from './geometry.js';
import { OPENING_BY_ID, ITEM_BY_ID, WALL_BY_ID, FLOOR_BY_ID } from './catalog.js';
import { wallOpenings, openingInfo } from './codes.js';
import { tileCanvasFor } from './patterns.js';
import {
  HD_MATERIALS,
  HDRI_ENVS,
  polyHavenTextureUrls,
  polyHavenHdriUrl,
  MaterialPreloader,
} from './resources.js';
import {
  getCladdingMaterial,
  getPresetRevision,
  resolveWindowStyle,
  resolveDoorStyle,
  resolveWallAssembly,
} from './presetRegistry.js';
import { buildWindow3DMesh } from './windowBuilder.js';
import { buildDoor3DMesh } from './doorBuilder.js';
import { getTextureUrl } from './textureStore.js';
import { getWallFinish, getWallUV, getWallAssemblyOverrides, moveRoom } from './model.js';
import { normalizeElevationUnit } from './elevationEngine.js';
import { getToken, subscribe } from './kthemeTokens.js';
import { rateLimitedFetch } from './rateLimiter.js';
import {
  TransformGizmo,
  getConstraintHandles,
  resizeRoomWithConstraints,
  stepResize,
  fmtDimensionText,
  fmtLenInches,
  createGridSettings,
  parseCoordinateInput,
  normalizeRotationDegrees,
} from '../../designer3d/tools/index.mjs';

const S = 1 / 12;
const SLAB = 10; // floor structure thickness, inches

export function announce3DStateChange(message) {
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
  const liveEl = document.getElementById('view3d-a11y-live');
  if (liveEl) {
    liveEl.textContent = message;
  }
}

const escHtml = (s) =>
  String(s ?? '').replace(
    /[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]
  );

let cachedA11yDoc = null;
let cachedA11yGetById = null;
let cachedA11yContainer = null;
let lastA11ySummaryHtml = null;
let lastA11ySummaryText = null;

function isA11yElementAttached(el, doc) {
  if (!el || !doc || doc !== cachedA11yDoc || doc.getElementById !== cachedA11yGetById) {
    return false;
  }
  if (el.ownerDocument && el.ownerDocument !== doc) return false;
  if (typeof el.isConnected === 'boolean') return el.isConnected;
  if (typeof doc.contains === 'function') return doc.contains(el);
  if (el.parentNode !== undefined) return el.parentNode !== null;
  if (el.parentElement !== undefined) return el.parentElement !== null;
  return false;
}

export function updateView3dA11yTree(state, curLevel = 0, cameraMode = 'orbit') {
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;

  if (!isA11yElementAttached(cachedA11yContainer, document)) {
    cachedA11yDoc = document;
    cachedA11yGetById = document.getElementById;
    const nextContainer = document.getElementById('view3d-fallback-summary');
    if (nextContainer !== cachedA11yContainer) {
      cachedA11yContainer = nextContainer;
      lastA11ySummaryHtml = null;
      lastA11ySummaryText = null;
    }
  }
  if (!cachedA11yContainer) return;

  const level = typeof curLevel === 'number' && !Number.isNaN(curLevel) ? curLevel : 0;
  const modeLabel =
    cameraMode === 'walkthrough' || cameraMode === 'walk'
      ? 'First-Person Walkthrough'
      : 'Orbit View';
  const roomsOnLevel = (state && Array.isArray(state.rooms) ? state.rooms : []).filter(
    (r) => r && (r.level || 0) === level
  );

  const summaryText = `3D Viewport in ${modeLabel} mode. Rendering Level ${level + 1} with ${roomsOnLevel.length} room(s) and standard scene lighting.`;

  if (!('innerHTML' in cachedA11yContainer)) {
    if (summaryText === lastA11ySummaryText) return;
    cachedA11yContainer.textContent = summaryText;
    lastA11ySummaryText = summaryText;
    return;
  }

  let html = `<p>${summaryText}</p>`;

  if (roomsOnLevel.length === 0) {
    html += `<p>Level ${level + 1} is empty. Switch to 2D plan view to add rooms or furniture.</p>`;
  } else {
    html += '<ul>';
    for (const r of roomsOnLevel) {
      let wIn = typeof r.w === 'number' ? r.w : 0;
      let hIn = typeof r.h === 'number' ? r.h : 0;
      if ((wIn <= 0 || hIn <= 0) && Array.isArray(r.points) && r.points.length >= 3) {
        const bbox = getRoomBoundingBox(getRoomPoints(r));
        wIn = bbox.w;
        hIn = bbox.h;
      }
      const wFeet = Math.round((wIn / 12) * 10) / 10;
      const hFeet = Math.round((hIn / 12) * 10) / 10;
      const ceilIn = typeof r.ceiling === 'number' ? r.ceiling : 96;
      const ceilFeet = Math.round((ceilIn / 12) * 10) / 10;
      const dimsText =
        wIn > 0 && hIn > 0
          ? `${wFeet} ft by ${hFeet} ft (${ceilFeet} ft ceiling)`
          : `${ceilFeet} ft ceiling`;

      const floorId = r.floor || 'floor_oak';
      const floorName = FLOOR_BY_ID[floorId]?.name || floorId;

      const wallIds =
        r.walls && typeof r.walls === 'object' && Object.keys(r.walls).length > 0
          ? Object.values(r.walls)
          : ['paint_white'];
      const wallNames = Array.from(
        new Set(
          wallIds.map((id) =>
            WALL_BY_ID[id]?.name
              ? WALL_BY_ID[id].name
              : String(id).startsWith('tex_')
                ? 'Custom texture'
                : String(id)
          )
        )
      );

      const openingList = (r.openings || [])
        .map((o) => OPENING_BY_ID[o.type]?.name || o.type)
        .join(', ');
      const itemList = (r.items || []).map((it) => ITEM_BY_ID[it.type]?.name || it.type).join(', ');

      html += `<li><strong>${escHtml(r.name || 'Unnamed Room')}</strong>: ${escHtml(dimsText)}. `;
      html += `Finishes: ${escHtml(floorName)} floor, ${escHtml(wallNames.join(', '))} walls. `;
      html += `Openings: ${escHtml(openingList || 'None')}. `;
      html += `Items: ${escHtml(itemList || 'None')}.</li>`;
    }
    html += '</ul>';
  }

  if (html === lastA11ySummaryHtml && cachedA11yContainer.innerHTML !== '') {
    return;
  }
  cachedA11yContainer.innerHTML = html;
  lastA11ySummaryHtml = html;
}

export function createScene3D(canvas, getState, getLevel, callbacks = {}) {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    preserveDrawingBuffer: true,
  });
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.85;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 400);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.maxPolarAngle = Math.PI * 0.499;
  const world = new THREE.Group();
  scene.add(world);

  const gizmoSettings = createGridSettings({ unitSize: 6, angleSnapDegrees: 15 });
  const gizmoSnapModes = { isEnabled: () => false };
  const transformGizmo = new TransformGizmo(gizmoSettings, gizmoSnapModes);

  let selectedEntity = null;
  let transformMode = 'none';

  const focusBoxGeom = new THREE.BoxGeometry(1, 1, 1);
  const focusWireGeom = new THREE.EdgesGeometry(focusBoxGeom);
  const focusMat = new THREE.LineBasicMaterial({
    color: 0x00f0ff,
    linewidth: 2,
    depthTest: false,
    transparent: true,
  });
  const focusOverlay = new THREE.LineSegments(focusWireGeom, focusMat);
  focusOverlay.renderOrder = 999;
  focusOverlay.visible = false;
  scene.add(focusOverlay);

  const MIN_WALK_HEIGHT = 12;
  const MAX_WALK_HEIGHT = 180;
  const DEFAULT_WALK_HEIGHT = 64;

  let cameraMode = 'orbit'; // 'orbit' | 'walk'
  let walkHeight = DEFAULT_WALK_HEIGHT;
  let yaw = 0;
  let pitch = 0;
  const walkKeys = { forward: false, backward: false, left: false, right: false, sprint: false };
  let lastLoopTime = performance.now();

  function getWalkHeight() {
    return walkHeight;
  }

  function setWalkHeight(heightInInches) {
    const num = Number(heightInInches);
    if (!Number.isFinite(num)) return walkHeight;
    walkHeight = Math.max(MIN_WALK_HEIGHT, Math.min(MAX_WALK_HEIGHT, num));
    if (cameraMode === 'walk') {
      const E = getActiveFloorElevation();
      camera.position.y = (E + walkHeight) * S;
      updateCameraRotation();
      render();
    }
    const notifyHeight = callbacks.onWalkHeightChange || api?.onWalkHeightChange;
    notifyHeight?.(walkHeight);
    return walkHeight;
  }

  function initWalkAnglesFromCamera() {
    const dir = new THREE.Vector3();
    camera.getWorldDirection(dir);
    pitch = Math.asin(Math.max(-0.99, Math.min(0.99, dir.y)));
    const cosPitch = Math.cos(pitch);
    if (Math.abs(cosPitch) > 0.001) {
      yaw = Math.atan2(dir.x, dir.z);
    } else {
      yaw = 0;
    }
    const maxPitch = (70 * Math.PI) / 180;
    pitch = Math.max(-maxPitch, Math.min(maxPitch, pitch));
  }

  function updateCameraRotation() {
    const maxPitch = (70 * Math.PI) / 180;
    pitch = Math.max(-maxPitch, Math.min(maxPitch, pitch));
    const dir = new THREE.Vector3(
      Math.sin(yaw) * Math.cos(pitch),
      Math.sin(pitch),
      Math.cos(yaw) * Math.cos(pitch)
    );
    controls.target.copy(camera.position).add(dir);
    camera.lookAt(controls.target);
  }

  function getActiveFloorElevation() {
    const state = getState();
    const cur = getLevel();
    const elev = levelElevations(state);
    return elev[cur] !== undefined ? elev[cur] : 0;
  }

  function clampWalkPosition(pos) {
    const state = getState();
    const cur = getLevel();
    const curRooms = state.rooms.filter((r) => lv(r) === cur);
    let minX = Infinity,
      maxX = -Infinity,
      minZ = Infinity,
      maxZ = -Infinity;
    if (curRooms.length > 0) {
      for (const r of curRooms) {
        const bbox = getRoomBoundingBox(getRoomPoints(r));
        minX = Math.min(minX, bbox.x);
        maxX = Math.max(maxX, bbox.x + bbox.w);
        minZ = Math.min(minZ, bbox.y);
        maxZ = Math.max(maxZ, bbox.y + bbox.h);
      }
      const margin = 120; // 10 feet margin around active level rooms
      minX = (minX - margin) * S;
      maxX = (maxX + margin) * S;
      minZ = (minZ - margin) * S;
      maxZ = (maxZ + margin) * S;
    } else {
      minX = -100;
      maxX = 100;
      minZ = -100;
      maxZ = 100;
    }
    pos.x = Math.max(minX, Math.min(maxX, pos.x));
    pos.z = Math.max(minZ, Math.min(maxZ, pos.z));
  }

  function updateWalkMovement(dt, keys = walkKeys) {
    if (cameraMode !== 'walk') return;

    const fwdX = Math.sin(yaw);
    const fwdZ = Math.cos(yaw);
    const rightX = Math.cos(yaw);
    const rightZ = -Math.sin(yaw);

    let dx = 0;
    let dz = 0;

    if (keys.forward) {
      dx += fwdX;
      dz += fwdZ;
    }
    if (keys.backward) {
      dx -= fwdX;
      dz -= fwdZ;
    }
    if (keys.left) {
      dx -= rightX;
      dz -= rightZ;
    }
    if (keys.right) {
      dx += rightX;
      dz += rightZ;
    }

    const len = Math.hypot(dx, dz);
    if (len > 0) {
      const baseSpeed = keys.sprint ? 15.0 : 7.5;
      const speed = baseSpeed * dt;
      camera.position.x += (dx / len) * speed;
      camera.position.z += (dz / len) * speed;
      clampWalkPosition(camera.position);
    }

    // Height lock at (E + walkHeight) * S relative to active floor
    const E = getActiveFloorElevation();
    camera.position.y = (E + walkHeight) * S;

    updateCameraRotation();
  }

  function lookWalkBy(dx, dy) {
    if (cameraMode !== 'walk') return;
    const sensitivity = 0.003;
    yaw += dx * sensitivity;
    pitch -= dy * sensitivity;
    const maxPitch = (70 * Math.PI) / 180;
    pitch = Math.max(-maxPitch, Math.min(maxPitch, pitch));
    updateCameraRotation();
    render();
  }

  function setCameraMode(mode, options = {}) {
    if (mode !== 'orbit' && mode !== 'walk') return;
    cameraMode = mode;
    if (cameraMode === 'walk') {
      controls.enabled = false;
      camera.fov = 70;
      camera.updateProjectionMatrix();

      const E = getActiveFloorElevation();
      const walkY = (E + walkHeight) * S;

      if (options.roomId) {
        api.eyeLevel(options.roomId);
        return;
      } else if (options.initPos) {
        camera.position.copy(options.initPos);
        camera.position.y = walkY;
        initWalkAnglesFromCamera();
        updateCameraRotation();
      } else {
        camera.position.y = walkY;
        initWalkAnglesFromCamera();
        updateCameraRotation();
      }
    } else {
      controls.enabled = true;
      camera.fov = 50;
      camera.updateProjectionMatrix();
      controls.update();
    }
    const notifyMode = callbacks.onCameraModeChange || api?.onCameraModeChange;
    notifyMode?.(cameraMode);
    render();
  }

  function toggleCameraMode() {
    setCameraMode(cameraMode === 'orbit' ? 'walk' : 'orbit');
  }
  const opts = {
    walls: 'full',
    levels: 'all',
    ceilings: false,
    hd: false,
    env: 'studio',
    sun: 0.65,
  };
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envCache = new Map();
  let sun;
  let ground;
  let active = false;
  let raf = 0;
  let framed = false;
  let cachedHudParent = null;
  let hudBadge = null;
  let lastHudAttrText = null;

  async function fetchWithTimeout(url, timeoutMs = 8000) {
    const controller = new AbortController();
    const id = setTimeout(() => controller.abort(), timeoutMs);
    if (id && typeof id.unref === 'function') id.unref();
    try {
      const res = await rateLimitedFetch(url, { signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP status ${res.status}`);
      return res;
    } finally {
      clearTimeout(id);
    }
  }

  // ---------------------------------------------------------------- environment & lighting
  envCache.set('studio', pmrem.fromScene(new RoomEnvironment(), 0.04).texture);
  scene.environment = envCache.get('studio');
  scene.environmentIntensity = 0.9;
  const hemi = new THREE.HemisphereLight('#ffffff', '#8a8576', 0.55);
  scene.add(hemi);
  sun = new THREE.DirectionalLight('#fff3df', 2.2);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.03;
  scene.add(sun, sun.target);

  function applyThemeColors() {
    if (opts.env === 'studio' && !(scene.background instanceof THREE.Texture)) {
      scene.background = new THREE.Color(getToken('--ktheme-tertiary', '#cfe0ee'));
    }
    if (hemi) {
      hemi.color.set(getToken('--ktheme-on-primary', '#ffffff'));
      hemi.groundColor.set(getToken('--ktheme-secondary', '#8a8576'));
    }
    if (sun) {
      sun.color.set(getToken('--ktheme-primary', '#fff3df'));
    }
    render();
  }

  applyThemeColors();
  const unsubscribe = subscribe(applyThemeColors);

  async function setEnv(id) {
    opts.env = id;
    if (id === 'studio') {
      scene.environment = envCache.get('studio');
      applyThemeColors();
      scene.environmentIntensity = 0.9;
      scene.backgroundBlurriness = 0;
      render();
      const notifyEnv = callbacks.onEnvChange || api?.onEnvChange;
      notifyEnv?.('studio');
      return;
    }
    const def = HDRI_ENVS.find((e) => e.id === id);
    if (!def) return;
    try {
      if (!envCache.has(id)) {
        let tex;
        try {
          const directRes = await fetchWithTimeout(polyHavenHdriUrl(def.id), 8000);
          tex = new HDRLoader().createDataTexture(await directRes.arrayBuffer());
        } catch (directErr) {
          console.warn(
            `Direct HDRI fetch failed for ${def.id}, falling back to metadata API`,
            directErr
          );
          const metaRes = await fetchWithTimeout(`https://api.polyhaven.com/files/${def.id}`, 8000);
          const meta = await metaRes.json();
          const hdrUrl = meta?.hdri?.['1k']?.hdr?.url;
          if (!hdrUrl)
            throw new Error('HDR URL missing in Poly Haven metadata', { cause: directErr });
          const hdrRes = await fetchWithTimeout(hdrUrl, 8000);
          tex = new HDRLoader().createDataTexture(await hdrRes.arrayBuffer());
        }
        tex.mapping = THREE.EquirectangularReflectionMapping;
        envCache.set(id, { env: pmrem.fromEquirectangular(tex).texture, bg: tex });
      }
      if (opts.env !== id) return;
      const e = envCache.get(id);
      scene.environment = e.env;
      scene.background = e.bg;
      scene.backgroundBlurriness = 0.05;
      scene.environmentIntensity = 1.1;
      render();
    } catch (err) {
      console.warn('HDRI unavailable, using built-in studio lighting', err);
      opts.env = 'studio';
      scene.environment = envCache.get('studio');
      applyThemeColors();
      scene.environmentIntensity = 0.9;
      scene.backgroundBlurriness = 0;
      render();
      const notifyErr = callbacks.onError || api?.onError;
      notifyErr?.('HDRI environment failed to load. Falling back to local studio lighting.');
      const notifyEnv = callbacks.onEnvChange || api?.onEnvChange;
      notifyEnv?.('studio');
    }
  }

  // ---------------------------------------------------------------- materials
  const texCache = new Map();
  const loader = new THREE.TextureLoader();
  loader.setCrossOrigin('anonymous');
  const matCache = new Map();
  const plain = (color, rough = 0.85, extra = {}) =>
    new THREE.MeshStandardMaterial({ color, roughness: rough, metalness: 0, ...extra });

  function getOrCreateTexture(finish, rx, ry, createFn) {
    const tileInches = finish.tileInches || 24;
    const key = `${finish.id}|${tileInches}|${rx.toFixed(2)}|${ry.toFixed(2)}`;
    if (texCache.has(key)) return texCache.get(key);
    const t = createFn();
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(rx, ry);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 8;
    texCache.set(key, t);
    return t;
  }

  function proceduralTexture(finish, rx, ry) {
    return getOrCreateTexture(finish, rx, ry, () => new THREE.CanvasTexture(tileCanvasFor(finish)));
  }

  function customTexture(finish, rx, ry) {
    if (finish.dataUrl) {
      return getOrCreateTexture(finish, rx, ry, () =>
        loader.load(finish.dataUrl, () => {
          render();
        })
      );
    }
    return proceduralTexture(finish, rx, ry);
  }

  const preloader = new MaterialPreloader(loader);
  const hdBase = new Map(); // `${polyhavenId}:${map}` -> loaded base Texture (shared image)
  let textureErrorTimer = null;
  function handleTextureError() {
    opts.hd = false;
    const notifyHD = callbacks.onHDChange || api?.onHDChange;
    notifyHD?.(false);
    if (!textureErrorTimer) {
      textureErrorTimer = setTimeout(() => {
        textureErrorTimer = null;
      }, 1000);
      const notifyErr = callbacks.onError || api?.onError;
      notifyErr?.('HD texture loading failed. Falling back to local procedural textures.');
    }
  }

  function applyHD(mat, finishId, wInches, hInches) {
    if (!mat) return;
    if (Array.isArray(mat)) {
      for (const m of mat) {
        if (m) applyHD(m, finishId, wInches, hInches);
      }
      return;
    }
    const hd = HD_MATERIALS[finishId];
    if (!hd) return;
    const urls = polyHavenTextureUrls(hd.id);
    const [rx, ry] = [wInches / hd.tile, hInches / hd.tile];
    for (const [slot, key, srgb] of [
      ['map', 'diff', true],
      ['normalMap', 'nor_gl', false],
      ['roughnessMap', 'rough', false],
    ]) {
      const id = `${hd.id}:${key}`;
      const use = (base) => {
        const t = base.clone();
        t.needsUpdate = true;
        t.wrapS = t.wrapT = THREE.RepeatWrapping;
        t.repeat.set(rx, ry);
        t.anisotropy = 8;
        t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        mat[slot] = t;
        if (slot === 'map') mat.color.set('#ffffff');
        if (slot === 'roughnessMap') mat.roughness = 1;
        mat.needsUpdate = true;
        render();
      };
      if (hdBase.has(id)) {
        const b = hdBase.get(id);
        if (b.userData.status === 'loaded' && b.image) use(b);
        else if (b.userData.status === 'loading') b.userData.wait.push(use);
        continue;
      }
      const base = new THREE.Texture();
      base.userData = { wait: [use], status: 'loading' };
      hdBase.set(id, base);
      loader.load(
        urls[key],
        (tex) => {
          base.image = tex.image;
          base.needsUpdate = true;
          base.userData.status = 'loaded';
          const waiters = base.userData.wait || [];
          base.userData.wait = [];
          for (const f of waiters) f(base);
        },
        undefined,
        (err) => {
          base.userData.status = 'error';
          base.userData.wait = [];
          hdBase.delete(id);
          handleTextureError(err);
        }
      );
    }
  }

  function updateTextureMatrix(texture, uv, rx = 1, ry = 1) {
    if (!texture) return;
    const scaleU = (typeof uv?.scaleU === 'number' ? uv.scaleU : 1.0) * rx;
    const scaleV = (typeof uv?.scaleV === 'number' ? uv.scaleV : 1.0) * ry;
    const rotationDeg = typeof uv?.rotation === 'number' ? uv.rotation : 0;
    const offsetU = typeof uv?.offsetU === 'number' ? uv.offsetU : 0;
    const offsetV = typeof uv?.offsetV === 'number' ? uv.offsetV : 0;
    const rotRad = (rotationDeg * Math.PI) / 180;

    texture.matrixAutoUpdate = false;
    texture.matrix.setUvTransform(offsetU, offsetV, scaleU, scaleV, rotRad, 0.5, 0.5);
    texture.needsUpdate = true;
  }

  const customTextureCache = new Map();

  function finishMaterial(finish, wIn, hIn, finishId, rough, uv) {
    const m = plain('#ffffff', rough);
    const fin = finish || WALL_BY_ID.paint_white;
    const tileInches = fin?.tileInches || 24;
    const rx = wIn / tileInches;
    const ry = hIn / tileInches;

    if (finishId && (finishId.startsWith('tex_') || !WALL_BY_ID[finishId])) {
      m.color.set('#ffffff');
      getTextureUrl(finishId)
        .then((url) => {
          if (!url) {
            if (fin.pattern === 'solid') m.color.set(fin.c1);
            else if (fin.dataUrl || fin.pattern === 'custom') {
              const tex = customTexture(fin, rx, ry);
              if (uv) updateTextureMatrix(tex, uv, 1, 1);
              m.map = tex;
            } else {
              const tex = proceduralTexture(fin, rx, ry);
              if (uv) updateTextureMatrix(tex, uv, 1, 1);
              m.map = tex;
            }
            m.needsUpdate = true;
            render();
            return;
          }
          if (customTextureCache.has(finishId)) {
            const cachedTex = customTextureCache.get(finishId);
            const tex = cachedTex.clone();
            if (uv) updateTextureMatrix(tex, uv, rx, ry);
            m.map = tex;
            m.needsUpdate = true;
            render();
          } else {
            const loader = new THREE.TextureLoader();
            loader.load(
              url,
              (tex) => {
                tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
                tex.colorSpace = THREE.SRGBColorSpace;
                customTextureCache.set(finishId, tex);
                if (uv) updateTextureMatrix(tex, uv, rx, ry);
                m.map = tex;
                m.needsUpdate = true;
                render();
              },
              undefined,
              (err) => {
                console.warn(`Failed to load texture ${finishId}:`, err);
                if (fin.pattern === 'solid') m.color.set(fin.c1);
                else if (fin.dataUrl || fin.pattern === 'custom') {
                  const tex = customTexture(fin, rx, ry);
                  if (uv) updateTextureMatrix(tex, uv, 1, 1);
                  m.map = tex;
                } else {
                  const tex = proceduralTexture(fin, rx, ry);
                  if (uv) updateTextureMatrix(tex, uv, 1, 1);
                  m.map = tex;
                }
                m.needsUpdate = true;
                render();
              }
            );
          }
        })
        .catch((err) => {
          console.warn(`Error loading custom texture ${finishId}:`, err);
          if (fin.pattern === 'solid') m.color.set(fin.c1);
          else if (fin.dataUrl || fin.pattern === 'custom') {
            const tex = customTexture(fin, rx, ry);
            if (uv) updateTextureMatrix(tex, uv, 1, 1);
            m.map = tex;
          } else {
            const tex = proceduralTexture(fin, rx, ry);
            if (uv) updateTextureMatrix(tex, uv, 1, 1);
            m.map = tex;
          }
          m.needsUpdate = true;
          render();
        });
    } else if (fin.pattern === 'solid') {
      m.color.set(fin.c1);
    } else if (fin.dataUrl || fin.pattern === 'custom') {
      const tex = customTexture(fin, rx, ry);
      if (uv) updateTextureMatrix(tex, uv, 1, 1);
      m.map = tex;
    } else {
      const tex = proceduralTexture(fin, rx, ry);
      if (uv) updateTextureMatrix(tex, uv, 1, 1);
      m.map = tex;
    }
    if (opts.hd) applyHD(m, finishId, wIn, hIn);
    return m;
  }

  // ---------------------------------------------------------------- geometry helpers
  const boxMesh = (w, h, d, mat, castShadow = true) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w * S, h * S, d * S), mat);
    m.castShadow = castShadow;
    m.receiveShadow = true;
    return m;
  };
  const faceMats = (base, faceIdx, vis) => {
    const arr = [base, base, base, base, base, base];
    if (typeof faceIdx === 'number' && faceIdx >= 0 && faceIdx < 6) {
      arr[faceIdx] = vis;
    }
    return arr;
  };

  function buildRoomShape(pts, room = null) {
    const shape = new THREE.Shape();
    if (!pts || pts.length < 3) return shape;
    shape.moveTo(pts[0].x * S, pts[0].y * S);
    for (let i = 0; i < pts.length; i++) {
      const next = pts[(i + 1) % pts.length];
      const bulge = room ? getWallBulge(room, i) : 0;
      if (Math.abs(bulge) > 1e-9) {
        const arcPts = tessellateArc(pts[i], next, bulge, 20);
        for (let k = 1; k < arcPts.length; k++) {
          shape.lineTo(arcPts[k].x * S, arcPts[k].y * S);
        }
      } else if (i < pts.length - 1) {
        shape.lineTo(next.x * S, next.y * S);
      }
    }
    shape.closePath();
    return shape;
  }

  function createTriangulatedSlabGeometry(room, e) {
    const pts = getRoomPoints(room);
    const mesh = room.floorMesh;
    const n = pts.length;
    const hasCurvedWall = pts.some((_, idx) => Math.abs(getWallBulge(room, idx)) > 1e-9);
    if (
      hasCurvedWall ||
      !mesh ||
      !Array.isArray(mesh.VertexZArray) ||
      mesh.VertexZArray.length !== n
    ) {
      const shape = buildRoomShape(pts, room);
      return new THREE.ExtrudeGeometry(shape, { depth: SLAB * S, bevelEnabled: false });
    }

    const geom = new THREE.BufferGeometry();
    const positions = [];
    const uvs = [];
    const indices = [];

    // Top vertices
    for (let i = 0; i < n; i++) {
      const p = pts[i];
      const zOffset = mesh.VertexZArray[i] || 0;
      positions.push(p.x * S, (e + zOffset) * S, p.y * S);
      uvs.push(p.x * S, p.y * S);
    }

    // Bottom vertices
    for (let i = 0; i < n; i++) {
      const p = pts[i];
      const zOffset = mesh.VertexZArray[i] || 0;
      positions.push(p.x * S, (e + zOffset - SLAB) * S, p.y * S);
      uvs.push(p.x * S, p.y * S);
    }

    // Top face triangles
    const topTris = mesh.triangles || [];
    if (topTris.length > 0) {
      for (const tri of topTris) {
        indices.push(tri[0], tri[1], tri[2]);
      }
    } else {
      for (let i = 1; i < n - 1; i++) {
        indices.push(0, i, i + 1);
      }
    }

    // Bottom face triangles (reversed winding)
    if (topTris.length > 0) {
      for (const tri of topTris) {
        indices.push(n + tri[0], n + tri[2], n + tri[1]);
      }
    } else {
      for (let i = 1; i < n - 1; i++) {
        indices.push(n + 0, n + i + 1, n + i);
      }
    }

    // Side face quads
    for (let i = 0; i < n; i++) {
      const next = (i + 1) % n;
      const topA = i;
      const topB = next;
      const botA = n + i;
      const botB = n + next;
      indices.push(topA, botA, topB);
      indices.push(topB, botA, botB);
    }

    geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geom.setIndex(indices);
    geom.computeVertexNormals();

    return geom;
  }

  function addCornerMiterFiller(group, pCorner, n1, n2, d0, d1, y0, y1, elev, material) {
    const p1_d0 = { x: pCorner.x + n1.x * d0, y: pCorner.y + n1.y * d0 };
    const p2_d0 = { x: pCorner.x + n2.x * d0, y: pCorner.y + n2.y * d0 };
    const p2_d1 = { x: pCorner.x + n2.x * d1, y: pCorner.y + n2.y * d1 };
    const p1_d1 = { x: pCorner.x + n1.x * d1, y: pCorner.y + n1.y * d1 };

    const shape = new THREE.Shape();
    shape.moveTo(p1_d0.x * S, -p1_d0.y * S);
    shape.lineTo(p2_d0.x * S, -p2_d0.y * S);
    shape.lineTo(p2_d1.x * S, -p2_d1.y * S);
    shape.lineTo(p1_d1.x * S, -p1_d1.y * S);
    shape.closePath();

    const height = (y1 - y0) * S;
    if (height <= 0.001) return;

    const extrudeSettings = { depth: height, bevelEnabled: false };
    const geom = new THREE.ExtrudeGeometry(shape, extrudeSettings);
    geom.rotateX(Math.PI / 2);
    geom.rotateX(-Math.PI / 2);
    const visMat = Array.isArray(material)
      ? material[0]
      : material.vis || material.base || material;
    const mesh = new THREE.Mesh(geom, visMat);
    mesh.position.y = (elev + y0) * S;
    group.add(mesh);
  }

  function createWallExtrusionMesh(len, y0, y1, depth, cuts, mat) {
    if (len <= 0.01 || y1 - y0 <= 0.01) return null;
    const shape = new THREE.Shape();
    shape.moveTo(0, y0 * S);
    shape.lineTo(len * S, y0 * S);
    shape.lineTo(len * S, y1 * S);
    shape.lineTo(0, y1 * S);
    shape.closePath();

    for (const c of cuts) {
      const f = Math.max(0, c.from);
      const t = Math.min(len, c.to);
      if (t - f <= 0.01) continue;
      const sill = Math.max(y0, c.sill);
      const head = Math.min(y1, c.head);
      if (head - sill <= 0.01) continue;

      const hole = new THREE.Path();
      hole.moveTo(f * S, sill * S);
      hole.lineTo(t * S, sill * S);
      hole.lineTo(t * S, head * S);
      hole.lineTo(f * S, head * S);
      hole.closePath();

      shape.holes.push(hole);
    }

    const geom = new THREE.ExtrudeGeometry(shape, { depth: depth * S, bevelEnabled: false });
    const useMat = Array.isArray(mat) ? mat[0] : mat.vis || mat.base || mat;
    const mesh = new THREE.Mesh(geom, useMat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    return mesh;
  }

  function addExtrudedWallSegment(group, room, wall, t0, t1, y0, y1, d0, d1, elev, mat, cuts = []) {
    const s = wallSeg(room, wall);
    const len = t1 - t0;
    const dep = d1 - d0;
    if (len <= 0.01 || y1 - y0 <= 0.01) return;

    const localCuts = cuts
      .filter((c) => c.to > t0 && c.from < t1)
      .map((c) => ({
        ...c,
        from: Math.max(0, c.from - t0),
        to: Math.min(len, c.to - t0),
      }));

    const mesh = createWallExtrusionMesh(len, y0, y1, dep, localCuts, mat);
    if (!mesh) return;

    const m4 = new THREE.Matrix4();
    m4.set(
      s.dx,
      0,
      s.nx,
      (s.ax + s.dx * t0 + s.nx * d0) * S,
      0,
      1,
      0,
      (elev + y0) * S,
      s.dy,
      0,
      s.ny,
      (s.ay + s.dy * t0 + s.ny * d0) * S,
      0,
      0,
      0,
      1
    );

    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(m4);
    mesh.matrixWorldNeedsUpdate = true;
    group.add(mesh);

    const idx = resolveWallIndex(wall);
    const pts = getRoomPoints(room);
    const N = pts.length;
    if (N >= 3) {
      const prevWall = (idx - 1 + N) % N;
      const nextWall = (idx + 1) % N;
      const sPrev = wallSeg(room, prevWall);
      const sNext = wallSeg(room, nextWall);

      const dotStart = sPrev.dx * s.dx + sPrev.dy * s.dy;
      if (t0 <= 0.5 && Math.abs(dotStart) > 1e-3 && Math.abs(dotStart) < 0.999) {
        const pStart = { x: s.ax, y: s.ay };
        addCornerMiterFiller(
          group,
          pStart,
          { x: sPrev.nx, y: sPrev.ny },
          { x: s.nx, y: s.ny },
          d0,
          d1,
          y0,
          y1,
          elev,
          mat
        );
      }

      const dotEnd = s.dx * sNext.dx + s.dy * sNext.dy;
      if (t1 >= s.len - 0.5 && Math.abs(dotEnd) > 1e-3 && Math.abs(dotEnd) < 0.999) {
        const pEnd = { x: s.ax + s.dx * s.len, y: s.ay + s.dy * s.len };
        addCornerMiterFiller(
          group,
          pEnd,
          { x: s.nx, y: s.ny },
          { x: sNext.nx, y: sNext.ny },
          d0,
          d1,
          y0,
          y1,
          elev,
          mat
        );
      }
    }
  }

  function addWallBox(group, room, wall, t0, t1, y0, y1, d0, d1, elev, mat) {
    // Curved-wall fallback callers supply a base/visible pair; Mesh needs a material.
    const material = mat.vis || mat.base || mat;
    const s = wallSeg(room, wall);
    const len = t1 - t0;
    const dep = d1 - d0;
    if (len <= 0.01 || y1 - y0 <= 0.01) return;

    const pts = getRoomPoints(room);
    const wallIdx = resolveWallIndex(wall);
    const totalLen = wallLength(room, wall) || 1;
    const n = pts.length;
    const i0 = typeof wallIdx === 'number' ? wallIdx % n : 0;
    const i1 = (i0 + 1) % n;

    const fZ0 = room.floorMesh?.VertexZArray?.[i0] || 0;
    const fZ1 = room.floorMesh?.VertexZArray?.[i1] || 0;
    const cZ0 = room.ceilingMesh?.VertexZArray?.[i0] || room.ceiling || 96;
    const cZ1 = room.ceilingMesh?.VertexZArray?.[i1] || room.ceiling || 96;

    const isSloped = fZ0 !== fZ1 || cZ0 !== cZ1;

    if (!isSloped) {
      const m = boxMesh(len, y1 - y0, dep, material);
      const along = (t0 + t1) / 2;
      const off = (d0 + d1) / 2;
      const cx = s.ax + s.dx * along + s.nx * off;
      const cy = s.ay + s.dy * along + s.ny * off;
      m.position.set(cx * S, (elev + (y0 + y1) / 2) * S, cy * S);
      const m3 = new THREE.Matrix4();
      m3.set(s.dx, 0, s.nx, 0, 0, 1, 0, 0, s.dy, 0, s.ny, 0, 0, 0, 0, 1);
      m.rotation.setFromRotationMatrix(m3);
      group.add(m);
      return;
    }

    const fT0 = fZ0 + (fZ1 - fZ0) * (t0 / totalLen);
    const fT1 = fZ0 + (fZ1 - fZ0) * (t1 / totalLen);
    const cT0 = cZ0 + (cZ1 - cZ0) * (t0 / totalLen);
    const cT1 = cZ0 + (cZ1 - cZ0) * (t1 / totalLen);

    const b0 = elev + y0 + fT0;
    const b1 = elev + y0 + fT1;
    const tH0 = elev + Math.min(y1, cT0);
    const tH1 = elev + Math.min(y1, cT1);

    const geom = new THREE.BufferGeometry();
    const along0 = t0;
    const along1 = t1;
    const off0 = d0;
    const off1 = d1;

    const p000 = {
      x: s.ax + s.dx * along0 + s.nx * off0,
      y: b0,
      z: s.ay + s.dy * along0 + s.ny * off0,
    };
    const p100 = {
      x: s.ax + s.dx * along1 + s.nx * off0,
      y: b1,
      z: s.ay + s.dy * along1 + s.ny * off0,
    };
    const p110 = {
      x: s.ax + s.dx * along1 + s.nx * off0,
      y: tH1,
      z: s.ay + s.dy * along1 + s.ny * off0,
    };
    const p010 = {
      x: s.ax + s.dx * along0 + s.nx * off0,
      y: tH0,
      z: s.ay + s.dy * along0 + s.ny * off0,
    };

    const p001 = {
      x: s.ax + s.dx * along0 + s.nx * off1,
      y: b0,
      z: s.ay + s.dy * along0 + s.ny * off1,
    };
    const p101 = {
      x: s.ax + s.dx * along1 + s.nx * off1,
      y: b1,
      z: s.ay + s.dy * along1 + s.ny * off1,
    };
    const p111 = {
      x: s.ax + s.dx * along1 + s.nx * off1,
      y: tH1,
      z: s.ay + s.dy * along1 + s.ny * off1,
    };
    const p011 = {
      x: s.ax + s.dx * along0 + s.nx * off1,
      y: tH0,
      z: s.ay + s.dy * along0 + s.ny * off1,
    };

    const pos = [
      p000.x * S,
      p000.y * S,
      p000.z * S,
      p100.x * S,
      p100.y * S,
      p100.z * S,
      p110.x * S,
      p110.y * S,
      p110.z * S,
      p010.x * S,
      p010.y * S,
      p010.z * S,
      p001.x * S,
      p001.y * S,
      p001.z * S,
      p101.x * S,
      p101.y * S,
      p101.z * S,
      p111.x * S,
      p111.y * S,
      p111.z * S,
      p011.x * S,
      p011.y * S,
      p011.z * S,
    ];
    const triIndices = [
      0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 3, 7, 6, 3, 6, 2, 0, 4, 7, 0, 7, 3, 1,
      2, 6, 1, 6, 5,
    ];
    geom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geom.setIndex(triIndices);
    geom.computeVertexNormals();

    const m = new THREE.Mesh(geom, material);
    m.castShadow = true;
    m.receiveShadow = true;
    group.add(m);

    const wallIndex = resolveWallIndex(wall);
    const N = pts.length;
    if (N >= 3) {
      const prevWall = (wallIndex - 1 + N) % N;
      const nextWall = (wallIndex + 1) % N;
      const prevWall = (wallIdx - 1 + N) % N;
      const nextWall = (wallIdx + 1) % N;
      const sPrev = wallSeg(room, prevWall);
      const sNext = wallSeg(room, nextWall);

      const dotStart = sPrev.dx * s.dx + sPrev.dy * s.dy;
      if (t0 <= 0.5 && Math.abs(dotStart) > 1e-3 && Math.abs(dotStart) < 0.999) {
        const pStart = { x: s.ax, y: s.ay };
        addCornerMiterFiller(
          group,
          pStart,
          { x: sPrev.nx, y: sPrev.ny },
          { x: s.nx, y: s.ny },
          d0,
          d1,
          y0,
          y1,
          elev,
          mat
        );
      }

      const dotEnd = s.dx * sNext.dx + s.dy * sNext.dy;
      if (t1 >= s.len - 0.5 && Math.abs(dotEnd) > 1e-3 && Math.abs(dotEnd) < 0.999) {
        const pEnd = { x: s.ax + s.dx * s.len, y: s.ay + s.dy * s.len };
        addCornerMiterFiller(
          group,
          pEnd,
          { x: s.nx, y: s.ny },
          { x: sNext.nx, y: sNext.ny },
          d0,
          d1,
          y0,
          y1,
          elev,
          mat
        );
      }
    }
  }

  function addCurvedWallBox(group, room, wall, bulge, t0, t1, y0, y1, d0, d1, elev, mat) {
    const len = wallLength(room, wall);
    const s = wallSeg(room, wall);
    const start = { x: s.ax, y: s.ay };
    const end = { x: s.ax + s.dx * len, y: s.ay + s.dy * len };
    const pts = getRoomPoints(room);
    const wIdx = resolveWallIndex(wall) % pts.length;
    const effectiveBulge = pts.length === 4 && (wIdx === 2 || wIdx === 3) ? -bulge : bulge;
    const arc = getArcParameters(start, end, effectiveBulge);

    if (arc.isLinear || Math.abs(t1 - t0) <= 0.01 || Math.abs(y1 - y0) <= 0.01) {
      addWallBox(group, room, wall, t0, t1, y0, y1, d0, d1, elev, mat);
      return;
    }

    const u0 = t0 / len;
    const u1 = t1 / len;
    const pieceArcLen = arc.arcLength * Math.abs(u1 - u0);

    let camDist = 20;
    if (camera && camera.position) {
      const midPoint = pointOnArc(start, end, effectiveBulge, (u0 + u1) / 2);
      camDist = Math.hypot(camera.position.x - midPoint.x * S, camera.position.z - midPoint.y * S);
    }
    const maxSegLen = Math.max(2, Math.min(12, camDist * 0.5));
    const N = Math.max(8, Math.min(64, Math.ceil(pieceArcLen / maxSegLen)));

    const numVertices = (N + 1) * 4;
    const positions = new Float32Array(numVertices * 3);
    const normals = new Float32Array(numVertices * 3);
    const uvs = new Float32Array(numVertices * 2);

    const tileInches = 24;
    let vIdx = 0;
    let uvIdx = 0;

    for (let k = 0; k <= N; k++) {
      const uk = u0 + (k / N) * (u1 - u0);
      const pt = pointOnArc(start, end, effectiveBulge, uk);
      const angle = arc.startAngle + uk * arc.sweepAngle;
      const nx = Math.cos(angle);
      const ny = Math.sin(angle);

      const inX = pt.x + d0 * nx;
      const inY = pt.y + d0 * ny;
      const outX = pt.x + d1 * nx;
      const outY = pt.y + d1 * ny;

      const arcDist = uk * arc.arcLength;
      const uVal = arcDist / tileInches;
      const vVal0 = y0 / tileInches;
      const vVal1 = y1 / tileInches;

      // 0: inner bottom
      positions[vIdx] = inX * S;
      positions[vIdx + 1] = (elev + y0) * S;
      positions[vIdx + 2] = inY * S;
      normals[vIdx] = nx;
      normals[vIdx + 1] = 0;
      normals[vIdx + 2] = ny;
      uvs[uvIdx] = uVal;
      uvs[uvIdx + 1] = vVal0;

      // 1: inner top
      positions[vIdx + 3] = inX * S;
      positions[vIdx + 4] = (elev + y1) * S;
      positions[vIdx + 5] = inY * S;
      normals[vIdx + 3] = nx;
      normals[vIdx + 4] = 0;
      normals[vIdx + 5] = ny;
      uvs[uvIdx + 2] = uVal;
      uvs[uvIdx + 3] = vVal1;

      // 2: outer bottom
      positions[vIdx + 6] = outX * S;
      positions[vIdx + 7] = (elev + y0) * S;
      positions[vIdx + 8] = outY * S;
      normals[vIdx + 6] = -nx;
      normals[vIdx + 7] = 0;
      normals[vIdx + 8] = -ny;
      uvs[uvIdx + 4] = uVal;
      uvs[uvIdx + 5] = vVal0;

      // 3: outer top
      positions[vIdx + 9] = outX * S;
      positions[vIdx + 10] = (elev + y1) * S;
      positions[vIdx + 11] = outY * S;
      normals[vIdx + 9] = -nx;
      normals[vIdx + 10] = 0;
      normals[vIdx + 11] = -ny;
      uvs[uvIdx + 6] = uVal;
      uvs[uvIdx + 7] = vVal1;

      vIdx += 12;
      uvIdx += 8;
    }

    const indices = [];
    for (let k = 0; k < N; k++) {
      const baseK = k * 4;
      const nextK = (k + 1) * 4;

      // Inner face
      indices.push(baseK + 0, nextK + 0, nextK + 1);
      indices.push(baseK + 0, nextK + 1, baseK + 1);

      // Outer face
      indices.push(baseK + 2, nextK + 3, nextK + 2);
      indices.push(baseK + 2, baseK + 3, nextK + 3);

      // Top face
      indices.push(baseK + 1, nextK + 1, nextK + 3);
      indices.push(baseK + 1, nextK + 3, baseK + 3);

      // Bottom face
      indices.push(baseK + 0, nextK + 2, nextK + 0);
      indices.push(baseK + 0, baseK + 2, nextK + 2);
    }

    // Caps
    indices.push(0, 1, 3, 0, 3, 2);
    const last = N * 4;
    indices.push(last + 0, last + 3, last + 1, last + 0, last + 2, last + 3);

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geom.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geom.setIndex(indices);

    const useMat = mat.vis || mat.base || mat;
    const mesh = new THREE.Mesh(geom, useMat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
  }

  /** Cut a wall span [a,b] into solid pieces around openings; calls piece(t0,t1,y0,y1) for each solid block. */
  function cutPieces(a, b, cuts, H, piece) {
    const inside = cuts.filter((c) => c.to > a && c.from < b).sort((x, y) => x.from - y.from);
    let cur = a;
    for (const c of inside) {
      const f = Math.max(a, c.from);
      const t = Math.min(b, c.to);
      if (f > cur) piece(cur, f, 0, H);
      if (c.sill > 0) piece(f, t, 0, Math.min(H, c.sill));
      if (c.head < H) piece(f, t, Math.max(0, c.head), H);
      cur = Math.max(cur, t);
    }
    if (cur < b) piece(cur, b, 0, H);
  }

  // ---------------------------------------------------------------- scene build
  function levelElevations(state) {
    if (state && Array.isArray(state.levelMetadata) && state.levelMetadata.length > 0) {
      const elev = [];
      for (const lvl of state.levelMetadata) {
        if (lvl && typeof lvl.index === 'number') {
          elev[lvl.index] =
            typeof lvl.elevation === 'number' && !isNaN(lvl.elevation)
              ? lvl.elevation
              : lvl.index * 106;
        }
      }
      for (const r of state.rooms || []) {
        const l = lv(r);
        if (elev[l] === undefined) {
          elev[l] = l * 106;
        }
      }
      return elev;
    }
    const n = Math.max(1, state?.levels || 1);
    const elev = [0];
    for (let l = 1; l < n; l++) {
      const rs = (state?.rooms || []).filter((r) => lv(r) === l - 1);
      const ceil = rs.length ? Math.max(...rs.map((r) => r.ceiling || 96)) : 96;
      elev[l] = elev[l - 1] + ceil + SLAB;
    }
    const minRoomLevel = Math.min(0, ...(state?.rooms || []).map((r) => lv(r)));
    for (let l = -1; l >= minRoomLevel; l--) {
      const rs = (state?.rooms || []).filter((r) => lv(r) === l);
      const ceil = rs.length ? Math.max(...rs.map((r) => r.ceiling || 96)) : 96;
      elev[l] = (elev[l + 1] !== undefined ? elev[l + 1] : 0) - (ceil + SLAB);
    }
    return elev;
  }

  const entityMap = new Map();

  function disposeNode(node) {
    if (!node) return;
    if (node.parent) node.parent.remove(node);
    node.traverse((o) => {
      if (o.geometry) o.geometry.dispose();
      if (o.material) {
        if (Array.isArray(o.material)) {
          o.material.forEach((m) => m && m.dispose());
        } else {
          o.material.dispose();
        }
      }
    });
  }

  // ---------------------------------------------------------------- scene build & reconciliation

  function reconcile() {
    const state = getState();
    const cur = getLevel();
    const elev = levelElevations(state);
    const rooms = state.rooms.filter((r) => (opts.levels === 'all' ? true : lv(r) <= cur));
    const activeKeys = new Set();
    const box = new THREE.Box3();

    for (const room of rooms) {
      const e = (elev[lv(room)] ?? 0) + (Number.isFinite(room.z) ? room.z : 0);
      const L = lv(room);
      const showWalls = opts.walls !== 'hidden';
      const wallH = opts.walls === 'cut' && L === cur ? Math.min(room.ceiling, 42) : room.ceiling;

      // Room container group (keyed by room.id)
      const roomId = room.id;
      activeKeys.add(roomId);
      let roomGroup = entityMap.get(roomId);
      if (!roomGroup) {
        roomGroup = new THREE.Group();
        roomGroup.userData = { id: roomId, entityType: 'room' };
        world.add(roomGroup);
        entityMap.set(roomId, roomGroup);
      }

      // Floor slab (keyed by `${room.id}:slab`)
      const slabKey = `${room.id}:slab`;
      activeKeys.add(slabKey);
      const ff = FLOOR_BY_ID[room.floor] || FLOOR_BY_ID.floor_oak;
      const pts = getRoomPoints(room);
      const hasCurvedSlab = pts.some((_, idx) => Math.abs(getWallBulge(room, idx)) > 1e-9);
      const hasFloorMesh =
        !hasCurvedSlab && room.floorMesh && Array.isArray(room.floorMesh.VertexZArray);
      const slabSig = JSON.stringify({
        pts,
        bulges: room.bulges,
        floor: room.floor,
        hd: opts.hd,
        z: room.floorMesh?.VertexZArray,
      });
      let slab = entityMap.get(slabKey);
      if (!slab || slab.userData.sig !== slabSig) {
        if (slab) disposeNode(slab);
        const fm = finishMaterial(ff, 12, 12, room.floor, 0.55);
        const geom = createTriangulatedSlabGeometry(room, e);
        slab = new THREE.Mesh(geom, [fm, plain('#b9b2a4', 0.95)]);
        if (!hasFloorMesh) {
          slab.rotation.x = Math.PI / 2;
        }
        slab.castShadow = true;
        slab.receiveShadow = true;
        slab.userData = { id: slabKey, entityType: 'slab', sig: slabSig };
        roomGroup.add(slab);
        entityMap.set(slabKey, slab);
      }
      if (hasFloorMesh) {
        slab.position.set(0, 0, 0);
      } else {
        slab.position.set(0, e * S, 0);
      }
      box.expandByObject(slab);

      // Stairs (keyed by `${room.id}:stairs`)
      if (room.type === 'stairs') {
        const stairsKey = `${room.id}:stairs`;
        activeKeys.add(stairsKey);
        const stairsSig = JSON.stringify({
          pts,
          ceiling: room.ceiling,
          e,
        });
        let stairsGroup = entityMap.get(stairsKey);
        if (!stairsGroup || stairsGroup.userData.sig !== stairsSig) {
          if (stairsGroup) disposeNode(stairsGroup);
          stairsGroup = new THREE.Group();
          addStairs(stairsGroup, room, e);
          stairsGroup.userData = { id: stairsKey, entityType: 'stairs', sig: stairsSig };
          roomGroup.add(stairsGroup);
          entityMap.set(stairsKey, stairsGroup);
        }
      }

      // Ceiling (keyed by `${room.id}:ceiling`)
      if (opts.ceilings) {
        const ceilKey = `${room.id}:ceiling`;
        activeKeys.add(ceilKey);
        const ceilSig = JSON.stringify({ pts, bulges: room.bulges, ceiling: room.ceiling });
        let ceilMesh = entityMap.get(ceilKey);
        if (!ceilMesh || ceilMesh.userData.sig !== ceilSig) {
          if (ceilMesh) disposeNode(ceilMesh);
          const shape = buildRoomShape(pts, room);
          const geom = new THREE.ShapeGeometry(shape);
          ceilMesh = new THREE.Mesh(geom, plain('#f4f2ec', 0.95, { side: THREE.FrontSide }));
          ceilMesh.rotation.x = Math.PI / 2;
          ceilMesh.receiveShadow = true;
          ceilMesh.userData = { id: ceilKey, entityType: 'ceiling', sig: ceilSig };
          roomGroup.add(ceilMesh);
          entityMap.set(ceilKey, ceilMesh);
        }
        ceilMesh.position.set(0, (e + room.ceiling) * S, 0);
      }

      // Walls & Openings (keyed by `${room.id}:wall:${wall}`)
      if (showWalls) {
        const wallKeys = getRoomWallKeys(room);
        for (const wall of wallKeys) {
          const wallKey = `${room.id}:wall:${wall}`;
          activeKeys.add(wallKey);
          const ops = wallOpenings(state, room, wall);
          const nbrs = wallNeighbors(state.rooms, room, wall);
          const winStyles = ops.map(({ o }) => {
            const isWindow = o.kind === 'window' || OPENING_BY_ID[o.type]?.kind === 'window';
            return isWindow ? resolveWindowStyle(o) : null;
          });
          const doorStyles = ops.map(({ o }) => {
            const isDoor = o.kind === 'door' || OPENING_BY_ID[o.type]?.kind === 'door';
            return isDoor ? resolveDoorStyle(o) : null;
          });
          const finishId = getWallFinish(room, wall);
          let extFinId = room.cladding || room.exteriorCladding;
          if (!extFinId && finishId && WALL_BY_ID[finishId]?.exterior) {
            extFinId = finishId;
          }
          const extFin = getCladdingMaterial(extFinId);
          extFinId = extFin.id || extFinId || 'cladding_siding_white';
          const resolvedOverrides = getWallAssemblyOverrides(room, wall);
          const wallOverrides =
            Object.keys(resolvedOverrides).length > 0 ? resolvedOverrides : null;
          const wallAssembly = resolveWallAssembly(finishId, extFinId, resolvedOverrides);
          const wallSig = JSON.stringify({
            pts,
            bulge: getWallBulge(room, wall),
            ceiling: room.ceiling,
            finish: finishId,
            cladding: extFinId,
            assembly: wallAssembly,
            wallOverrides,
            uv: getWallUV(room, wall),
            e,
            wallH,
            wallOpt: opts.walls,
            hd: opts.hd,
            cur,
            ops,
            winStyles,
            doorStyles,
            presetRev: getPresetRevision(),
            nbrs,
          });
          let wallGroup = entityMap.get(wallKey);
          if (!wallGroup || wallGroup.userData.sig !== wallSig) {
            if (wallGroup) disposeNode(wallGroup);
            wallGroup = new THREE.Group();
            buildWall(wallGroup, state, room, wall, e, wallH);
            wallGroup.userData = { id: wallKey, entityType: 'wall', sig: wallSig };
            roomGroup.add(wallGroup);
            entityMap.set(wallKey, wallGroup);
            for (const { o } of ops) {
              if (room.openings.includes(o)) activeKeys.add(o.id);
            }
          } else {
            for (const { o } of ops) {
              if (room.openings.includes(o)) activeKeys.add(o.id);
            }
          }
        }
      }

      // Items (keyed by `it.id`)
      for (const it of room.items) {
        const itemKey = it.id;
        activeKeys.add(itemKey);
        const def = ITEM_BY_ID[it.type];
        const structSig = JSON.stringify({
          type: it.type,
          hd: opts.hd,
          e,
          roomCeiling: room.ceiling,
        });
        let itemNode = entityMap.get(itemKey);

        if (!itemNode || itemNode.userData.structSig !== structSig) {
          if (itemNode) disposeNode(itemNode);
          itemNode = buildItem(it, room, e);
          if (itemNode) {
            itemNode.userData = { id: itemKey, entityType: 'item', structSig };
            roomGroup.add(itemNode);
            entityMap.set(itemKey, itemNode);
          }
        } else {
          if (def && def.mount === 'wall') {
            const s = wallSeg(room, it.wall);
            const t = it.offset;
            const defaultWallZ = def.shape === 'switch' ? 48 : 16;
            const y = Number.isFinite(it.z) ? it.z : defaultWallZ;
            const finishId = getWallFinish(room, it.wall);
            let extFinId = room.cladding || room.exteriorCladding;
            if (!extFinId && finishId && WALL_BY_ID[finishId]?.exterior) {
              extFinId = finishId;
            }
            const extFin = getCladdingMaterial(extFinId);
            extFinId = extFin.id || extFinId || 'cladding_siding_white';
            const wAssembly = resolveWallAssembly(
              finishId,
              extFinId,
              getWallAssemblyOverrides(room, it.wall)
            );
            const itemDepthOff = wAssembly.totalThickness / 2 + 0.3;
            itemNode.position.set(
              (s.ax + s.dx * t + s.nx * itemDepthOff) * S,
              (e + y) * S,
              (s.ay + s.dy * t + s.ny * itemDepthOff) * S
            );
          } else if (def && def.mount === 'ceiling') {
            const ceilZ = Number.isFinite(it.z) ? it.z : room.ceiling - 0.75;
            itemNode.position.set(it.x * S, (e + ceilZ) * S, it.y * S);
            itemNode.rotation.y = (-(it.rot || 0) * Math.PI) / 180;
            const sc =
              typeof it.scale === 'number' && Number.isFinite(it.scale)
                ? it.scale
                : Number.isFinite(it.scale?.x)
                  ? it.scale.x
                  : 1;
            itemNode.scale.set(sc, sc, sc);
          } else if (itemNode) {
            const floorZ = Number.isFinite(it.z) ? it.z : 0;
            itemNode.position.set(it.x * S, (e + floorZ) * S, it.y * S);
            itemNode.rotation.y = (-(it.rot || 0) * Math.PI) / 180;
            const sx =
              typeof it.scale === 'number' && Number.isFinite(it.scale)
                ? it.scale
                : Number.isFinite(it.scale?.x)
                  ? it.scale.x
                  : 1;
            const sy =
              typeof it.scale === 'number' && Number.isFinite(it.scale)
                ? it.scale
                : Number.isFinite(it.scale?.z)
                  ? it.scale.z
                  : sx;
            const sz =
              typeof it.scale === 'number' && Number.isFinite(it.scale)
                ? it.scale
                : Number.isFinite(it.scale?.y)
                  ? it.scale.y
                  : sx;
            itemNode.scale.set(sx, sy, sz);
          }
        }
      }
    }

    // Dismount & dispose unreferenced entity nodes
    for (const [key, node] of entityMap.entries()) {
      if (!activeKeys.has(key)) {
        if (node.userData && node.userData.id === key) {
          disposeNode(node);
        }
        entityMap.delete(key);
      }
    }

    box.expandByScalar(0.5);
    const size = box.getSize(new THREE.Vector3());
    const ctr = box.getCenter(new THREE.Vector3());
    if (!rooms.length) {
      size.set(20, 10, 20);
      ctr.set(10, 0, 10);
    }

    // Ground plane: update in place with heightmap displacement if available
    const gs = Math.max(size.x, size.z) * 6 + 60;
    if (!ground) {
      ground = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), plain('#93a07f', 1));
      ground.rotation.x = -Math.PI / 2;
      ground.receiveShadow = true;
      scene.add(ground);
    }

    const grid = state.elevationGrid;
    if (grid && grid.data && grid.width > 1 && grid.height > 1) {
      const bounds = grid.bounds || { minX: -600, maxX: 600, minY: -600, maxY: 600 };
      const worldWidth = Math.max(1, (bounds.maxX - bounds.minX) * S);
      const worldDepth = Math.max(1, (bounds.maxY - bounds.minY) * S);
      const centerX = ((bounds.minX + bounds.maxX) / 2) * S;
      const centerZ = ((bounds.minY + bounds.maxY) / 2) * S;

      const segX = Math.min(grid.width - 1, 128);
      const segY = Math.min(grid.height - 1, 128);

      if (
        !ground.userData.isGridTerrain ||
        ground.userData.segX !== segX ||
        ground.userData.segY !== segY ||
        ground.userData.w !== worldWidth ||
        ground.userData.h !== worldDepth
      ) {
        ground.geometry.dispose();
        ground.geometry = new THREE.PlaneGeometry(worldWidth, worldDepth, segX, segY);
        ground.userData = { isGridTerrain: true, segX, segY, w: worldWidth, h: worldDepth };
      }

      const posAttr = ground.geometry.attributes.position;
      const vertCount = posAttr.count;
      const halfW = worldWidth / 2;
      const halfH = worldDepth / 2;

      const verticalScale = grid.verticalScale ?? 1.0;
      const unitToFeet = normalizeElevationUnit(grid.elevationUnit) === 'ft' ? 1.0 : 3.28084;

      for (let i = 0; i < vertCount; i++) {
        const lx = posAttr.getX(i);
        const ly = posAttr.getY(i);
        const u = (lx + halfW) / worldWidth;
        const v = (halfH - ly) / worldDepth;

        const elev = grid.getElevationAt(u, v);
        const elevFeet = elev * verticalScale * unitToFeet;
        posAttr.setZ(i, elevFeet);
      }
      posAttr.needsUpdate = true;
      ground.geometry.computeVertexNormals();

      ground.scale.set(1, 1, 1);
      ground.position.set(centerX, -(SLAB + 0.2) * S, centerZ);
    } else {
      if (ground.userData.isGridTerrain) {
        ground.geometry.dispose();
        ground.geometry = new THREE.PlaneGeometry(1, 1);
        ground.userData = {};
      }
      ground.scale.set(gs, gs, 1);
      ground.position.set(ctr.x, -(SLAB + 0.2) * S, ctr.z);
    }

    // Sun light: update in place
    const r = Math.max(size.x, size.z) * 0.75 + 6;
    sun.position.set(ctr.x + r * 0.9, size.y + r * 1.4, ctr.z + r * 0.6);
    sun.target.position.copy(ctr);
    Object.assign(sun.shadow.camera, {
      left: -r,
      right: r,
      top: r,
      bottom: -r,
      near: 0.5,
      far: r * 5,
    });
    sun.shadow.camera.updateProjectionMatrix();
    sun.intensity = 4 * opts.sun;

    scene.userData.center = ctr;
    scene.userData.size = size;
    if (!framed) {
      frame();
      framed = true;
    }
    if (cameraMode === 'walk') {
      camera.position.y = (getActiveFloorElevation() + walkHeight) * S;
      updateCameraRotation();
    }
    updateFocusOverlay(selectedEntity);
    const notifyScene = callbacks.onSceneUpdate || api?.onSceneUpdate;
    notifyScene?.();
    render();
  }

  function updateFocusOverlay(entity) {
    if (!entity) {
      focusOverlay.visible = false;
      return;
    }
    if (entity.type === 'item') {
      const node = entityMap.get(entity.id);
      if (node) {
        const box3 = new THREE.Box3().setFromObject(node);
        const size = box3.getSize(new THREE.Vector3());
        const center = box3.getCenter(new THREE.Vector3());
        focusOverlay.position.copy(center);
        focusOverlay.scale.set(
          Math.max(0.2, size.x + 0.1),
          Math.max(0.2, size.y + 0.1),
          Math.max(0.2, size.z + 0.1)
        );
        focusOverlay.visible = true;
      } else {
        focusOverlay.visible = false;
      }
    } else if (entity.type === 'handle') {
      const state = getState();
      const elev = levelElevations(state);
      const e = (elev[lv(entity.room)] || 0) + (Number.isFinite(entity.room.z) ? entity.room.z : 0);
      const handles = getConstraintHandles(entity.room);
      const h = handles.find((handle) => handle.id === entity.handleId);
      if (h) {
        focusOverlay.position.set(h.x * S, (e + 12) * S, h.y * S);
        focusOverlay.scale.set(1.5, 1.5, 1.5);
        focusOverlay.visible = true;
      } else {
        focusOverlay.visible = false;
      }
    } else if (entity.type === 'room') {
      const node = entityMap.get(`${entity.room.id}:slab`) || entityMap.get(entity.room.id);
      if (node) {
        const box3 = new THREE.Box3().setFromObject(node);
        const size = box3.getSize(new THREE.Vector3());
        const center = box3.getCenter(new THREE.Vector3());
        focusOverlay.position.copy(center);
        focusOverlay.scale.set(
          Math.max(0.5, size.x + 0.2),
          Math.max(0.5, size.y + 0.2),
          Math.max(0.5, size.z + 0.2)
        );
        focusOverlay.visible = true;
      } else {
        focusOverlay.visible = false;
      }
    }
  }

  function getSelectableEntities() {
    const state = getState();
    const cur = getLevel();
    const levelRooms = ((state && state.rooms) || []).filter((r) => lv(r) === cur);
    const entities = [];

    for (const room of levelRooms) {
      const handles = getConstraintHandles(room);
      for (const h of handles) {
        entities.push({
          type: 'handle',
          id: `${room.id}:handle:${h.id}`,
          room,
          handleId: h.id,
          handleName: h.name,
          label: `${room.name} ${h.name} Handle`,
        });
      }
      for (const item of room.items || []) {
        const def = ITEM_BY_ID[item.type];
        const itemName = def?.name || item.type || 'Item';
        entities.push({
          type: 'item',
          id: item.id,
          room,
          item,
          label: itemName,
        });
      }
    }
    return entities;
  }

  function resolveLiveSelection() {
    if (!selectedEntity) return null;
    const state = getState();
    const rooms = (state && state.rooms) || [];
    if (selectedEntity.type === 'item') {
      for (const room of rooms) {
        const item = (room.items || []).find((it) => it.id === selectedEntity.id);
        if (item) {
          selectedEntity.room = room;
          selectedEntity.item = item;
          return selectedEntity;
        }
      }
      selectedEntity = null;
      return null;
    }
    if (selectedEntity.type === 'handle' || selectedEntity.type === 'room') {
      const roomId = selectedEntity.room?.id || selectedEntity.id;
      const room = rooms.find((r) => r.id === roomId);
      if (room) {
        selectedEntity.room = room;
        return selectedEntity;
      }
      selectedEntity = null;
      return null;
    }
    return selectedEntity;
  }

  function computeItemRoomBounds(room, item, rotOverride = undefined) {
    const def = ITEM_BY_ID[item.type];
    const ir = interior(room);
    if (def?.mount === 'ceiling') {
      const minX = ir.x + 6;
      const maxX = Math.max(minX, ir.x + ir.w - 6);
      const minY = ir.y + 6;
      const maxY = Math.max(minY, ir.y + ir.h - 6);
      return {
        minX,
        maxX,
        minY,
        maxY,
        minZ: 0,
        maxZ: Math.max(0, room.ceiling || 96),
      };
    }
    const rot = rotOverride !== undefined ? rotOverride : item.rot || 0;
    const fp = footprint({ x: 0, y: 0, rot }, def || { w: 0, d: 0 });
    const minX = ir.x + fp.w / 2;
    const maxX = Math.max(minX, ir.x + ir.w - fp.w / 2);
    const minY = ir.y + fp.h / 2;
    const maxY = Math.max(minY, ir.y + ir.h - fp.h / 2);
    const maxZ = Math.max(0, (room.ceiling || 96) - (def?.h || 0));
    return { minX, maxX, minY, maxY, minZ: 0, maxZ };
  }

  function getSelectedTransform() {
    const live = resolveLiveSelection();
    if (!live) return null;
    if (live.type === 'item') {
      const { item, room } = live;
      const def = ITEM_BY_ID[item.type];
      if (def?.mount === 'wall') {
        const s = wallSeg(room, item.wall);
        const wx = Math.round((s.ax + s.dx * item.offset) * 100) / 100;
        const wy = Math.round((s.ay + s.dy * item.offset) * 100) / 100;
        const defaultZ = def.shape === 'switch' ? 48 : 16;
        return {
          id: item.id,
          type: 'item',
          mount: 'wall',
          label: live.label,
          x: wx,
          y: wy,
          z: Number.isFinite(item.z) ? item.z : defaultZ,
          rot: normalizeRotationDegrees(item.rot ?? 0, 0),
        };
      }
      const defaultZ = def?.mount === 'ceiling' ? (room.ceiling || 96) - 0.75 : 0;
      return {
        id: item.id,
        type: 'item',
        mount: def?.mount || 'floor',
        label: live.label,
        x: Math.round((item.x ?? 0) * 100) / 100,
        y: Math.round((item.y ?? 0) * 100) / 100,
        z: Math.round((Number.isFinite(item.z) ? item.z : defaultZ) * 100) / 100,
        rot: normalizeRotationDegrees(item.rot ?? 0, 0),
      };
    }
    if (live.type === 'handle') {
      const handles = getConstraintHandles(live.room);
      const h = handles.find((hd) => hd.id === live.handleId) || handles[0];
      return {
        id: live.id,
        type: 'handle',
        label: live.label,
        x: Math.round((h ? h.x : live.room.x) * 100) / 100,
        y: Math.round((h ? h.y : live.room.y) * 100) / 100,
        z: Math.round((Number.isFinite(live.room.z) ? live.room.z : 0) * 100) / 100,
        rot: normalizeRotationDegrees(live.room.rot ?? 0, 0),
      };
    }
    if (live.type === 'room') {
      return {
        id: live.room.id,
        type: 'room',
        label: live.label || live.room.name || 'Room',
        x: Math.round((live.room.x ?? 0) * 100) / 100,
        y: Math.round((live.room.y ?? 0) * 100) / 100,
        z: Math.round((Number.isFinite(live.room.z) ? live.room.z : 0) * 100) / 100,
        rot: normalizeRotationDegrees(live.room.rot ?? 0, 0),
      };
    }
    return null;
  }

  function select3DEntity(targetIdOrEntity, options = {}) {
    if (!targetIdOrEntity) {
      clear3DSelection(options);
      return null;
    }
    const targetId = typeof targetIdOrEntity === 'string' ? targetIdOrEntity : targetIdOrEntity.id;
    const entities = getSelectableEntities();
    let match = entities.find((e) => e.id === targetId);
    if (!match) {
      const state = getState();
      const cur = getLevel();
      const room = ((state && state.rooms) || []).find((r) => r.id === targetId && lv(r) === cur);
      if (room) {
        match = {
          type: 'room',
          id: room.id,
          room,
          label: room.name || 'Room',
        };
      }
    }
    if (!match) return null;

    selectedEntity = match;
    transformMode = selectedEntity.type === 'item' ? 'move' : 'resize';
    updateFocusOverlay(selectedEntity);
    render();
    if (!options.silent) {
      callbacks.onSelectionChange?.(selectedEntity);
    }
    return selectedEntity;
  }

  function cycle3DSelection(dir = 1) {
    const entities = getSelectableEntities();
    if (!entities.length) {
      clear3DSelection();
      announce3DStateChange('No 3D objects available on this floor.');
      return null;
    }

    let currentIndex = -1;
    if (selectedEntity) {
      currentIndex = entities.findIndex((e) => e.id === selectedEntity.id);
    }

    const nextIndex =
      currentIndex < 0
        ? dir < 0
          ? entities.length - 1
          : 0
        : (currentIndex + dir + entities.length) % entities.length;

    selectedEntity = entities[nextIndex];
    transformMode = selectedEntity.type === 'item' ? 'move' : 'resize';
    updateFocusOverlay(selectedEntity);

    if (selectedEntity.type === 'item') {
      const posX = fmtLenInches(selectedEntity.item.x);
      const posZ = fmtLenInches(selectedEntity.item.y);
      announce3DStateChange(`Selected ${selectedEntity.label}, Position: X ${posX}, Z ${posZ}`);
    } else if (selectedEntity.type === 'handle') {
      const sizeText = fmtDimensionText(selectedEntity.room.w, selectedEntity.room.h);
      announce3DStateChange(`Selected ${selectedEntity.label}, Size ${sizeText}`);
    }
    callbacks.onSelectionChange?.(selectedEntity);
    render();
    return selectedEntity;
  }

  function set3DTransformMode(mode) {
    if (!selectedEntity) return;
    if (['move', 'rotate', 'scale'].includes(mode)) {
      transformMode = mode;
      const modeLabel = mode.charAt(0).toUpperCase() + mode.slice(1);
      announce3DStateChange(`${modeLabel} mode active. Use Arrow keys to adjust.`);
    }
  }

  function setSelectedPosition(coords = {}, options = {}) {
    const live = resolveLiveSelection();
    if (!live) return null;

    if (live.type === 'item') {
      const { item, room } = live;
      const def = ITEM_BY_ID[item.type];

      if (def?.mount === 'wall') {
        const s = wallSeg(room, item.wall);
        const curX = s.ax + s.dx * item.offset;
        const curY = s.ay + s.dy * item.offset;
        const defaultZ = def.shape === 'switch' ? 48 : 16;
        const curZ = Number.isFinite(item.z) ? item.z : defaultZ;

        const nx = parseCoordinateInput(coords?.x, curX);
        const ny = parseCoordinateInput(coords?.y, curY);
        const nz = parseCoordinateInput(
          coords?.z !== undefined ? coords.z : coords?.elevation,
          curZ
        );

        const rawT = (nx - s.ax) * s.dx + (ny - s.ay) * s.dy;
        const maxOff = Math.max(8, s.len - 8);
        item.offset = Math.round(Math.max(8, Math.min(maxOff, rawT)) * 100) / 100;
        item.z = Math.round(Math.max(0, Math.min(room.ceiling || 96, nz)) * 100) / 100;
      } else {
        const defaultZ = def?.mount === 'ceiling' ? (room.ceiling || 96) - 0.75 : 0;
        const curZ = Number.isFinite(item.z) ? item.z : defaultZ;
        const bounds =
          options.bounds !== undefined ? options.bounds : computeItemRoomBounds(room, item);
        const updated = transformGizmo.setPosition({ ...item, z: curZ }, coords, { bounds });
        item.x = Math.round(updated.position.x * 100) / 100;
        item.y = Math.round(updated.position.y * 100) / 100;
        if (coords?.z !== undefined || coords?.elevation !== undefined || Number.isFinite(item.z)) {
          item.z = Math.round(updated.position.z * 100) / 100;
        }
      }

      reconcile();
      updateFocusOverlay(live);
      const stateSnapshot = getSelectedTransform();
      const posX = fmtLenInches(stateSnapshot.x);
      const posZ = fmtLenInches(stateSnapshot.y);
      announce3DStateChange(
        `Positioned ${live.label} at X ${posX}, Z ${posZ}, Elevation ${stateSnapshot.z}"`
      );
      if (!options.silent) {
        callbacks.onTransformChange?.(live, 'position');
      }
      return stateSnapshot;
    }

    if (live.type === 'handle') {
      const room = live.room;
      const handles = getConstraintHandles(room);
      const h = handles.find((hd) => hd.id === live.handleId) || handles[0];
      const targetX = parseCoordinateInput(coords?.x, h ? h.x : room.x);
      const targetY = parseCoordinateInput(coords?.y, h ? h.y : room.y);
      const curZ = Number.isFinite(room.z) ? room.z : 0;
      const targetZ = parseCoordinateInput(
        coords?.z !== undefined ? coords.z : coords?.elevation,
        curZ
      );

      const res = resizeRoomWithConstraints(
        room,
        live.handleId,
        { x: targetX, y: targetY },
        { snap: false, ...options }
      );
      room.x = res.rect.x;
      room.y = res.rect.y;
      room.w = res.rect.w;
      room.h = res.rect.h;
      if (coords?.z !== undefined || coords?.elevation !== undefined || Number.isFinite(room.z)) {
        room.z = Math.round(targetZ * 100) / 100;
      }
      reconcile();
      updateFocusOverlay(live);
      const statusText = res.isValid ? 'Valid' : 'Invalid';
      announce3DStateChange(
        `${room.name} resized to ${res.dimensionText} (${Math.round(res.areaSqFt)} sq ft, ${statusText})`
      );
      if (!options.silent) {
        callbacks.onTransformChange?.(live, 'position');
      }
      return getSelectedTransform();
    }

    if (live.type === 'room') {
      const room = live.room;
      const targetX = parseCoordinateInput(coords?.x, room.x ?? 0);
      const targetY = parseCoordinateInput(coords?.y, room.y ?? 0);
      const curZ = Number.isFinite(room.z) ? room.z : 0;
      const targetZ = parseCoordinateInput(
        coords?.z !== undefined ? coords.z : coords?.elevation,
        curZ
      );
      moveRoom(room, targetX, targetY);
      if (coords?.z !== undefined || coords?.elevation !== undefined || Number.isFinite(room.z)) {
        room.z = Math.round(targetZ * 100) / 100;
      }
      reconcile();
      updateFocusOverlay(live);
      announce3DStateChange(
        `Moved ${room.name} to X ${fmtLenInches(room.x)}, Z ${fmtLenInches(room.y)}`
      );
      if (!options.silent) {
        callbacks.onTransformChange?.(live, 'position');
      }
      return getSelectedTransform();
    }

    return null;
  }

  function setSelectedRotation(angleDegrees, options = {}) {
    const live = resolveLiveSelection();
    if (!live) return null;

    if (live.type === 'item') {
      const { item, room } = live;
      const def = ITEM_BY_ID[item.type];
      const rotated = transformGizmo.setRotation(item, angleDegrees);
      item.rot = rotated.rot;

      if (def?.mount !== 'wall') {
        const bounds =
          options.bounds !== undefined
            ? options.bounds
            : computeItemRoomBounds(room, item, item.rot);
        const clamped = transformGizmo.setPosition(
          item,
          { x: item.x, y: item.y, z: item.z ?? 0 },
          { bounds }
        );
        item.x = Math.round(clamped.position.x * 100) / 100;
        item.y = Math.round(clamped.position.y * 100) / 100;
      }

      reconcile();
      updateFocusOverlay(live);
      announce3DStateChange(`Rotated ${live.label} to ${item.rot}°`);
      if (!options.silent) {
        callbacks.onTransformChange?.(live, 'rotation');
      }
      return getSelectedTransform();
    }

    if (live.type === 'room' || live.type === 'handle') {
      const room = live.room;
      room.rot = normalizeRotationDegrees(angleDegrees, room.rot ?? 0);
      reconcile();
      updateFocusOverlay(live);
      announce3DStateChange(`Rotated ${room.name} to ${room.rot}°`);
      if (!options.silent) {
        callbacks.onTransformChange?.(live, 'rotation');
      }
      return getSelectedTransform();
    }

    return null;
  }

  function stepTransformSelected(dx = 0, dy = 0, options = {}) {
    const live = resolveLiveSelection();
    if (!live) return false;

    if (live.type === 'item') {
      const item = live.item;
      if (transformMode === 'rotate') {
        const deltaDeg = dx !== 0 ? (dx > 0 ? 15 : -15) : dy !== 0 ? (dy > 0 ? 15 : -15) : 15;
        const result = transformGizmo.stepRotate(item, deltaDeg);
        const newRot = Math.round(((result.rotation * 180) / Math.PI) % 360);
        item.rot = newRot < 0 ? newRot + 360 : newRot;
        reconcile();
        updateFocusOverlay(live);
        announce3DStateChange(`Rotated ${live.label} to ${item.rot}°`);
      } else if (transformMode === 'scale') {
        const factor = dy < 0 || dx > 0 ? 1.1 : 0.9;
        const result = transformGizmo.stepScale(item, factor);
        item.scale = result.scale.x;
        reconcile();
        updateFocusOverlay(live);
        announce3DStateChange(`Scaled ${live.label}`);
      } else {
        // Move mode
        const result = transformGizmo.stepMove(item, dx, dy);
        item.x = Math.round(result.position.x);
        item.y = Math.round(result.position.y);
        reconcile();
        updateFocusOverlay(live);

        const dirName = dx > 0 ? 'right' : dx < 0 ? 'left' : dy > 0 ? 'down' : 'up';
        const posX = fmtLenInches(item.x);
        const posZ = fmtLenInches(item.y);
        announce3DStateChange(`Moved ${live.label} ${dirName} to X ${posX}, Z ${posZ}`);
      }
      callbacks.onTransformChange?.(live, transformMode);
      return true;
    } else if (live.type === 'handle') {
      const room = live.room;
      const res = stepResize(room, live.handleId, dx, dy, options);
      room.x = res.rect.x;
      room.y = res.rect.y;
      room.w = res.rect.w;
      room.h = res.rect.h;
      reconcile();
      updateFocusOverlay(live);
      const statusText = res.isValid ? 'Valid' : 'Invalid';
      announce3DStateChange(
        `${room.name} resized to ${res.dimensionText} (${Math.round(res.areaSqFt)} sq ft, ${statusText})`
      );
      callbacks.onTransformChange?.(live, 'resize');
      return true;
    }
    return false;
  }

  function clear3DSelection(options = {}) {
    if (!selectedEntity) return;
    selectedEntity = null;
    transformMode = 'none';
    updateFocusOverlay(null);
    announce3DStateChange('Deselected 3D object.');
    if (!options.silent) {
      callbacks.onSelectionChange?.(null);
    }
    render();
  }

  function frame() {
    const ctr = scene.userData.center || new THREE.Vector3();
    const size = scene.userData.size || new THREE.Vector3(20, 10, 20);
    const d = Math.max(size.x, size.z) * 1.15 + 8;
    controls.target.copy(ctr).setY(size.y * 0.25);
    camera.position.set(ctr.x + d * 0.55, size.y + d * 0.7, ctr.z + d * 0.85);
    controls.minDistance = 0.3;
    controls.maxDistance = d * 4;
    controls.update();
    render();
  }

  function buildWall(group, state, room, wall, e, H) {
    const len = wallLength(room, wall);
    const finishId = getWallFinish(room, wall);
    const fin = WALL_BY_ID[finishId] || WALL_BY_ID.paint_white;
    const wallUV = getWallUV(room, wall);
    const base = plain('#efece4', 0.9);
    const visMat = finishMaterial(fin, len, room.ceiling, finishId, 0.8, wallUV);
    const ops = wallOpenings(state, room, wall);
    const cuts = ops.map(({ o, from, to }) => {
      const d = OPENING_BY_ID[o.type] || { sill: 0, h: 80, w: o.width || 32 };
      return { from, to, sill: d.sill ?? 0, head: (d.sill ?? 0) + (d.h ?? 80), o, d };
    });

    let extFinId = room.cladding || room.exteriorCladding;
    if (!extFinId && finishId && WALL_BY_ID[finishId]?.exterior) {
      extFinId = finishId;
    }
    const extFin = getCladdingMaterial(extFinId);
    extFinId = extFin.id || extFinId || 'cladding_siding_white';
    const sidingMat = finishMaterial(extFin, len, room.ceiling, extFinId, 0.85);

    const wallOverrides = getWallAssemblyOverrides(room, wall);
    const assembly = resolveWallAssembly(finishId, extFinId, wallOverrides);
    const wallThick = assembly.totalThickness;

    const bulge = getWallBulge(room, wall);

    // Exterior shell interval calculation (where nothing is behind the wall)
    let ext;
    if (typeof csgExteriorCladdingIntervals === 'function') {
      const { intervals } = csgExteriorCladdingIntervals(state.rooms, room, wall, wallThick);
      if (intervals && intervals.length > 0) ext = intervals;
    }
    if (!ext) {
      ext = [[-wallThick / 2, len + wallThick / 2]];
      for (const n of wallNeighbors(state.rooms, room, wall))
        ext = subtractInterval(ext, [n.from, n.to]);
    }

    if (bulge) {
      const inner = { base, vis: visMat };
      cutPieces(0, len, cuts, H, (t0, t1, y0, y1) =>
        addCurvedWallBox(group, room, wall, bulge, t0, t1, y0, y1, 0, wallThick / 2, e, inner)
      );
      for (const [a, b] of ext)
        cutPieces(a, b, cuts, H, (t0, t1, y0, y1) =>
          addCurvedWallBox(group, room, wall, bulge, t0, t1, y0, y1, -wallThick / 2, 0, e, {
            base: sidingMat,
            vis: sidingMat,
          })
        );
    } else {
      // Construct physical 3D extruded meshes for each layer in assembly with co-planar depth boundaries
      let currDepth = wallThick / 2;

      // 1. Gypsum / Interior finish layer
      const gypsumD1 = currDepth;
      const gypsumD0 = gypsumD1 - assembly.gypsumThickness;
      currDepth = gypsumD0;
      if (assembly.gypsumThickness > 0) {
        const inner = { base, vis: visMat };
        addExtrudedWallSegment(group, room, wall, 0, len, 0, H, gypsumD0, gypsumD1, e, inner, cuts);
      }

      // 2. Stud framing layer
      const studD1 = currDepth;
      const studD0 = studD1 - assembly.studDepth;
      currDepth = studD0;
      if (assembly.studDepth > 0) {
        const studMat = getLayerMaterial('stud', '#c2a679', 0.7);
        addExtrudedWallSegment(group, room, wall, 0, len, 0, H, studD0, studD1, e, studMat, cuts);
      }

      // 3. Sheathing layer
      const sheathingD1 = currDepth;
      const sheathingD0 = sheathingD1 - assembly.sheathingThickness;
      currDepth = sheathingD0;
      if (assembly.sheathingThickness > 0) {
        const sheathingMat = getLayerMaterial('sheathing', '#b89768', 0.8);
        for (const [a, b] of ext)
          addExtrudedWallSegment(
            group,
            room,
            wall,
            a,
            b,
            0,
            H,
            sheathingD0,
            sheathingD1,
            e,
            sheathingMat,
            cuts
          );
      }

      // 4. Air gap / cavity layer
      const airGapD1 = currDepth;
      const airGapD0 = airGapD1 - assembly.airGapThickness;
      currDepth = airGapD0;
      if (assembly.airGapThickness > 0) {
        const airGapMat = getLayerMaterial('air_gap', '#2a2a2a', 0.9);
        for (const [a, b] of ext)
          addExtrudedWallSegment(
            group,
            room,
            wall,
            a,
            b,
            0,
            H,
            airGapD0,
            airGapD1,
            e,
            airGapMat,
            cuts
          );
      }

      // 5. Exterior cladding layer
      const claddingD1 = currDepth;
      const claddingD0 = -wallThick / 2;
      if (assembly.claddingThickness > 0) {
        for (const [a, b] of ext)
          addExtrudedWallSegment(
            group,
            room,
            wall,
            a,
            b,
            0,
            H,
            claddingD0,
            claddingD1,
            e,
            { base: sidingMat, vis: sidingMat },
            cuts
          );
      }
    }
    for (const { o, d } of cuts) {
      if (!room.openings.some((x) => x.id === o.id)) continue; // draw each opening once, from its owner
      const info = openingInfo(state, room, o);
      const og =
        d.kind === 'window'
          ? addWindow(group, room, wall, o, d, e, wallThick)
          : addDoor(group, room, wall, o, d, e, info.kind === 'exterior', wallThick);
      if (og) entityMap.set(o.id, og);
    }
  }

  const glassMat = new THREE.MeshPhysicalMaterial({
    color: '#cfe7f3',
    roughness: 0.05,
    metalness: 0.1,
    transmission: 0.85,
    transparent: true,
    opacity: 0.35,
    clearcoat: 1.0,
    clearcoatRoughness: 0.1,
    ior: 1.52,
    reflectivity: 0.9,
    side: THREE.DoubleSide,
  });

  function getFrameMaterial(matType, colorHex) {
    const key = `frame:${matType}:${colorHex}`;
    if (matCache.has(key)) return matCache.get(key);
    let roughness = 0.5;
    let metalness = 0;
    if (matType === 'wood') {
      roughness = 0.7;
      metalness = 0;
    } else if (matType === 'aluminum') {
      roughness = 0.3;
      metalness = 0.6;
    } else if (matType === 'bronze') {
      roughness = 0.4;
      metalness = 0.5;
    } else if (matType === 'steel') {
      roughness = 0.2;
      metalness = 0.8;
    }
    const m = new THREE.MeshStandardMaterial({
      color: colorHex || '#ffffff',
      roughness,
      metalness,
    });
    matCache.set(key, m);
    return m;
  }

  function getHardwareMaterial(finish) {
    const key = `hardware:${finish}`;
    if (matCache.has(key)) return matCache.get(key);
    let color = '#c0c0c0';
    let roughness = 0.4;
    let metalness = 0.7;
    if (finish === 'matte_black') {
      color = '#1a1a1a';
      roughness = 0.6;
      metalness = 0.2;
    } else if (finish === 'brass') {
      color = '#d4af37';
      roughness = 0.3;
      metalness = 0.9;
    } else if (finish === 'brushed_nickel') {
      color = '#c0c0c0';
      roughness = 0.4;
      metalness = 0.7;
    } else if (finish === 'oil_rubbed_bronze') {
      color = '#3b2f2f';
      roughness = 0.5;
      metalness = 0.6;
    }
    const m = new THREE.MeshStandardMaterial({
      color,
      roughness,
      metalness,
    });
    matCache.set(key, m);
    return m;
  }

  function getLayerMaterial(type, colorHex, roughness = 0.8) {
    const key = `layer:${type}:${colorHex}:${roughness}`;
    if (matCache.has(key)) return matCache.get(key);
    const m = plain(colorHex, roughness);
    matCache.set(key, m);
    return m;
  }

  function placeInWall(room, wall, t, y, depth, elev, mesh) {
    const bulge = getWallBulge(room, wall);

    if (bulge) {
      const len = wallLength(room, wall);
      const s = wallSeg(room, wall);
      const start = { x: s.ax, y: s.ay };
      const end = { x: s.ax + s.dx * len, y: s.ay + s.dy * len };
      const pts = getRoomPoints(room);
      const wIdx = resolveWallIndex(wall) % pts.length;
      const effectiveBulge = pts.length === 4 && (wIdx === 2 || wIdx === 3) ? -bulge : bulge;
      const arc = getArcParameters(start, end, effectiveBulge);
      const u = t / len;
      const pt = pointOnArc(start, end, effectiveBulge, u);
      const angle = arc.startAngle + u * arc.sweepAngle;
      const nx = Math.cos(angle);
      const ny = Math.sin(angle);

      mesh.position.set((pt.x + depth * nx) * S, (elev + y) * S, (pt.y + depth * ny) * S);
      const tangentAngle = angle + (Math.PI / 2) * Math.sign(effectiveBulge);
      mesh.rotation.y = -tangentAngle;
      return mesh;
    }

    const s = wallSeg(room, wall);
    mesh.position.set(
      (s.ax + s.dx * t + s.nx * depth) * S,
      (elev + y) * S,
      (s.ay + s.dy * t + s.ny * depth) * S
    );
    const m3 = new THREE.Matrix4();
    m3.set(s.dx, 0, s.nx, 0, 0, 1, 0, 0, s.dy, 0, s.ny, 0, 0, 0, 0, 1);
    mesh.rotation.setFromRotationMatrix(m3);
    return mesh;
  }
  function wallAlignedBox(room, wall, along, h, thick, mat) {
    return boxMesh(along, h, thick, mat);
  }
  function addWindow(group, room, wall, o, d, e, wallThickness = WT) {
    const og = buildWindow3DMesh({
      room,
      wall,
      opening: o,
      definition: d,
      elevation: e,
      scale: S,
      wallThickness: wallThickness,
      getFrameMaterial,
      glassMaterial: glassMat,
      wallAlignedBox,
      placeInWall,
    });
    group.add(og);
    return og;
  }
  function addDoor(group, room, wall, o, d, e, exterior, wallThickness = WT) {
    const og = buildDoor3DMesh({
      room,
      wall,
      opening: o,
      definition: d,
      elevation: e,
      scale: S,
      wallThickness: wallThickness,
      getFrameMaterial,
      getHardwareMaterial,
      glassMaterial: glassMat,
      wallAlignedBox,
      placeInWall,
    });
    group.add(og);
    return og;
  }

  function addStairs(group, room, e) {
    const ir = interior(room);
    const vertical = ir.h >= ir.w;
    const n = Math.ceil((room.ceiling + SLAB) / 7.75);
    const rise = (room.ceiling + SLAB) / n;
    const mat = plain('#b99a73', 0.6);
    const run = (vertical ? ir.h : ir.w) / n;
    for (let k = 0; k < n - 1; k++) {
      const step = boxMesh(vertical ? ir.w : run, rise * (k + 1), vertical ? run : ir.h, mat);
      const along = (k + 0.5) * run;
      step.position.set(
        (ir.x + (vertical ? ir.w / 2 : along)) * S,
        (e + (rise * (k + 1)) / 2) * S,
        (ir.y + (vertical ? along : ir.h / 2)) * S
      );
      group.add(step);
    }
  }

  // ---------------------------------------------------------------- items
  function buildItem(it, room, e) {
    const def = ITEM_BY_ID[it.type];
    const g = new THREE.Group();
    const add = (w, h, d, color, x = 0, y = 0, z = 0, rough = 0.7, shadow = true) => {
      const m = boxMesh(w, h, d, plain(color, rough), shadow);
      m.position.set(x * S, (y + h / 2) * S, z * S);
      g.add(m);
      return m;
    };
    const cyl = (r, h, color, x = 0, y = 0, z = 0, seg = 20) => {
      const m = new THREE.Mesh(
        new THREE.CylinderGeometry(r * S, r * S, h * S, seg),
        plain(color, 0.6)
      );
      m.castShadow = m.receiveShadow = true;
      m.position.set(x * S, (y + h / 2) * S, z * S);
      g.add(m);
      return m;
    };

    if (def.mount === 'wall') {
      const s = wallSeg(room, it.wall);
      const t = it.offset;
      const defaultWallZ = def.shape === 'switch' ? 48 : 16;
      const y = Number.isFinite(it.z) ? it.z : defaultWallZ;
      const finishId = getWallFinish(room, it.wall);
      let extFinId = room.cladding || room.exteriorCladding;
      if (!extFinId && finishId && WALL_BY_ID[finishId]?.exterior) {
        extFinId = finishId;
      }
      const extFin = getCladdingMaterial(extFinId);
      extFinId = extFin.id || extFinId || 'cladding_siding_white';
      const wAssembly = resolveWallAssembly(
        finishId,
        extFinId,
        getWallAssemblyOverrides(room, it.wall)
      );
      const itemDepthOff = wAssembly.totalThickness / 2 + 0.3;
      const m = wallAlignedBox(room, it.wall, 2.8, 4.5, 0.6, plain('#f5f3ee', 0.5));
      m.position.set(
        (s.ax + s.dx * t + s.nx * itemDepthOff) * S,
        (e + y) * S,
        (s.ay + s.dy * t + s.ny * itemDepthOff) * S
      );
      return m;
    }
    if (def.mount === 'ceiling') {
      const emissive = def.shape === 'light';
      const m = new THREE.Mesh(
        new THREE.CylinderGeometry((def.w / 2) * S, (def.w / 2) * S, 1.5 * S, 24),
        new THREE.MeshStandardMaterial({
          color: def.shape === 'alarm' ? '#f4f4f0' : '#eeeeee',
          emissive: emissive ? '#ffe9b0' : '#000',
          emissiveIntensity: emissive ? 1.4 : 0,
          roughness: 0.5,
        })
      );
      const ceilZ = Number.isFinite(it.z) ? it.z : room.ceiling - 0.75;
      m.position.set(it.x * S, (e + ceilZ) * S, it.y * S);
      m.rotation.y = (-(it.rot || 0) * Math.PI) / 180;
      const sc =
        typeof it.scale === 'number' && Number.isFinite(it.scale)
          ? it.scale
          : Number.isFinite(it.scale?.x)
            ? it.scale.x
            : 1;
      if (sc !== 1) m.scale.set(sc, sc, sc);
      return m;
    }
    const w = def.w;
    const d = def.d;
    const h = def.h;
    const c = def.color;
    switch (def.shape) {
      case 'bed':
        add(w, 12, d, '#7b5e43', 0, 0, 0);
        add(w - 2, 9, d - 6, '#efe9dc', 0, 12, 3, 0.95);
        add(w, 38, 3, '#6d5238', 0, 0, -d / 2 + 1.5);
        for (const k of w > 45 ? [-1, 1] : [0])
          add(w > 45 ? w / 2 - 5 : w - 8, 5, 14, '#ffffff', k * (w / 4), 21, -d / 2 + 12, 0.95);
        add(w - 4, 2, d * 0.62, c, 0, 21, d * 0.15, 0.9);
        break;
      case 'sofa':
        add(w, 14, d, c, 0, 0, 0, 0.9);
        add(w - 12, 6, d - 10, c, 0, 14, 4, 0.95);
        add(w, h - 6, 9, c, 0, 6, -d / 2 + 4.5, 0.9);
        add(7, 14, d - 6, c, -w / 2 + 3.5, 14, 2, 0.9);
        add(7, 14, d - 6, c, w / 2 - 3.5, 14, 2, 0.9);
        break;
      case 'table':
        add(w, 2, d, c, 0, h - 2, 0, 0.45);
        for (const [sx, sz] of [
          [-1, -1],
          [1, -1],
          [-1, 1],
          [1, 1],
        ])
          add(3, h - 2, 3, c, sx * (w / 2 - 3), 0, sz * (d / 2 - 3), 0.5);
        break;
      case 'chair':
        add(w, 2, d, c, 0, 16, 0);
        add(w, 18, 2, c, 0, 18, -d / 2 + 1);
        for (const [sx, sz] of [
          [-1, -1],
          [1, -1],
          [-1, 1],
          [1, 1],
        ])
          add(1.5, 16, 1.5, c, sx * (w / 2 - 2), 0, sz * (d / 2 - 2));
        break;
      case 'rug':
        add(w, 0.6, d, c, 0, 0, 0, 1, false);
        break;
      case 'plant':
        cyl(7, 12, '#9a5b3c');
        {
          const f = new THREE.Mesh(new THREE.SphereGeometry(12 * S, 16, 12), plain('#4f8a4f', 0.9));
          f.position.set(0, 26 * S, 0);
          f.castShadow = true;
          g.add(f);
        }
        break;
      case 'round':
        cyl(w / 2, h, c, 0, 0, 0, 28);
        break;
      case 'toilet':
        add(w - 4, 28, 8, '#f4f6f6', 0, 0, -d / 2 + 4, 0.25);
        {
          const b = new THREE.Mesh(
            new THREE.CylinderGeometry(w * 0.5 * S, w * 0.42 * S, 15 * S, 24),
            plain('#f4f6f6', 0.2)
          );
          b.scale.z = 1.25;
          b.position.set(0, 8 * S, 3 * S);
          b.castShadow = true;
          g.add(b);
        }
        break;
      case 'tub':
        add(w, h, d, '#f4f6f6', 0, 0, 0, 0.25);
        add(w - 6, 1, d - 6, '#cfe6f0', 0, h - 0.5, 0, 0.1);
        break;
      case 'shower':
        add(w, 3, d, '#e8eef0', 0, 0, 0, 0.3);
        {
          const gl = boxMesh(w, 72, 0.4, glassMat, false);
          gl.position.set(0, 39 * S, (d / 2) * S);
          g.add(gl);
          const g2 = boxMesh(0.4, 72, d, glassMat, false);
          g2.position.set((w / 2) * S, 39 * S, 0);
          g.add(g2);
        }
        break;
      case 'sink':
        add(w, h, d, '#e9eaec', 0, 0, 0, 0.35);
        add(w * 0.6, 0.6, d * 0.55, '#8fa7b3', 0, h - 0.2, 2, 0.15);
        break;
      case 'range':
        add(w, h, d, '#8f9599', 0, 0, 0, 0.35);
        for (const [bx, bz] of [
          [-1, -1],
          [1, -1],
          [-1, 1],
          [1, 1],
        ])
          cyl(3.8, 0.8, '#2a2a2a', bx * w * 0.22, h, bz * d * 0.2);
        break;
      case 'fridge':
        add(w, h, d, '#d4d9dc', 0, 0, 0, 0.3);
        add(1, h * 0.35, 1.5, '#8e949a', w / 2 - 4, h * 0.55, d / 2 + 0.5);
        break;
      case 'shelf':
        add(w, h, d, c, 0, 0, 0, 0.6);
        for (let k = 1; k < 5; k++) add(w - 2, 0.8, d - 1, '#6e5237', 0, (h * k) / 5, 0.5);
        break;
      default:
        add(w, h, d, c, 0, 0, 0, 0.55);
    }
    const floorZ = Number.isFinite(it.z) ? it.z : 0;
    g.position.set(it.x * S, (e + floorZ) * S, it.y * S);
    g.rotation.y = (-(it.rot || 0) * Math.PI) / 180;
    const sx =
      typeof it.scale === 'number' && Number.isFinite(it.scale)
        ? it.scale
        : Number.isFinite(it.scale?.x)
          ? it.scale.x
          : 1;
    const sy =
      typeof it.scale === 'number' && Number.isFinite(it.scale)
        ? it.scale
        : Number.isFinite(it.scale?.z)
          ? it.scale.z
          : sx;
    const sz =
      typeof it.scale === 'number' && Number.isFinite(it.scale)
        ? it.scale
        : Number.isFinite(it.scale?.y)
          ? it.scale.y
          : sx;
    if (sx !== 1 || sy !== 1 || sz !== 1) g.scale.set(sx, sy, sz);
    return g;
  }

  // ---------------------------------------------------------------- Raycasting & Visual Constraint Guide Overlays
  const raycaster = new THREE.Raycaster();
  const overlayGroup = new THREE.Group();
  overlayGroup.renderOrder = 999;
  scene.add(overlayGroup);

  function raycastPointer(pointerX, pointerY) {
    if (cameraMode === 'walk') return null; // Walkthrough controls disable object interaction raycasting
    const rect = canvas.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return null;
    const nx = ((pointerX - rect.left) / rect.width) * 2 - 1;
    const ny = -((pointerY - rect.top) / rect.height) * 2 + 1;

    raycaster.setFromCamera(new THREE.Vector2(nx, ny), camera);

    const candidates = [];
    for (const node of entityMap.values()) {
      if (node && node.visible !== false) {
        candidates.push(node);
      }
    }
    if (ground && ground.visible !== false) {
      candidates.push(ground);
    }

    const hits = raycaster.intersectObjects(candidates, true);
    if (!hits || hits.length === 0) return null;

    const hit = hits[0];
    const faceNormal = hit.face
      ? hit.face.normal.clone().transformDirection(hit.object.matrixWorld).normalize()
      : new THREE.Vector3(0, 1, 0);

    let entityNode = hit.object;
    while (entityNode && !entityNode.userData?.entityType) {
      entityNode = entityNode.parent;
    }

    return {
      point3D: { x: hit.point.x, y: hit.point.y, z: hit.point.z },
      pointInches: { x: hit.point.x * 12, y: hit.point.y * 12, z: hit.point.z * 12 },
      normal: { x: faceNormal.x, y: faceNormal.y, z: faceNormal.z },
      distance: hit.distance,
      object: hit.object,
      userData: entityNode?.userData || hit.object.userData || {},
    };
  }

  function getScene3DGeometryContext() {
    const state = getState();
    const cur = getLevel();
    const elev = levelElevations(state);
    const rooms = state.rooms.filter((r) => lv(r) === cur);
    const vertices = [];
    const edges = [];

    for (const room of rooms) {
      const e = (elev[lv(room)] ?? 0) + (Number.isFinite(room.z) ? room.z : 0);
      const pts = getRoomPoints(room);
      for (let i = 0; i < pts.length; i++) {
        const p1 = pts[i];
        const p2 = pts[(i + 1) % pts.length];

        const vBottom1 = { x: p1.x, y: e, z: p1.y, id: `${room.id}:v:${i}:bottom` };
        const vTop1 = { x: p1.x, y: e + room.ceiling, z: p1.y, id: `${room.id}:v:${i}:top` };
        vertices.push(vBottom1, vTop1);

        // Bottom edge
        edges.push({
          start: { x: p1.x, y: e, z: p1.y },
          end: { x: p2.x, y: e, z: p2.y },
          index: i,
        });
        // Top edge
        edges.push({
          start: { x: p1.x, y: e + room.ceiling, z: p1.y },
          end: { x: p2.x, y: e + room.ceiling, z: p2.y },
          index: i + 100,
        });
        // Vertical corner edge
        edges.push({ start: vBottom1, end: vTop1, index: i + 200 });
      }

      for (const it of room.items || []) {
        const itemZ = Number.isFinite(it.z) ? it.z : 0;
        vertices.push({ x: it.x, y: e + itemZ, z: it.y, id: it.id, label: it.type });
      }
    }

    return { vertices, edges };
  }

  function setSnapOverlay3D(snapResult) {
    clearSnapOverlay3D();
    if (!snapResult || !snapResult.point) return;

    const ptFeet = {
      x: snapResult.point.x * S,
      y: snapResult.point.y * S,
      z: snapResult.point.z * S,
    };

    // 1. Target Indicator Ring/Sphere
    const sphereGeom = new THREE.SphereGeometry(0.35, 16, 16);
    const sphereMat = new THREE.MeshBasicMaterial({
      color: '#22c55e',
      depthTest: false,
      depthWrite: false,
      transparent: true,
      opacity: 0.9,
    });
    const indicator = new THREE.Mesh(sphereGeom, sphereMat);
    indicator.position.set(ptFeet.x, ptFeet.y, ptFeet.z);
    overlayGroup.add(indicator);

    // 2. Surface Normal Vector Arrow
    if (snapResult.normal) {
      const normVec = new THREE.Vector3(
        snapResult.normal.x,
        snapResult.normal.y,
        snapResult.normal.z
      ).normalize();
      const endPt = new THREE.Vector3(ptFeet.x, ptFeet.y, ptFeet.z).addScaledVector(normVec, 1.8);
      const lineGeom = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(ptFeet.x, ptFeet.y, ptFeet.z),
        endPt,
      ]);
      const lineMat = new THREE.LineBasicMaterial({
        color: '#3b82f6',
        depthTest: false,
        depthWrite: false,
      });
      const normLine = new THREE.Line(lineGeom, lineMat);
      overlayGroup.add(normLine);
    }

    // 3. Constraint Line Guides (for perpendicular, edge, midpoint, or angle snap)
    if (snapResult.snap && snapResult.snap.type) {
      const snapType = snapResult.snap.type;
      let lineColor = '#eab308'; // yellow
      if (snapType === 'perpendicular') lineColor = '#a855f7'; // purple
      if (snapType === 'vertex') lineColor = '#ef4444'; // red

      if (snapResult.snap.guideLines && snapResult.snap.guideLines.length > 0) {
        for (const g of snapResult.snap.guideLines) {
          const pts = [
            new THREE.Vector3(g.start.x * S, g.start.y * S, g.start.z * S),
            new THREE.Vector3(g.end.x * S, g.end.y * S, g.end.z * S),
          ];
          const lineGeom = new THREE.BufferGeometry().setFromPoints(pts);
          const lineMat = new THREE.LineBasicMaterial({
            color: lineColor,
            depthTest: false,
            depthWrite: false,
          });
          overlayGroup.add(new THREE.Line(lineGeom, lineMat));
        }
      }
    }

    render();
  }

  function clearSnapOverlay3D() {
    while (overlayGroup.children.length > 0) {
      const child = overlayGroup.children.pop();
      if (child.geometry) child.geometry.dispose();
      if (child.material) {
        if (Array.isArray(child.material)) child.material.forEach((m) => m.dispose());
        else child.material.dispose();
      }
    }
    render();
  }

  // ---------------------------------------------------------------- loop & API
  function resize() {
    const r = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(r.width));
    const h = Math.max(1, Math.round(r.height));
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    render();
  }
  function get3DAttributionText() {
    const state = getState ? getState() : null;
    const parts = [];
    const pushPart = (text) => {
      if (text && !parts.includes(text)) parts.push(text);
    };

    // Ground plane map / background layer
    if (state && state.background && state.background.visible !== false) {
      const bg = state.background;
      let bgAttr = bg.attributionText;
      if (!bgAttr && bg.provider) {
        bgAttr = `Ground Map © ${bg.provider}`;
      } else if (!bgAttr && bg.isGeospatial) {
        bgAttr = 'Geospatial Ground Map';
      }
      if (bgAttr && bg.licenseUrl && !bgAttr.includes(bg.licenseUrl)) {
        bgAttr += ` (${bg.licenseUrl})`;
      }
      if (bgAttr) pushPart(bgAttr);
    }

    // Vector parcels / site footprint layer
    if (
      state &&
      state.site &&
      ((Array.isArray(state.site.features) && state.site.features.length > 0) ||
        (Array.isArray(state.site.segments) && state.site.segments.length > 0))
    ) {
      const site = state.site;
      let siteAttr = site.attributionText || (site.provider ? `Parcels © ${site.provider}` : '');
      if (siteAttr && site.licenseUrl && !siteAttr.includes(site.licenseUrl)) {
        siteAttr += ` (${site.licenseUrl})`;
      }
      if (siteAttr) pushPart(siteAttr);
    }

    // Terrain / elevation mesh layer
    if (state && state.elevationGrid && state.elevationGrid.visible !== false) {
      const elev = state.elevationGrid;
      let elevAttr = elev.attributionText || (elev.provider ? `Elevation © ${elev.provider}` : '');
      if (elevAttr && elev.licenseUrl && !elevAttr.includes(elev.licenseUrl)) {
        elevAttr += ` (${elev.licenseUrl})`;
      }
      if (elevAttr) pushPart(elevAttr);
    }

    // HDRI environment
    if (opts.env && opts.env !== 'studio') {
      const hdriDef = HDRI_ENVS.find((e) => e.id === opts.env);
      const hdriName = hdriDef ? hdriDef.name : opts.env;
      pushPart(`HDRI Sky: ${hdriName} (CC0 Poly Haven)`);
    }

    // HD PBR textures
    if (opts.hd) {
      pushPart('HD Textures © Poly Haven (CC0)');
    }

    return parts.join(' | ');
  }

  function isHudBadgeAttached(badge, parent) {
    if (!badge || !parent || parent !== cachedHudParent) return false;
    if (badge.parentElement !== undefined) return badge.parentElement === parent;
    if (typeof parent.contains === 'function') return parent.contains(badge);
    if (badge.isConnected === false) return false;
    return true;
  }

  function updateHudAttribution() {
    if (typeof document === 'undefined') return;
    const parent = canvas?.parentElement || null;
    if (!parent) {
      cachedHudParent = null;
      hudBadge = null;
      lastHudAttrText = null;
      return;
    }

    if (parent !== cachedHudParent || (hudBadge && !isHudBadgeAttached(hudBadge, parent))) {
      cachedHudParent = parent;
      hudBadge = null;
      lastHudAttrText = null;
    }

    const attrText = get3DAttributionText();
    if (attrText === lastHudAttrText) return;

    if (!hudBadge && typeof parent.querySelector === 'function') {
      hudBadge = parent.querySelector('.scene3d-hud-attribution');
    }

    if (attrText) {
      if (!hudBadge && typeof document.createElement === 'function') {
        hudBadge = document.createElement('div');
        hudBadge.className = 'scene3d-hud-attribution';
        try {
          if (getComputedStyle(parent).position === 'static') {
            parent.style.position = 'relative';
          }
        } catch {
          // ignore computed style check error in headless environments
        }
        parent.appendChild(hudBadge);
      }
      if (hudBadge) {
        if (hudBadge.style.display !== 'block') {
          hudBadge.style.display = 'block';
        }
        hudBadge.textContent = attrText;
      }
    } else if (hudBadge) {
      if (hudBadge.style.display !== 'none') {
        hudBadge.style.display = 'none';
      }
    }

    lastHudAttrText = attrText;
  }

  function render() {
    renderer.render(scene, camera);
    updateHudAttribution();
    updateView3dA11yTree(getState?.(), getLevel?.() || 0, cameraMode);
  }
  function loop() {
    if (!active) return;
    const now = performance.now();
    const dt = Math.min(0.1, (now - lastLoopTime) / 1000);
    lastLoopTime = now;

    if (cameraMode === 'walk') {
      updateWalkMovement(dt, walkKeys);
    } else {
      controls.update();
    }
    render();
    raf = requestAnimationFrame(loop);
  }
  controls.addEventListener('change', render);
  new ResizeObserver(resize).observe(canvas);

  const api = {
    opts,
    entityMap,
    hdBase,
    preloader,
    announce3DStateChange,
    cycle3DSelection,
    select3DEntity,
    getSelected3DEntity: () => resolveLiveSelection(),
    getSelectedTransform,
    getTransformMode: () => transformMode,
    set3DTransformMode,
    setSelectedPosition,
    setSelectedRotation,
    stepTransformSelected,
    clear3DSelection,
    updateFocusOverlay,
    async preloadMaterials(finishIds) {
      return preloader.preload(finishIds || Object.keys(HD_MATERIALS));
    },
    scene,
    camera,
    world,
    callbacks,
    walkKeys,
    getAttributionText: get3DAttributionText,
    updateHudAttribution,
    raycastPointer,
    getScene3DGeometryContext,
    setSnapOverlay3D,
    clearSnapOverlay3D,
    getCameraMode: () => cameraMode,
    setCameraMode,
    toggleCameraMode,
    getWalkHeight,
    setWalkHeight,
    lookWalkBy,
    updateWalkMovement,
    onError: callbacks.onError,
    onEnvChange: callbacks.onEnvChange,
    onHDChange: callbacks.onHDChange,
    onCameraModeChange: callbacks.onCameraModeChange,
    onWalkHeightChange: callbacks.onWalkHeightChange,
    onSceneUpdate: callbacks.onSceneUpdate,
    show() {
      active = true;
      resize();
      reconcile();
      cancelAnimationFrame(raf);
      lastLoopTime = performance.now();
      loop();
    },
    hide() {
      active = false;
      cancelAnimationFrame(raf);
    },
    isActive: () => active,
    update() {
      if (!active) return;
      reconcile();
    },
    rebuild: reconcile,
    frame,
    setEnv,
    setOption(k, v) {
      opts[k] = v;
      if (k === 'sun') {
        sun.intensity = 4 * v;
        render();
      } else {
        if (k === 'hd' && v) {
          preloader.preload(Object.keys(HD_MATERIALS));
        }
        reconcile();
      }
    },
    orbitBy(deltaAzimuth, deltaPolar) {
      const offset = new THREE.Vector3().subVectors(camera.position, controls.target);
      const spherical = new THREE.Spherical().setFromVector3(offset);
      spherical.theta += deltaAzimuth;
      spherical.phi = Math.max(0.01, Math.min(Math.PI * 0.499, spherical.phi + deltaPolar));
      offset.setFromSpherical(spherical);
      camera.position.addVectors(controls.target, offset);
      controls.update();
      render();
    },
    panBy(deltaX, deltaY) {
      const vX = new THREE.Vector3();
      const vY = new THREE.Vector3();
      camera.matrix.extractBasis(vX, vY, new THREE.Vector3());
      const dist = Math.max(1, camera.position.distanceTo(controls.target));
      const factor = dist * 0.04;
      const pan = vX.multiplyScalar(deltaX * factor).add(vY.multiplyScalar(deltaY * factor));
      camera.position.add(pan);
      controls.target.add(pan);
      controls.update();
      render();
    },
    zoomBy(factor) {
      const offset = new THREE.Vector3().subVectors(camera.position, controls.target);
      offset.multiplyScalar(factor);
      camera.position.addVectors(controls.target, offset);
      controls.update();
      render();
    },
    /** Stand inside a room at eye height looking along its longest axis. */
    eyeLevel(roomId) {
      const state = getState();
      const room =
        state.rooms.find((r) => r.id === roomId) || state.rooms.find((r) => lv(r) === getLevel());
      if (!room) return false;
      const e = levelElevations(state)[lv(room)];
      const ir = interior(room);
      const long = ir.w >= ir.h;
      const cx = ir.x + ir.w / 2;
      const cy = ir.y + ir.h / 2;
      const px = long ? ir.x + 14 : cx;
      const pz = long ? cy : ir.y + 14;

      cameraMode = 'walk';
      walkHeight = DEFAULT_WALK_HEIGHT;
      controls.enabled = false;
      camera.fov = 70;
      camera.updateProjectionMatrix();
      camera.position.set(px * S, (e + walkHeight) * S, pz * S);

      const targetX = (long ? cx + 40 : cx) * S;
      const targetZ = (long ? cy : cy + 40) * S;

      const dirX = targetX - camera.position.x;
      const dirZ = targetZ - camera.position.z;
      yaw = Math.atan2(dirX, dirZ);
      pitch = 0;
      updateCameraRotation();

      const notifyHeight = callbacks.onWalkHeightChange || api?.onWalkHeightChange;
      notifyHeight?.(walkHeight);
      const notifyMode = callbacks.onCameraModeChange || api?.onCameraModeChange;
      notifyMode?.(cameraMode);

      render();
      return true;
    },
    resetCamera() {
      cameraMode = 'orbit';
      controls.enabled = true;
      camera.fov = 50;
      camera.updateProjectionMatrix();
      frame();
      const notifyMode = callbacks.onCameraModeChange || api?.onCameraModeChange;
      notifyMode?.(cameraMode);
    },
    /** Capture 'beauty' (what you see) or 'depth' (near = white, a ControlNet depth guide) as a PNG data URL. */
    capture(mode = 'beauty', width = 1024) {
      const r = canvas.getBoundingClientRect();
      const height = Math.round((width * r.height) / r.width);
      const prevSize = renderer.getSize(new THREE.Vector2());
      const prevPR = renderer.getPixelRatio();
      renderer.setPixelRatio(1);
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      const bg = scene.background;
      const env = scene.environment;
      const gnd = ground.visible;
      if (mode === 'depth') {
        const box = new THREE.Box3().setFromObject(world);
        const far = Math.min(
          30,
          Math.max(
            12,
            camera.position.distanceTo(box.getCenter(new THREE.Vector3())) +
              box.getSize(new THREE.Vector3()).length() * 0.25
          )
        );
        const nearOld = camera.near;
        const farOld = camera.far;
        scene.background = new THREE.Color('#000000');
        ground.visible = false;
        scene.overrideMaterial = new THREE.ShaderMaterial({
          uniforms: { uNear: { value: 0.5 }, uFar: { value: far } },
          vertexShader:
            'varying float vZ; void main(){ vec4 mv = modelViewMatrix * vec4(position, 1.0); vZ = -mv.z; gl_Position = projectionMatrix * mv; }',
          fragmentShader:
            'uniform float uNear; uniform float uFar; varying float vZ; void main(){ float d = clamp((vZ - uNear) / (uFar - uNear), 0.0, 1.0); gl_FragColor = vec4(vec3(1.0 - d), 1.0); }',
        });
        glassMat.visible = false;
        renderer.toneMapping = THREE.NoToneMapping;
        renderer.render(scene, camera);
        const url = canvas.toDataURL('image/png');
        scene.overrideMaterial = null;
        glassMat.visible = true;
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        camera.near = nearOld;
        camera.far = farOld;
        scene.background = bg;
        scene.environment = env;
        ground.visible = gnd;
        renderer.setPixelRatio(prevPR);
        renderer.setSize(prevSize.x, prevSize.y, false);
        camera.aspect = prevSize.x / prevSize.y;
        camera.updateProjectionMatrix();
        render();
        return url;
      }
      render();
      const url = canvas.toDataURL('image/png');
      renderer.setPixelRatio(prevPR);
      renderer.setSize(prevSize.x, prevSize.y, false);
      camera.aspect = prevSize.x / prevSize.y;
      camera.updateProjectionMatrix();
      render();
      return url;
    },
    destroy() {
      active = false;
      cancelAnimationFrame(raf);
      cachedHudParent = null;
      hudBadge = null;
      lastHudAttrText = null;
      if (typeof unsubscribe === 'function') {
        unsubscribe();
      }
    },
  };
  return api;
}
