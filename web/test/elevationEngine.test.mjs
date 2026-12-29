import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  ElevationGrid,
  normalizeElevationUnit,
  parseGoogleElevationJson,
  parseImageHeightmap,
  parseGeoTIFFWithFallback,
  parseElevationRaster,
  computeMarchingSquares,
  computeContoursAsync,
  serializeElevationGrid,
  deserializeElevationGrid,
  sanitizeSlopePercent,
  sanitizeSlopeDirection,
} from '../js/elevationEngine.js';
import { newState, serialize, deserialize } from '../js/model.js';
import { drawContours } from '../js/render.js';
import { createScene3D } from '../js/scene3d.js';

test('ElevationGrid initializes with default values and performs bilinear height interpolation', () => {
  const grid = new ElevationGrid({
    width: 2,
    height: 2,
    data: [0, 10, 20, 30],
    minElevation: 0,
    maxElevation: 30,
    contourInterval: 2.0,
  });

  assert.equal(grid.width, 2);
  assert.equal(grid.height, 2);
  assert.equal(grid.getElevationAt(0, 0), 0);
  assert.equal(grid.getElevationAt(1, 0), 10);
  assert.equal(grid.getElevationAt(0, 1), 20);
  assert.equal(grid.getElevationAt(1, 1), 30);
  assert.equal(grid.getElevationAt(0.5, 0.5), 15);
});

test('parseElevationRaster converts Google Elevation API responses into ElevationGrid', async () => {
  const sampleJson = {
    status: 'OK',
    results: [
      { elevation: 10.0, location: { lat: 37.7, lng: -122.4 } },
      { elevation: 15.0, location: { lat: 37.7, lng: -122.3 } },
      { elevation: 20.0, location: { lat: 37.6, lng: -122.4 } },
      { elevation: 25.0, location: { lat: 37.6, lng: -122.3 } },
    ],
  };

  const grid = await parseElevationRaster(JSON.stringify(sampleJson));

  assert.equal(grid.width, 2);
  assert.equal(grid.height, 2);
  assert.equal(grid.minElevation, 10.0);
  assert.equal(grid.maxElevation, 25.0);
  assert.equal(grid.data[0], 10.0);
  assert.equal(grid.data[3], 25.0);
  assert.deepEqual(grid.bounds, {
    minX: -122.4,
    maxX: -122.3,
    minY: 37.6,
    maxY: 37.7,
  });
});

test('parseElevationRaster supports longitude/latitude and x/y sample coordinates, identical points, missing locations, and options.bounds overrides', async () => {
  const altKeysGrid = await parseElevationRaster({
    status: 'OK',
    results: [
      { elevation: 5, location: { latitude: 0, longitude: 0 } },
      { elevation: 8, latitude: 10.5, longitude: 20.25 },
      { elevation: 12, location: { x: -5.5, y: -2.25 } },
      { elevation: 16, location: { lat: null, lng: -122.0 } },
    ],
  });
  assert.deepEqual(altKeysGrid.bounds, {
    minX: -5.5,
    maxX: 20.25,
    minY: -2.25,
    maxY: 10.5,
  });

  const noCoordsGrid = await parseElevationRaster({
    status: 'OK',
    results: [{ elevation: 10 }, { elevation: 20 }, { elevation: 30 }, { elevation: 40 }],
  });
  assert.deepEqual(noCoordsGrid.bounds, { minX: -600, maxX: 600, minY: -600, maxY: 600 });

  const numericResultsGrid = await parseElevationRaster({
    status: 'OK',
    results: [10, 20, 30, 40],
  });
  assert.deepEqual(numericResultsGrid.bounds, { minX: -600, maxX: 600, minY: -600, maxY: 600 });

  const identicalCoordsGrid = await parseElevationRaster({
    status: 'OK',
    results: [
      { elevation: 10, location: { lat: 37.75, lng: -122.45 } },
      { elevation: 15, location: { lat: 37.75, lng: -122.45 } },
      { elevation: 20, location: { lat: 37.75, lng: -122.45 } },
      { elevation: 25, location: { lat: 37.75, lng: -122.45 } },
    ],
  });
  assert.deepEqual(identicalCoordsGrid.bounds, {
    minX: -122.45,
    maxX: -122.45,
    minY: 37.75,
    maxY: 37.75,
  });
  assert.ok(Object.values(identicalCoordsGrid.bounds).every((v) => Number.isFinite(v)));

  const overrideBounds = { minX: -250, maxX: 250, minY: -150, maxY: 150 };
  const overriddenGrid = await parseElevationRaster(
    {
      status: 'OK',
      results: [
        { elevation: 10, location: { lat: 37.7, lng: -122.4 } },
        { elevation: 25, location: { lat: 37.6, lng: -122.3 } },
      ],
    },
    { bounds: overrideBounds }
  );
  assert.deepEqual(overriddenGrid.bounds, overrideBounds);
});

test('parseElevationRaster throws descriptive error on bad status or empty results', async () => {
  await assert.rejects(
    () => parseElevationRaster({ status: 'INVALID_REQUEST', results: [] }),
    /Google Maps Elevation API error status: INVALID_REQUEST/
  );

  await assert.rejects(
    () => parseElevationRaster({ status: 'OK', results: [] }),
    /No elevation results found in payload/
  );
});

test('parseElevationRaster extracts height values from ImageData', async () => {
  // 2x2 pixels RGBA buffer
  // Black (0), Mid Gray (128), Full White (255), Full White (255)
  const pixels = new Uint8ClampedArray([
    0, 0, 0, 255, 128, 128, 128, 255, 255, 255, 255, 255, 255, 255, 255, 255,
  ]);
  const imageData = { width: 2, height: 2, data: pixels };

  const grid = await parseElevationRaster(imageData, { minElevation: 0, maxElevation: 100 });

  assert.equal(grid.width, 2);
  assert.equal(grid.height, 2);
  assert.equal(Math.round(grid.data[0]), 0);
  assert.equal(Math.round(grid.data[1]), 50);
  assert.equal(Math.round(grid.data[2]), 100);
});

test('parseElevationRaster auto-routes JSON string and object inputs', async () => {
  const jsonInput = JSON.stringify({
    status: 'OK',
    results: [{ elevation: 5 }, { elevation: 10 }, { elevation: 15 }, { elevation: 20 }],
  });

  const grid = await parseElevationRaster(jsonInput);
  assert.ok(grid instanceof ElevationGrid);
  assert.equal(grid.minElevation, 5);
  assert.equal(grid.maxElevation, 20);
});

test('computeMarchingSquares computes topographic isolines with linear edge interpolation', () => {
  const grid = new ElevationGrid({
    width: 3,
    height: 3,
    data: [0, 5, 10, 0, 5, 10, 0, 5, 10],
    minElevation: 0,
    maxElevation: 10,
    contourInterval: 5.0,
    bounds: { minX: 0, maxX: 100, minY: 0, maxY: 100 },
  });

  const contours = computeMarchingSquares(grid);

  assert.ok(Array.isArray(contours));
  assert.ok(contours.length > 0);

  const level5 = contours.find((c) => c.elevation === 5);
  assert.ok(level5, 'Contour for elevation 5 should exist');
  assert.ok(level5.lines.length > 0);

  // Line segment x coordinates should be interpolated at x=50
  for (const line of level5.lines) {
    assert.equal(line.x1, 50);
    assert.equal(line.x2, 50);
  }
});

test('computeContoursAsync resolves asynchronously with contour levels', async () => {
  const grid = new ElevationGrid({
    width: 2,
    height: 2,
    data: [0, 10, 10, 20],
    minElevation: 0,
    maxElevation: 20,
    contourInterval: 5.0,
  });

  const contours = await computeContoursAsync(grid);
  assert.ok(Array.isArray(contours));
  assert.ok(contours.length > 0);
});

test('Plan state serializes and deserializes elevationGrid metadata maintaining persistence', () => {
  const state = newState();
  state.elevationGrid = new ElevationGrid({
    width: 2,
    height: 2,
    data: [1, 2, 3, 4],
    minElevation: 1,
    maxElevation: 4,
    contourInterval: 1.0,
  });

  const serialized = serialize(state);
  assert.ok(serialized.includes('"elevationGrid"'));

  const loaded = deserialize(serialized);
  assert.ok(loaded.elevationGrid instanceof ElevationGrid);
  assert.equal(loaded.elevationGrid.width, 2);
  assert.equal(loaded.elevationGrid.height, 2);
  assert.equal(loaded.elevationGrid.data[0], 1);
  assert.equal(loaded.elevationGrid.data[3], 4);
});

test('drawContours renders isolines and altitude labels to 2D canvas context', () => {
  const grid = new ElevationGrid({
    width: 2,
    height: 2,
    data: [0, 10, 10, 20],
    minElevation: 0,
    maxElevation: 20,
    contourInterval: 5.0,
  });
  const state = { elevationGrid: grid };
  const contours = computeMarchingSquares(grid);

  const calls = [];
  const mockCtx = {
    save: () => calls.push('save'),
    restore: () => calls.push('restore'),
    beginPath: () => calls.push('beginPath'),
    moveTo: (x, y) => calls.push(`moveTo(${x},${y})`),
    lineTo: (x, y) => calls.push(`lineTo(${x},${y})`),
    stroke: () => calls.push('stroke'),
    strokeText: (t, x, y) => calls.push(`strokeText(${t},${x},${y})`),
    fillText: (t, x, y) => calls.push(`fillText(${t},${x},${y})`),
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: '',
    textBaseline: '',
    globalAlpha: 1,
  };

  drawContours(mockCtx, state, { scale: 1 }, { contours });

  assert.ok(calls.includes('beginPath'));
  assert.ok(calls.includes('stroke'));
  assert.ok(calls.some((c) => c.startsWith('fillText')));
});

test('ElevationGrid.toJSON and deserializeElevationGrid roundtrip Grid instances', () => {
  const grid = new ElevationGrid({
    width: 2,
    height: 2,
    data: [5, 10, 15, 20],
    minElevation: 5,
    maxElevation: 20,
  });

  const serialized = grid.toJSON();
  assert.equal(serialized.width, 2);
  assert.deepEqual(serialized.data, [5, 10, 15, 20]);

  const deserialized = deserializeElevationGrid(serialized);
  assert.ok(deserialized instanceof ElevationGrid);
  assert.equal(deserialized.getElevationAt(0, 0), 5);
  assert.equal(deserialized.getElevationAt(1, 1), 20);
});

test('parseElevationRaster handles corrupt GeoTIFF buffer by falling back or throwing descriptive error', async () => {
  const dummyBuffer = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x00, 0x00, 0x00, 0x00]).buffer;
  await assert.rejects(
    () => parseElevationRaster(dummyBuffer),
    /Failed to decode GeoTIFF binary data or fallback image heightmap/
  );
});

function createSyntheticGeoTIFF({
  littleEndian = true,
  width = 2,
  height = 2,
  bitsPerSample = 8,
  sampleFormat = null,
  noData = null,
  noDataIncludeNull = true,
  noDataCountOverride = null,
  noDataOffsetOverride = null,
  pixelScale = null,
  tiepoint = null,
  transformation = null,
  pixelData = null,
} = {}) {
  const entries = [
    { tag: 256, type: 4, count: 1, val: width },
    { tag: 257, type: 4, count: 1, val: height },
    { tag: 258, type: 3, count: 1, val: bitsPerSample },
  ];
  if (sampleFormat !== null) {
    entries.push({ tag: 339, type: 3, count: 1, val: sampleFormat });
  }

  let noDataBytes = null;
  let noDataCount = 0;
  if (noData !== null) {
    const str = String(noData);
    const len = str.length + (noDataIncludeNull ? 1 : 0);
    noDataBytes = new Uint8Array(len);
    for (let i = 0; i < str.length; i++) {
      noDataBytes[i] = str.charCodeAt(i);
    }
    if (noDataIncludeNull) {
      noDataBytes[str.length] = 0;
    }
    noDataCount = noDataCountOverride ?? noDataBytes.length;
  }

  const extraEntries =
    (pixelScale ? 1 : 0) +
    (tiepoint ? 1 : 0) +
    (transformation ? 1 : 0) +
    (noDataBytes ? 1 : 0) +
    1; // StripOffsets

  let currentOffset = 8 + 2 + (entries.length + extraEntries) * 12 + 4;
  currentOffset = Math.ceil(currentOffset / 8) * 8;

  let pixelScaleOffset = 0;
  if (pixelScale) {
    entries.push({ tag: 33550, type: 12, count: pixelScale.length, val: currentOffset });
    pixelScaleOffset = currentOffset;
    currentOffset += pixelScale.length * 8;
  }

  let tiepointOffset = 0;
  if (tiepoint) {
    entries.push({ tag: 33922, type: 12, count: tiepoint.length, val: currentOffset });
    tiepointOffset = currentOffset;
    currentOffset += tiepoint.length * 8;
  }

  let transformationOffset = 0;
  if (transformation) {
    entries.push({ tag: 34264, type: 12, count: transformation.length, val: currentOffset });
    transformationOffset = currentOffset;
    currentOffset += transformation.length * 8;
  }

  let noDataOffset = 0;
  if (noDataBytes) {
    if (noDataCount <= 4 && noDataOffsetOverride === null) {
      entries.push({ tag: 42113, type: 2, count: noDataCount, val: 0, inlineBytes: noDataBytes });
    } else {
      noDataOffset = currentOffset;
      entries.push({
        tag: 42113,
        type: 2,
        count: noDataCount,
        val: noDataOffsetOverride ?? noDataOffset,
      });
      currentOffset += Math.ceil(noDataBytes.length / 8) * 8;
    }
  }

  const stripOffset = currentOffset;
  entries.push({ tag: 273, type: 4, count: 1, val: stripOffset });

  const bytesPerSample =
    bitsPerSample === 64 ? 8 : bitsPerSample === 32 ? 4 : bitsPerSample === 16 ? 2 : 1;
  const stripLength = width * height * bytesPerSample;
  const totalSize = stripOffset + stripLength;

  const buffer = new ArrayBuffer(totalSize);
  const view = new DataView(buffer);

  view.setUint16(0, littleEndian ? 0x4949 : 0x4d4d, false);
  view.setUint16(2, 42, littleEndian);
  view.setUint32(4, 8, littleEndian);

  entries.sort((a, b) => a.tag - b.tag);

  view.setUint16(8, entries.length, littleEndian);
  entries.forEach((e, idx) => {
    const entryOffset = 8 + 2 + idx * 12;
    view.setUint16(entryOffset, e.tag, littleEndian);
    view.setUint16(entryOffset + 2, e.type, littleEndian);
    view.setUint32(entryOffset + 4, e.count, littleEndian);
    if (e.inlineBytes) {
      for (let j = 0; j < Math.min(4, e.inlineBytes.length); j++) {
        view.setUint8(entryOffset + 8 + j, e.inlineBytes[j]);
      }
    } else {
      view.setUint32(entryOffset + 8, e.val, littleEndian);
    }
  });
  view.setUint32(8 + 2 + entries.length * 12, 0, littleEndian);

  if (pixelScale) {
    pixelScale.forEach((v, idx) => {
      view.setFloat64(pixelScaleOffset + idx * 8, v, littleEndian);
    });
  }
  if (tiepoint) {
    tiepoint.forEach((v, idx) => {
      view.setFloat64(tiepointOffset + idx * 8, v, littleEndian);
    });
  }
  if (transformation) {
    transformation.forEach((v, idx) => {
      view.setFloat64(transformationOffset + idx * 8, v, littleEndian);
    });
  }
  if (noDataBytes && noDataOffset > 0) {
    for (let i = 0; i < noDataBytes.length; i++) {
      view.setUint8(noDataOffset + i, noDataBytes[i]);
    }
  }

  const pixels = pixelData || new Uint8Array(width * height);
  for (let i = 0; i < pixels.length; i++) {
    if (bytesPerSample === 8) {
      view.setFloat64(stripOffset + i * 8, pixels[i], littleEndian);
    } else if (bytesPerSample === 4) {
      if (sampleFormat === 3 || pixels instanceof Float32Array || pixels instanceof Float64Array) {
        view.setFloat32(stripOffset + i * 4, pixels[i], littleEndian);
      } else if (sampleFormat === 2 || pixels instanceof Int32Array) {
        view.setInt32(stripOffset + i * 4, pixels[i], littleEndian);
      } else {
        view.setUint32(stripOffset + i * 4, pixels[i], littleEndian);
      }
    } else if (bytesPerSample === 2) {
      if (sampleFormat === 2 || pixels instanceof Int16Array) {
        view.setInt16(stripOffset + i * 2, pixels[i], littleEndian);
      } else {
        view.setUint16(stripOffset + i * 2, pixels[i], littleEndian);
      }
    } else if (sampleFormat === 2 || pixels instanceof Int8Array) {
      view.setInt8(stripOffset + i, pixels[i]);
    } else {
      view.setUint8(stripOffset + i, pixels[i]);
    }
  }

  return buffer;
}

test('parseElevationRaster extracts ModelPixelScaleTag and ModelTiepointTag to compute bounds', async () => {
  const buffer = createSyntheticGeoTIFF({
    littleEndian: true,
    width: 4,
    height: 4,
    pixelScale: [2.5, 5.0, 0.0],
    tiepoint: [0.0, 0.0, 0.0, 1000.0, 2000.0, 0.0],
    pixelData: new Uint8Array([
      0, 50, 100, 150, 50, 100, 150, 200, 100, 150, 200, 250, 150, 200, 250, 255,
    ]),
  });

  const grid = await parseElevationRaster(buffer, { minElevation: 0, maxElevation: 100 });
  assert.ok(grid instanceof ElevationGrid);
  assert.equal(grid.width, 4);
  assert.equal(grid.height, 4);
  assert.deepEqual(grid.bounds, {
    minX: 1000.0,
    maxX: 1010.0, // 1000 + 4 * 2.5
    minY: 1980.0, // 2000 - 4 * 5.0
    maxY: 2000.0,
  });
});

test('parseElevationRaster calculates GeoTIFF bounds correctly with non-zero tiepoint indices and Big-Endian encoding', async () => {
  const buffer = createSyntheticGeoTIFF({
    littleEndian: false, // "MM"
    width: 10,
    height: 5,
    pixelScale: [10.0, 20.0, 0.0],
    tiepoint: [2.0, 1.0, 0.0, 520.0, 1080.0, 0.0],
  });

  const grid = await parseElevationRaster(buffer);
  // xOrigin = 520 - 2 * 10 = 500
  // yOrigin = 1080 + 1 * 20 = 1100
  // minX = 500, maxX = 500 + 10 * 10 = 600
  // minY = 1100 - 5 * 20 = 1000, maxY = 1100
  assert.deepEqual(grid.bounds, {
    minX: 500.0,
    maxX: 600.0,
    minY: 1000.0,
    maxY: 1100.0,
  });
});

test('parseElevationRaster extracts ModelTransformationTag matrix when tiepoints are absent', async () => {
  const transformation = [
    2.0, 0.0, 0.0, 500.0, 0.0, -3.0, 0.0, 1500.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
  ];

  const buffer = createSyntheticGeoTIFF({
    littleEndian: true,
    width: 10,
    height: 10,
    transformation,
  });

  const grid = await parseElevationRaster(buffer);
  assert.deepEqual(grid.bounds, {
    minX: 500.0,
    maxX: 520.0,
    minY: 1470.0,
    maxY: 1500.0,
  });
});

test('options.bounds takes precedence over parsed GeoTIFF metadata when explicitly supplied', async () => {
  const buffer = createSyntheticGeoTIFF({
    littleEndian: true,
    width: 4,
    height: 4,
    pixelScale: [2.5, 5.0, 0.0],
    tiepoint: [0.0, 0.0, 0.0, 1000.0, 2000.0, 0.0],
  });

  const customBounds = { minX: -100, maxX: 100, minY: -100, maxY: 100 };
  const grid = await parseElevationRaster(buffer, { bounds: customBounds });
  assert.deepEqual(grid.bounds, customBounds);
});

test('parseElevationRaster falls back to default bounds when GeoTIFF georeferencing tags are absent', async () => {
  const buffer = createSyntheticGeoTIFF({
    littleEndian: true,
    width: 2,
    height: 2,
  });

  const grid = await parseElevationRaster(buffer);
  assert.deepEqual(grid.bounds, { minX: -600, maxX: 600, minY: -600, maxY: 600 });
});

test('parseGeoTIFFWithFallback reads each raster sample once with bounded IFD work', async (t) => {
test('parseElevationRaster performs GeoTIFF IFD parsing in under 5 milliseconds', async () => {
  const buffer = createSyntheticGeoTIFF({
    littleEndian: true,
    width: 100,
    height: 100,
    pixelScale: [1.0, 1.0, 0.0],
    tiepoint: [0.0, 0.0, 0.0, 0.0, 100.0, 0.0],
  });

  // Count work rather than elapsed time: parallel CI can deschedule a fast
  // parser for longer than 5 ms without any algorithmic regression.
  const sampleReads = t.mock.method(DataView.prototype, 'getUint8');
  const tagReads = t.mock.method(DataView.prototype, 'getUint16');
  const grid = await parseGeoTIFFWithFallback(buffer);
  assert.equal(grid.width, 100);
  assert.equal(grid.height, 100);
  assert.equal(grid.data.length, 10000);
  assert.equal(sampleReads.mock.callCount(), 10000);
  assert.ok(tagReads.mock.callCount() < 100, 'IFD work must be independent of raster area');
  assert.deepEqual(grid.bounds, { minX: 0, maxX: 100, minY: 0, maxY: 100 });
  const start = performance.now();
  await parseElevationRaster(buffer);
  const duration = performance.now() - start;

  assert.ok(duration < 5.0, `Parsing took ${duration.toFixed(3)}ms, expected < 5ms`);
});

test('ElevationGrid stores targetSlopePercent and slopeDirectionDeg properties and persists via JSON', () => {
  const defaultGrid = new ElevationGrid({ width: 3, height: 3 });
  assert.equal(defaultGrid.targetSlopePercent, 0);
  assert.equal(defaultGrid.slopeDirectionDeg, 0);

  const gradedGrid = new ElevationGrid({
    width: 3,
    height: 3,
    targetSlopePercent: 5,
    slopeDirectionDeg: 270,
  });
  assert.equal(gradedGrid.targetSlopePercent, 5);
  assert.equal(gradedGrid.slopeDirectionDeg, 270);

  const json = gradedGrid.toJSON();
  assert.equal(json.targetSlopePercent, 5);
  assert.equal(json.slopeDirectionDeg, 270);

  const serialized = serializeElevationGrid(gradedGrid);
  assert.equal(serialized.targetSlopePercent, 5);
  assert.equal(serialized.slopeDirectionDeg, 270);

  const restored = deserializeElevationGrid(serialized);
  assert.equal(restored.targetSlopePercent, 5);
  assert.equal(restored.slopeDirectionDeg, 270);
});

test('applyGradedSlope computes accurate directional height offsets across 0°, 90°, 180°, and 270° bearings at 2% and 5% grades', () => {
  const bounds = { minX: -50, maxX: 50, minY: -50, maxY: 50 }; // 100 x 100 site

  // 0° (North, -Y): 2% grade over 100 units -> North (v=0) = +1.0, Center = 0, South (v=1) = -1.0
  const gridNorth = new ElevationGrid({
    width: 3,
    height: 3,
    data: new Float32Array(9).fill(0),
    bounds,
  });
  gridNorth.applyGradedSlope({ slopePercent: 2, directionDegrees: 0, originElevation: 10 });
  assert.ok(Math.abs(gridNorth.getElevationAt(0.5, 0) - 11.0) < 1e-5);
  assert.ok(Math.abs(gridNorth.getElevationAt(0.5, 0.5) - 10.0) < 1e-5);
  assert.ok(Math.abs(gridNorth.getElevationAt(0.5, 1) - 9.0) < 1e-5);
  // Perpendicular axis (East-West along midline) remains level at 10.0
  assert.ok(Math.abs(gridNorth.getElevationAt(0, 0.5) - 10.0) < 1e-5);
  assert.ok(Math.abs(gridNorth.getElevationAt(1, 0.5) - 10.0) < 1e-5);
  assert.ok(Math.abs(gridNorth.minElevation - 9.0) < 1e-5);
  assert.ok(Math.abs(gridNorth.maxElevation - 11.0) < 1e-5);

  // 90° (East, +X): 5% grade over 100 units -> East (u=1) = +2.5, Center = 0, West (u=0) = -2.5
  const gridEast = new ElevationGrid({
    width: 3,
    height: 3,
    data: new Float32Array(9).fill(0),
    bounds,
  });
  gridEast.applyGradedSlope({ slopePercent: 5, directionDegrees: 90, originElevation: 0 });
  assert.ok(Math.abs(gridEast.getElevationAt(1, 0.5) - 2.5) < 1e-5);
  assert.ok(Math.abs(gridEast.getElevationAt(0.5, 0.5) - 0.0) < 1e-5);
  assert.ok(Math.abs(gridEast.getElevationAt(0, 0.5) - -2.5) < 1e-5);
  assert.ok(Math.abs(gridEast.getElevationAt(0.5, 0) - 0.0) < 1e-5);
  assert.ok(Math.abs(gridEast.getElevationAt(0.5, 1) - 0.0) < 1e-5);

  // 180° (South, +Y): 5% grade over 100 units -> South (v=1) = +2.5, North (v=0) = -2.5
  const gridSouth = new ElevationGrid({
    width: 3,
    height: 3,
    data: new Float32Array(9).fill(0),
    bounds,
  });
  gridSouth.applyGradedSlope({ slopePercent: 5, directionDegrees: 180, originElevation: 0 });
  assert.ok(Math.abs(gridSouth.getElevationAt(0.5, 1) - 2.5) < 1e-5);
  assert.ok(Math.abs(gridSouth.getElevationAt(0.5, 0.5) - 0.0) < 1e-5);
  assert.ok(Math.abs(gridSouth.getElevationAt(0.5, 0) - -2.5) < 1e-5);

  // 270° (West, -X): 2% grade over 100 units -> West (u=0) = +1.0, East (u=1) = -1.0
  const gridWest = new ElevationGrid({
    width: 3,
    height: 3,
    data: new Float32Array(9).fill(0),
    bounds,
  });
  gridWest.applyGradedSlope({ slopePercent: 2, directionDegrees: 270, originElevation: 5 });
  assert.ok(Math.abs(gridWest.getElevationAt(0, 0.5) - 6.0) < 1e-5);
  assert.ok(Math.abs(gridWest.getElevationAt(0.5, 0.5) - 5.0) < 1e-5);
  assert.ok(Math.abs(gridWest.getElevationAt(1, 0.5) - 4.0) < 1e-5);
});

test('applyGradedSlope validates against negative percentages, extreme >100% values, and cleared inputs', () => {
  assert.equal(sanitizeSlopePercent(-15), 0);
  assert.equal(sanitizeSlopePercent('-0.5'), 0);
  assert.equal(sanitizeSlopePercent(150), 100);
  assert.equal(sanitizeSlopePercent('250'), 100);
  assert.equal(sanitizeSlopePercent(Infinity), 100);
  assert.equal(sanitizeSlopePercent(-Infinity), 0);
  assert.equal(sanitizeSlopePercent(''), 0);
  assert.equal(sanitizeSlopePercent('   '), 0);
  assert.equal(sanitizeSlopePercent(null), 0);
  assert.equal(sanitizeSlopePercent(undefined), 0);
  assert.equal(sanitizeSlopePercent(NaN), 0);
  assert.equal(sanitizeSlopePercent('invalid'), 0);

  assert.equal(sanitizeSlopeDirection(''), 0);
  assert.equal(sanitizeSlopeDirection(-90), 270);
  assert.equal(sanitizeSlopeDirection(360), 0);
  assert.equal(sanitizeSlopeDirection(450), 90);

  const bounds = { minX: -50, maxX: 50, minY: -50, maxY: 50 };
  const grid = new ElevationGrid({
    width: 3,
    height: 3,
    data: new Float32Array(9).fill(10),
    bounds,
  });

  // Negative percentage clamps to 0%
  grid.applyGradedSlope({ slopePercent: -20, directionDegrees: 90 });
  assert.equal(grid.targetSlopePercent, 0);
  assert.ok(Math.abs(grid.getElevationAt(1, 0.5) - 10) < 1e-5);

  // Extreme percentage (>100%) clamps to 100% (rise = 50 on +X side, -50 on -X side)
  grid.applyGradedSlope({ slopePercent: 250, directionDegrees: 90 });
  assert.equal(grid.targetSlopePercent, 100);
  assert.ok(Math.abs(grid.getElevationAt(1, 0.5) - 60) < 1e-5);
  assert.ok(Math.abs(grid.getElevationAt(0, 0.5) - -40) < 1e-5);

  // Re-applying same slope is idempotent (no compounding)
  grid.applyGradedSlope({ slopePercent: 100, directionDegrees: 90 });
  assert.ok(Math.abs(grid.getElevationAt(1, 0.5) - 60) < 1e-5);

  // Clearing input ('') falls back to 0% grade and restores original flat 10m terrain
  grid.applyGradedSlope({ slopePercent: '', directionDegrees: '' });
  assert.equal(grid.targetSlopePercent, 0);
  assert.equal(grid.slopeDirectionDeg, 0);
  assert.ok(Math.abs(grid.getElevationAt(1, 0.5) - 10) < 1e-5);
  assert.ok(Math.abs(grid.getElevationAt(0, 0.5) - 10) < 1e-5);
});

test('applyGradedSlope remains fully compatible with computeContoursAsync and executeFoundationCut', async () => {
  const grid = new ElevationGrid({
    width: 11,
    height: 11,
    data: new Float32Array(121).fill(10),
    bounds: { minX: -50, maxX: 50, minY: -50, maxY: 50 },
    contourInterval: 1.0,
  });

  // Apply 5% slope East: elevations span [7.5 .. 12.5]
  grid.applyGradedSlope({ slopePercent: 5, directionDegrees: 90 });
  const contours = await computeContoursAsync(grid);
  assert.ok(contours.length >= 5, 'Should generate isolines across graded slope levels');

  // Execute CSG foundation pad cut at center down to 9.0
  const pad = [
    { x: -20, y: -20 },
    { x: 20, y: -20 },
    { x: 20, y: 20 },
    { x: -20, y: 20 },
  ];
  const cutResult = grid.executeFoundationCut(pad, 9.0);
  assert.ok(cutResult.mesh.vertices.length > 0);
  assert.ok(Math.abs(grid.getElevationAt(0.5, 0.5) - 9.0) < 1e-5);
  // Upslope East edge outside pad remains at ~12.5
  assert.ok(Math.abs(grid.getElevationAt(1, 0.5) - 12.5) < 1e-5);
});

test('index.html #dlg-elevation exposes accessible slope grade and bearing inputs wired in app.js', () => {
  const htmlContent = readFileSync(resolve('index.html'), 'utf8');
  const appJsContent = readFileSync(resolve('js/app.js'), 'utf8');

  assert.match(
    htmlContent,
    /<label for="elevation-slope-percent">[^<]+<\/label>\s*<input id="elevation-slope-percent" type="number" min="0" max="100"/
  );
  assert.match(
    htmlContent,
    /<label for="elevation-slope-direction">[^<]+<\/label>\s*<input id="elevation-slope-direction" type="number" min="0" max="360"/
  );
  assert.match(appJsContent, /applyGradedSlope\(/);
});

test('ElevationGrid initializes elevationUnit to m by default, accepts ft, and falls back on unrecognized strings', () => {
  const defaultGrid = new ElevationGrid({ width: 2, height: 2, data: [0, 1, 2, 3] });
  assert.equal(defaultGrid.elevationUnit, 'm');

  const feetGrid = new ElevationGrid({
    width: 2,
    height: 2,
    data: [0, 10, 20, 30],
    elevationUnit: 'ft',
  });
  assert.equal(feetGrid.elevationUnit, 'ft');

  const unitAliasGrid = new ElevationGrid({
    width: 2,
    height: 2,
    data: [0, 10, 20, 30],
    unit: 'ft',
  });
  assert.equal(unitAliasGrid.elevationUnit, 'ft');

  const unknownUnitGrid = new ElevationGrid({
    width: 2,
    height: 2,
    data: [0, 1, 2, 3],
    elevationUnit: 'furlongs',
  });
  assert.equal(unknownUnitGrid.elevationUnit, 'm');
  assert.equal(normalizeElevationUnit(null), 'm');
  assert.equal(normalizeElevationUnit(''), 'm');
  assert.equal(normalizeElevationUnit('FT'), 'ft');
});

test('ElevationGrid serialization and deserialization roundtrip elevationUnit and preserve legacy defaults', () => {
  const ftGrid = new ElevationGrid({
    width: 2,
    height: 2,
    data: [10, 20, 30, 40],
    minElevation: 10,
    maxElevation: 40,
    elevationUnit: 'ft',
  });

  const jsonObj = ftGrid.toJSON();
  assert.equal(jsonObj.elevationUnit, 'ft');

  const serialized = serializeElevationGrid(ftGrid);
  assert.equal(serialized.elevationUnit, 'ft');

  const restored = deserializeElevationGrid(serialized);
  assert.equal(restored.elevationUnit, 'ft');

  // Full plan state roundtrip
  const state = newState();
  state.elevationGrid = ftGrid;
  const loadedState = deserialize(serialize(state));
  assert.equal(loadedState.elevationGrid.elevationUnit, 'ft');

  // Legacy payload without elevationUnit defaults safely to 'm'
  const legacyPayload = {
    width: 2,
    height: 2,
    data: [1, 2, 3, 4],
    minElevation: 1,
    maxElevation: 4,
    contourInterval: 1.0,
    verticalScale: 1.0,
  };
  const legacyGrid = deserializeElevationGrid(legacyPayload);
  assert.equal(legacyGrid.elevationUnit, 'm');

  // Corrupted/unknown unit in serialized payload defaults safely to 'm'
  const unknownPayload = { ...legacyPayload, elevationUnit: 'cubits' };
  assert.equal(deserializeElevationGrid(unknownPayload).elevationUnit, 'm');
});

test('Raster parsers pass through options.elevationUnit and options.unit while defaulting Google API to m', async () => {
  const googlePayload = {
    status: 'OK',
    results: [{ elevation: 10 }, { elevation: 20 }, { elevation: 30 }, { elevation: 40 }],
  };

  // Default Google API import -> 'm'
  const googleDefault = parseGoogleElevationJson(googlePayload);
  assert.equal(googleDefault.elevationUnit, 'm');

  // Explicit override on Google API import
  const googleFeet = parseGoogleElevationJson(googlePayload, { elevationUnit: 'ft' });
  assert.equal(googleFeet.elevationUnit, 'ft');

  const googleUnitAlias = await parseElevationRaster(JSON.stringify(googlePayload), { unit: 'ft' });
  assert.equal(googleUnitAlias.elevationUnit, 'ft');

  // Image heightmap parser
  const pixels = new Uint8ClampedArray(16).fill(128);
  const imageData = { width: 2, height: 2, data: pixels };
  assert.equal(parseImageHeightmap(imageData).elevationUnit, 'm');
  assert.equal(parseImageHeightmap(imageData, { elevationUnit: 'ft' }).elevationUnit, 'ft');
  assert.equal((await parseElevationRaster(imageData, { unit: 'ft' })).elevationUnit, 'ft');

  // GeoTIFF parser
  const tiffBuf = createSyntheticGeoTIFF({ width: 2, height: 2 });
  assert.equal((await parseGeoTIFFWithFallback(tiffBuf)).elevationUnit, 'm');
  assert.equal(
    (await parseGeoTIFFWithFallback(tiffBuf, { elevationUnit: 'ft' })).elevationUnit,
    'ft'
  );
  assert.equal((await parseElevationRaster(tiffBuf, { unit: 'ft' })).elevationUnit, 'ft');
  assert.equal(
    (await parseElevationRaster(tiffBuf, { elevationUnit: 'invalid_unit' })).elevationUnit,
    'm'
  );
});

test('drawContours formats 2D contour altitude labels according to grid.elevationUnit', () => {
  const collectLabels = (elevationUnit) => {
    const grid = new ElevationGrid({
      width: 2,
      height: 2,
      data: [0, 10, 10, 20],
      minElevation: 0,
      maxElevation: 20,
      contourInterval: 10.0,
      elevationUnit,
    });
    if (elevationUnit === 'corrupt_after_init') {
      grid.elevationUnit = 'corrupt_after_init';
    }
    const contours = computeMarchingSquares(grid);
    const labels = [];
    const mockCtx = {
      save: () => {},
      restore: () => {},
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      stroke: () => {},
      strokeText: () => {},
      fillText: (t) => labels.push(t),
    };
    drawContours(mockCtx, { elevationGrid: grid }, { scale: 1 }, { contours });
    return labels;
  };

  assert.ok(collectLabels('m').includes('10.0m'));
  assert.ok(collectLabels('ft').includes('10.0ft'));
  assert.ok(collectLabels('corrupt_after_init').includes('10.0m'));
});

test('3D terrain mesh scales heights by 3.28084 for meters, 1.0 for feet, and updates dynamically on unit switch', () => {
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevRO = globalThis.ResizeObserver;

  globalThis.cancelAnimationFrame = () => {};
  globalThis.requestAnimationFrame = () => 1;

  const baseCtx = {
    canvas: { width: 400, height: 300 },
    getParameter: () => 'WebGL 2.0 (OpenGL ES 3.0 Chromium)',
    getExtension: () => null,
    getShaderPrecisionFormat: () => ({ precision: 1, rangeMin: 1, rangeMax: 1 }),
    checkFramebufferStatus: () => 36053,
    createFramebuffer: () => ({ id: 1 }),
    createRenderbuffer: () => ({ id: 2 }),
    createTexture: () => ({ id: 3 }),
    createBuffer: () => ({ id: 4 }),
    createProgram: () => ({ id: 5 }),
    createShader: () => ({ id: 6 }),
    createVertexArray: () => ({ id: 7 }),
    TRIANGLES: 4,
  };
  const mockCtx = new Proxy(baseCtx, {
    get(target, prop) {
      return prop in target ? target[prop] : () => {};
    },
  });
  const mock2d = {
    fillRect: () => {},
    beginPath: () => {},
    moveTo: () => {},
    lineTo: () => {},
    stroke: () => {},
    arc: () => {},
    fill: () => {},
    scale: () => {},
    save: () => {},
    restore: () => {},
    setTransform: () => {},
    drawImage: () => {},
    translate: () => {},
    strokeRect: () => {},
    createLinearGradient: () => ({ addColorStop: () => {} }),
  };
  const mockDoc = {
    addEventListener: () => {},
    removeEventListener: () => {},
    createElement: () => ({ width: 64, height: 64, getContext: () => mock2d }),
  };
  const mockCanvas = {
    width: 400,
    height: 300,
    ownerDocument: mockDoc,
    getRootNode: () => mockDoc,
    getBoundingClientRect: () => ({ width: 400, height: 300, left: 0, top: 0 }),
    addEventListener: () => {},
    removeEventListener: () => {},
    style: {},
    getContext: (type) => (type === '2d' ? mock2d : mockCtx),
  };

  globalThis.window = { devicePixelRatio: 1 };
  globalThis.document = mockDoc;
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };

  try {
    const state = newState();
    state.elevationGrid = new ElevationGrid({
      width: 2,
      height: 2,
      data: [10, 10, 10, 10],
      minElevation: 10,
      maxElevation: 10,
      verticalScale: 1.5,
      elevationUnit: 'm',
    });
    const originalDataRef = state.elevationGrid.data;

    const api = createScene3D(
      mockCanvas,
      () => state,
      () => 0
    );
    api.show();

    const ground = api.scene.children.find((ch) => ch.userData && ch.userData.isGridTerrain);
    assert.ok(ground, '3D ground terrain mesh should exist');

    const zMeters = ground.geometry.attributes.position.getZ(0);
    assert.ok(
      Math.abs(zMeters - 10 * 1.5 * 3.28084) < 1e-3,
      `Expected meter-scaled vertex Z (~${(10 * 1.5 * 3.28084).toFixed(4)}), got ${zMeters}`
    );

    // Switch unit to feet in place without re-parsing raster buffer
    state.elevationGrid.elevationUnit = 'ft';
    api.update();

    const zFeet = ground.geometry.attributes.position.getZ(0);
    assert.ok(
      Math.abs(zFeet - 10 * 1.5) < 1e-3,
      `Expected feet-scaled vertex Z (15.0), got ${zFeet}`
    );
    assert.strictEqual(
      state.elevationGrid.data,
      originalDataRef,
      'Raw Float32Array raster buffer should remain untouched on unit switch'
    );

    api.destroy();
  } finally {
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.ResizeObserver = prevRO;
  }
});

test('Terrain dialog (#dlg-elevation) exposes accessible #elevation-unit selector wired in app.js', () => {
  const html = readFileSync(resolve('index.html'), 'utf8');
  const appJs = readFileSync(resolve('js/app.js'), 'utf8');

  assert.match(
    html,
    /<label for="elevation-unit">Elevation Unit<\/label>\s*<select id="elevation-unit">/
  );
  assert.match(html, /<option value="m"[^>]*>Meters \(m\)<\/option>/);
  assert.match(html, /<option value="ft"[^>]*>Feet \(ft\)<\/option>/);
  assert.ok(appJs.includes('doc.elevationGrid.elevationUnit = unit;'));
});

test('parseGeoTIFFWithFallback parses GDAL_NODATA tag 42113 for uint16 65535 sentinels and prevents runaway isoline loops', async () => {
  const buffer = createSyntheticGeoTIFF({
    littleEndian: true,
    width: 3,
    height: 3,
    bitsPerSample: 16,
    noData: '65535',
    pixelData: new Uint16Array([100, 105, 110, 102, 65535, 108, 65535, 106, 112]),
  });

  const grid = await parseGeoTIFFWithFallback(buffer, {
    minElevation: 0,
    maxElevation: 65535,
    contourInterval: 2.0,
  });

  assert.equal(grid.minElevation, 100);
  assert.equal(grid.maxElevation, 112);
  // Void pixels (indices 4 and 6) are substituted with baseline minElevation (100)
  assert.equal(grid.data[4], 100);
  assert.equal(grid.data[6], 100);

  const contours = computeMarchingSquares(grid);
  assert.ok(contours.length > 0 && contours.length <= 7);
  assert.ok(contours.every((c) => c.elevation >= 100 && c.elevation <= 112));
});

test('parseGeoTIFFWithFallback filters -9999 GDAL_NODATA sentinels in signed Int16 and Float32 rasters', async () => {
  const int16Buffer = createSyntheticGeoTIFF({
    littleEndian: true,
    width: 3,
    height: 2,
    bitsPerSample: 16,
    sampleFormat: 2,
    noData: '-9999',
    pixelData: new Int16Array([240, 245, -9999, 242, 250, -9999]),
  });

  const int16Grid = await parseGeoTIFFWithFallback(int16Buffer, { contourInterval: 2.0 });
  assert.equal(int16Grid.minElevation, 240);
  assert.equal(int16Grid.maxElevation, 250);
  assert.equal(int16Grid.data[2], 240);
  assert.equal(int16Grid.data[5], 240);

  const int16Contours = computeMarchingSquares(int16Grid);
  assert.ok(int16Contours.length > 0 && int16Contours.length <= 6);
  assert.ok(int16Contours.every((c) => c.elevation >= 240 && c.elevation <= 250));

  const float32Buffer = createSyntheticGeoTIFF({
    littleEndian: false,
    width: 2,
    height: 2,
    bitsPerSample: 32,
    sampleFormat: 3,
    noData: '-9999.0',
    pixelData: new Float32Array([15.5, -9999.0, 18.5, 21.5]),
  });

  const float32Grid = await parseGeoTIFFWithFallback(float32Buffer, { contourInterval: 1.0 });
  assert.equal(float32Grid.minElevation, 15.5);
  assert.equal(float32Grid.maxElevation, 21.5);
  assert.equal(float32Grid.data[1], 15.5);

  const floatContours = computeMarchingSquares(float32Grid);
  assert.ok(floatContours.length <= 6);
});

test('parseGeoTIFFWithFallback decodes inline (<= 4 byte) ASCII tag 42113 entries', async () => {
  // 4-byte inline ASCII ("255\0", count = 4)
  const inline4Buffer = createSyntheticGeoTIFF({
    littleEndian: true,
    width: 2,
    height: 2,
    bitsPerSample: 8,
    noData: '255',
    noDataIncludeNull: true,
    pixelData: new Uint8Array([51, 102, 153, 255]),
  });

  const grid4 = await parseGeoTIFFWithFallback(inline4Buffer, {
    minElevation: 0,
    maxElevation: 100,
  });
  assert.equal(Math.round(grid4.minElevation), 20);
  assert.equal(Math.round(grid4.maxElevation), 60);
  assert.equal(Math.round(grid4.data[3]), 20);

  // 3-byte inline ASCII ("-9\0", count = 3) in Big-Endian signed raster
  const inline3Buffer = createSyntheticGeoTIFF({
    littleEndian: false,
    width: 2,
    height: 2,
    bitsPerSample: 16,
    sampleFormat: 2,
    noData: '-9',
    noDataIncludeNull: true,
    pixelData: new Int16Array([-9, 12, 16, 20]),
  });

  const grid3 = await parseGeoTIFFWithFallback(inline3Buffer);
  assert.equal(grid3.minElevation, 12);
  assert.equal(grid3.maxElevation, 20);
  assert.equal(grid3.data[0], 12);
});

test('parseGeoTIFFWithFallback supports options.noDataValue, options.noDataReplacement, and options.filterStandardSentinels', async () => {
  const buffer = createSyntheticGeoTIFF({
    littleEndian: true,
    width: 2,
    height: 2,
    bitsPerSample: 16,
    noData: '65535',
    pixelData: new Uint16Array([1000, 2000, 9999, 65535]),
  });

  // Override tag 42113 via options.noDataValue and customize replacement via options.noDataReplacement
  const overriddenGrid = await parseGeoTIFFWithFallback(buffer, {
    minElevation: 0,
    maxElevation: 65535,
    noDataValue: 9999,
    noDataReplacement: 500,
  });
  assert.equal(overriddenGrid.minElevation, 1000);
  assert.equal(overriddenGrid.maxElevation, 65535);
  assert.equal(overriddenGrid.data[2], 500);

  // Standard uint16 sentinel filtering when tag 42113 is absent
  const untaggedBuffer = createSyntheticGeoTIFF({
    littleEndian: true,
    width: 2,
    height: 2,
    bitsPerSample: 16,
    pixelData: new Uint16Array([500, 1000, 1500, 65535]),
  });
  const sentinelGrid = await parseGeoTIFFWithFallback(untaggedBuffer, {
    minElevation: 0,
    maxElevation: 65535,
    filterStandardSentinels: true,
  });
  assert.equal(sentinelGrid.minElevation, 500);
  assert.equal(sentinelGrid.maxElevation, 1500);
  assert.equal(sentinelGrid.data[3], 500);
});

test('parseGeoTIFFWithFallback handles all-NoData rasters and corrupt tag 42113 strings gracefully', async () => {
  // All pixels match GDAL_NODATA -> falls back to default elevation range [0, 10]
  const allVoidBuffer = createSyntheticGeoTIFF({
    littleEndian: true,
    width: 2,
    height: 2,
    bitsPerSample: 16,
    sampleFormat: 2,
    noData: '-9999',
    pixelData: new Int16Array([-9999, -9999, -9999, -9999]),
  });

  const allVoidGrid = await parseGeoTIFFWithFallback(allVoidBuffer);
  assert.equal(allVoidGrid.minElevation, 0);
  assert.equal(allVoidGrid.maxElevation, 10);
  assert.deepEqual(Array.from(allVoidGrid.data), [0, 0, 0, 0]);
  assert.deepEqual(computeMarchingSquares(allVoidGrid), []);

  // Corrupt non-numeric ASCII string in tag 42113 -> ignored without failing decode
  const corruptTagBuffer = createSyntheticGeoTIFF({
    littleEndian: true,
    width: 2,
    height: 2,
    bitsPerSample: 8,
    noData: 'NOT_A_NUMBER',
    pixelData: new Uint8Array([0, 51, 102, 255]),
  });

  const corruptTagGrid = await parseGeoTIFFWithFallback(corruptTagBuffer, {
    minElevation: 0,
    maxElevation: 100,
  });
  assert.equal(Math.round(corruptTagGrid.minElevation), 0);
  assert.equal(Math.round(corruptTagGrid.maxElevation), 100);

  // Corrupt out-of-bounds ASCII offset in tag 42113 -> ignored safely
  const badOffsetBuffer = createSyntheticGeoTIFF({
    littleEndian: true,
    width: 2,
    height: 2,
    bitsPerSample: 8,
    noData: '-99999',
    noDataOffsetOverride: 999999,
    pixelData: new Uint8Array([0, 128, 255, 255]),
  });
  const badOffsetGrid = await parseGeoTIFFWithFallback(badOffsetBuffer, {
    minElevation: 0,
    maxElevation: 100,
  });
  assert.equal(Math.round(badOffsetGrid.minElevation), 0);
  assert.equal(Math.round(badOffsetGrid.maxElevation), 100);
});

function referenceMultiPassMarchingSquares(grid, intervalOverride = null) {
  if (!grid || !grid.data || grid.width < 2 || grid.height < 2) return [];
  const lookup = [
    [],
    [[3, 2]],
    [[2, 1]],
    [[3, 1]],
    [[1, 0]],
    [
      [3, 0],
      [2, 1],
    ],
    [[2, 0]],
    [[3, 0]],
    [[0, 3]],
    [[0, 2]],
    [
      [0, 1],
      [3, 2],
    ],
    [[0, 1]],
    [[1, 3]],
    [[1, 2]],
    [[2, 3]],
    [],
  ];
  const edgePt = (x, y, edge, v0, v1, v2, v3, z, width, height, bounds) => {
    let cx1 = x,
      cy1 = y,
      cx2 = x,
      cy2 = y,
      val1 = v0,
      val2 = v1;
    if (edge === 0) {
      cx2 = x + 1;
      val2 = v1;
    } else if (edge === 1) {
      cx1 = x + 1;
      cx2 = x + 1;
      cy2 = y + 1;
      val1 = v1;
      val2 = v2;
    } else if (edge === 2) {
      cy1 = y + 1;
      cx2 = x + 1;
      cy2 = y + 1;
      val1 = v3;
      val2 = v2;
    } else if (edge === 3) {
      cy2 = y + 1;
      val1 = v0;
      val2 = v3;
    }
    let t = 0.5;
    if (Math.abs(val2 - val1) > 1e-6) {
      t = Math.max(0, Math.min(1, (z - val1) / (val2 - val1)));
    }
    const gx = cx1 + t * (cx2 - cx1);
    const gy = cy1 + t * (cy2 - cy1);
    return {
      x: bounds.minX + (gx / (width - 1)) * (bounds.maxX - bounds.minX),
      y: bounds.minY + (gy / (height - 1)) * (bounds.maxY - bounds.minY),
    };
  };

  const interval = intervalOverride || grid.contourInterval || 1.0;
  const startLevel = Math.ceil(grid.minElevation / interval) * interval;
  const levels = [];
  for (let z = startLevel; z <= grid.maxElevation; z += interval) {
    levels.push(Number(z.toFixed(2)));
  }
  const { width, height, data, bounds } = grid;
  const contours = [];
  for (const z of levels) {
    const lines = [];
    for (let y = 0; y < height - 1; y++) {
      for (let x = 0; x < width - 1; x++) {
        const v0 = data[y * width + x];
        const v1 = data[y * width + x + 1];
        const v2 = data[(y + 1) * width + x + 1];
        const v3 = data[(y + 1) * width + x];
        let idx = 0;
        if (v0 >= z) idx |= 8;
        if (v1 >= z) idx |= 4;
        if (v2 >= z) idx |= 2;
        if (v3 >= z) idx |= 1;
        if (idx === 0 || idx === 15) continue;
        for (const [eA, eB] of lookup[idx]) {
          const pA = edgePt(x, y, eA, v0, v1, v2, v3, z, width, height, bounds);
          const pB = edgePt(x, y, eB, v0, v1, v2, v3, z, width, height, bounds);
          lines.push({ x1: pA.x, y1: pA.y, x2: pB.x, y2: pB.y });
        }
      }
    }
    if (lines.length > 0) contours.push({ elevation: z, lines });
  }
  return contours;
}

test('computeMarchingSquares returns empty array for flat grids even when elevation equals a contour level', () => {
  const flatGrid = new ElevationGrid({
    width: 6,
    height: 6,
    data: new Float32Array(36).fill(5.0),
    minElevation: 0,
    maxElevation: 10,
    contourInterval: 5.0,
  });

  assert.deepEqual(computeMarchingSquares(flatGrid), []);

  const exactFlatGrid = new ElevationGrid({
    width: 4,
    height: 4,
    data: new Float32Array(16).fill(4.0),
    minElevation: 4.0,
    maxElevation: 4.0,
    contourInterval: 1.0,
  });

  assert.deepEqual(computeMarchingSquares(exactFlatGrid), []);
});

test('computeMarchingSquares buckets cells spanning multiple contour intervals accurately', () => {
  const cliffGrid = new ElevationGrid({
    width: 2,
    height: 2,
    data: [0, 25, 0, 25],
    minElevation: 0,
    maxElevation: 25,
    contourInterval: 2.0,
    bounds: { minX: 0, maxX: 100, minY: 0, maxY: 50 },
  });

  const actual = computeMarchingSquares(cliffGrid);
  const expected = referenceMultiPassMarchingSquares(cliffGrid);

  assert.equal(actual.length, 12); // Levels 2, 4, ..., 24 (0 has index 15, 26 > 25)
  assert.deepEqual(actual, expected);
});

test('computeMarchingSquares produces identical output to multi-pass reference on uniform and complex heightmaps', () => {
  // Uniform diagonal gradient grid
  const uw = 20;
  const uh = 16;
  const uniformData = new Float32Array(uw * uh);
  for (let y = 0; y < uh; y++) {
    for (let x = 0; x < uw; x++) {
      uniformData[y * uw + x] = x * 1.25 + y * 0.75;
    }
  }
  const uniformGrid = new ElevationGrid({
    width: uw,
    height: uh,
    data: uniformData,
    minElevation: 0,
    maxElevation: 36,
    contourInterval: 2.5,
    bounds: { minX: -200, maxX: 200, minY: -150, maxY: 150 },
  });

  assert.deepEqual(
    computeMarchingSquares(uniformGrid),
    referenceMultiPassMarchingSquares(uniformGrid)
  );

  // Complex procedural terrain with peaks, valleys, flat terraces, and saddle points
  const cw = 40;
  const ch = 40;
  const complexData = new Float32Array(cw * ch);
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      if (x >= 5 && x <= 10 && y >= 5 && y <= 10) {
        complexData[y * cw + x] = 12.0; // Flat terrace at an exact contour level
      } else {
        const dx1 = (x - 15) / 6;
        const dy1 = (y - 18) / 6;
        const dx2 = (x - 28) / 5;
        const dy2 = (y - 24) / 5;
        complexData[y * cw + x] =
          20 * Math.exp(-(dx1 * dx1 + dy1 * dy1)) -
          12 * Math.exp(-(dx2 * dx2 + dy2 * dy2)) +
          4 * Math.sin(x * 0.7) * Math.cos(y * 0.7);
      }
    }
  }
  const complexGrid = new ElevationGrid({
    width: cw,
    height: ch,
    data: complexData,
    minElevation: -15,
    maxElevation: 25,
    contourInterval: 1.5,
    bounds: { minX: -500, maxX: 500, minY: -500, maxY: 500 },
  });

  const complexActual = computeMarchingSquares(complexGrid);
  const complexExpected = referenceMultiPassMarchingSquares(complexGrid);
  assert.ok(complexActual.length > 15);
  assert.deepEqual(complexActual, complexExpected);
});

test('computeMarchingSquares handles floating-point interval boundaries and out-of-bounds cell elevations', () => {
  const w = 15;
  const h = 15;
  const data = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // Includes exact tenths like 0.3 where 0.3 / 0.1 === 2.9999999999999996 in IEEE-754
      data[y * w + x] = (x - 3) * 0.1 + Math.sin(y) * 0.33;
    }
  }
  // Explicitly inject extreme outlier elevations outside [minElevation, maxElevation]
  data[0] = -100.0;
  data[w * h - 1] = 250.0;

  for (const interval of [0.1, 0.15, 0.3, 0.33]) {
    const grid = new ElevationGrid({
      width: w,
      height: h,
      data,
      minElevation: -0.25,
      maxElevation: 1.25,
      contourInterval: interval,
    });

    assert.deepEqual(
      computeMarchingSquares(grid, interval),
      referenceMultiPassMarchingSquares(grid, interval),
      `Mismatch for floating-point interval ${interval}`
    );
  }

  // Degenerate inputs return empty array safely
  assert.deepEqual(computeMarchingSquares(null), []);
  assert.deepEqual(computeMarchingSquares({ width: 1, height: 5, data: [1, 2, 3, 4, 5] }), []);
  assert.deepEqual(
    computeMarchingSquares({
      width: 2,
      height: 2,
      data: [0, 1, 2, 3],
      minElevation: 0,
      maxElevation: 3,
      contourInterval: -1,
    }),
    []
  );
  assert.deepEqual(
    computeMarchingSquares({
      width: 2,
      height: 2,
      data: [0, 1, 2, 3],
      minElevation: 10,
      maxElevation: 5,
      contourInterval: 1,
    }),
    []
  );
});

test('computeMarchingSquares scans grid cells in a single O(W * H) pass independent of level count', () => {
  const width = 20;
  const height = 20;
  const raw = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      raw[y * width + x] = x + y;
    }
  }

  let elementReads = 0;
  const trackedData = new Proxy(raw, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && prop !== 'length' && !Number.isNaN(Number(prop))) {
        elementReads++;
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  const grid = {
    width,
    height,
    data: trackedData,
    minElevation: 0,
    maxElevation: 50,
    contourInterval: 0.5, // 101 contour levels
    bounds: { minX: 0, maxX: 100, minY: 0, maxY: 100 },
  };

  const contours = computeMarchingSquares(grid);
  assert.ok(contours.length > 30);

  const cellCount = (width - 1) * (height - 1);
  // Single pass reads 4 corners per cell once (1,444 reads), whereas O(L*W*H) would perform 145,844 reads
  assert.equal(elementReads, cellCount * 4);
});
