/* Copyright 2026 Mozilla Foundation
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { AbortException, FeatureTest, ImageKind } from "../shared/util.js";
import {
  getReduction,
  getStoredSize,
  getTileRect,
  TILE_SIZE,
} from "../shared/image_tiles.js";
import { DNLMarkerError } from "./jpg.js";
import { JpegStream } from "./jpeg_stream.js";
import { JpxImage } from "./jpx.js";
import { PDFImage } from "./image.js";
import { readPixelRows } from "./image_rows.js";

/**
 * A rectangle of a picture that is reduced to 1 / 2 ** `power` of its size.
 * The numbers from `x` on count reduced pixels.
 * @typedef {object} PictureArea
 * @property {number} power
 * @property {number} step - The size of the result, see `TileKey`.
 * @property {number} x
 * @property {number} y
 * @property {number} width
 * @property {number} height
 */

/**
 * The decoded pixels of an area: a `bitmap`, or `data` where the worker has no
 * OffscreenCanvas.
 * @typedef {object} AreaPixels
 * @property {number} width
 * @property {number} height
 * @property {ImageBitmap} [bitmap]
 * @property {Uint8ClampedArray} [data]
 * @property {number} [kind] - The `ImageKind` of `data`.
 * @property {number} [readRows] - The rows of the area that the data has in
 *   full; all of them when absent.
 */

const PAUSE_INTERVAL_MS = 100;
const SMOOTHING_MARGIN_ROWS = 4;
const JPEG_CANVAS_OPTIONS = { willReadFrequently: true };

function createPause(isCancelled) {
  let last = performance.now();
  return async () => {
    if (performance.now() - last < PAUSE_INTERVAL_MS) {
      return;
    }
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    last = performance.now();
    if (isCancelled()) {
      throw new AbortException("The decoding of an image was cancelled.");
    }
  };
}

function copyRgbRow(src, i, dest, d, count) {
  for (const end = d + count * 4; d < end; d += 4, i += 3) {
    dest[d] = src[i];
    dest[d + 1] = src[i + 1];
    dest[d + 2] = src[i + 2];
  }
}

function copyRgbaRow(src, i, dest, d, count) {
  for (let n = 0, ii = count * 4; n < ii; n++) {
    dest[d + n] = src[i + n];
  }
}

function halveRgbRow(src, i, rowLength, dest, d, count) {
  let j = i + rowLength;
  for (const end = d + count * 4; d < end; d += 4) {
    dest[d] = (src[i] + src[i + 3] + src[j] + src[j + 3] + 2) >> 2;
    dest[d + 1] = (src[i + 1] + src[i + 4] + src[j + 1] + src[j + 4] + 2) >> 2;
    dest[d + 2] = (src[i + 2] + src[i + 5] + src[j + 2] + src[j + 5] + 2) >> 2;
    i += 6;
    j += 6;
  }
}

function averageRgbRow(src, at, rowLength, dest, d, count, bw, bh) {
  const area = bw * bh,
    half = area >> 1,
    blockLength = bw * 3;
  for (const end = d + count * 4; d < end; d += 4, at += blockLength) {
    let r = half,
      g = half,
      b = half;
    for (let row = at, last = at + bh * rowLength; row < last;) {
      for (let i = row, e = row + blockLength; i < e; i += 3) {
        r += src[i];
        g += src[i + 1];
        b += src[i + 2];
      }
      row += rowLength;
    }
    dest[d] = (r / area) | 0;
    dest[d + 1] = (g / area) | 0;
    dest[d + 2] = (b / area) | 0;
  }
}

function averageRgbaRow(src, at, rowLength, dest, d, count, bw, bh) {
  const area = bw * bh,
    blockLength = bw * 4;
  for (const end = d + count * 4; d < end; d += 4, at += blockLength) {
    let r = 0,
      g = 0,
      b = 0,
      a = 0;
    for (let row = at, last = at + bh * rowLength; row < last;) {
      for (let i = row, e = row + blockLength; i < e; i += 4) {
        const opacity = src[i + 3];
        r += src[i] * opacity;
        g += src[i + 1] * opacity;
        b += src[i + 2] * opacity;
        a += opacity;
      }
      row += rowLength;
    }
    writeMean(dest, d, r, g, b, a, area);
  }
}

function writeMean(dest, d, r, g, b, a, area) {
  if (a > 0) {
    const half = a / 2;
    dest[d] = ((r + half) / a) | 0;
    dest[d + 1] = ((g + half) / a) | 0;
    dest[d + 2] = ((b + half) / a) | 0;
    dest[d + 3] = ((a + area / 2) / area) | 0;
  }
}

function addRgbRow(src, i, sums, bw, count) {
  for (let s = 0, end = count * 4; s < end; s += 4) {
    let r = 0,
      g = 0,
      b = 0;
    for (const e = i + bw * 3; i < e; i += 3) {
      r += src[i];
      g += src[i + 1];
      b += src[i + 2];
    }
    sums[s] += r;
    sums[s + 1] += g;
    sums[s + 2] += b;
  }
}

function addRgbaRow(src, i, sums, bw, count) {
  for (let s = 0, end = count * 4; s < end; s += 4) {
    let r = 0,
      g = 0,
      b = 0,
      a = 0;
    for (const e = i + bw * 4; i < e; i += 4) {
      const opacity = src[i + 3];
      r += src[i] * opacity;
      g += src[i + 1] * opacity;
      b += src[i + 2] * opacity;
      a += opacity;
    }
    sums[s] += r;
    sums[s + 1] += g;
    sums[s + 2] += b;
    sums[s + 3] += a;
  }
}

/** Adds a row of RGBA to `sums`, which has a pixel for each 1 / `ratio`. */
function shrinkRow(src, i, count, ratio, sums) {
  sums.fill(0);
  for (let x = 0; x < count; x++, i += 4) {
    const start = x * ratio;
    const first = Math.floor(start);
    const inNext = Math.max(start + ratio - first - 1, 0);
    const opacity = src[i + 3];
    const r = src[i] * opacity,
      g = src[i + 1] * opacity,
      b = src[i + 2] * opacity;
    let s = first * 4;
    let weight = ratio - inNext;
    sums[s] += r * weight;
    sums[s + 1] += g * weight;
    sums[s + 2] += b * weight;
    sums[s + 3] += opacity * weight;
    s += 4;
    weight = inNext;
    if (weight > 0 && s < sums.length) {
      sums[s] += r * weight;
      sums[s + 1] += g * weight;
      sums[s + 2] += b * weight;
      sums[s + 3] += opacity * weight;
    }
  }
}

/** Makes RGBA pixels smaller, by less than a half, as the mean of each area. */
function shrink(src, { width, height }, stored) {
  const rowLength = stored.width * 4;
  const dest = new Uint8ClampedArray(rowLength * stored.height);
  const row = new Float64Array(rowLength);
  let sums = new Float64Array(rowLength),
    nextSums = new Float64Array(rowLength);
  const ratioX = stored.width / width,
    ratioY = stored.height / height;
  let destRow = 0;
  const write = () => {
    for (let i = 0, d = destRow * rowLength; i < rowLength; i += 4, d += 4) {
      const [r, g, b, a] = [sums[i], sums[i + 1], sums[i + 2], sums[i + 3]];
      if (a > 0) {
        dest[d] = r / a;
        dest[d + 1] = g / a;
        dest[d + 2] = b / a;
        dest[d + 3] = a;
      }
    }
    [sums, nextSums] = [nextSums, sums];
    nextSums.fill(0);
    destRow++;
  };
  for (let y = 0; y < height; y++) {
    shrinkRow(src, y * width * 4, width, ratioX, row);
    const inNext = Math.max((y + 1) * ratioY - destRow - 1, 0);
    const weight = ratioY - inNext;
    for (let i = 0; i < rowLength; i++) {
      sums[i] += row[i] * weight;
      nextSums[i] += row[i] * inNext;
    }
    if (inNext > 0 && destRow < stored.height - 1) {
      write();
    }
  }
  write();
  return dest;
}

class AreaReducer {
  #columns;

  #data = null;

  readRows = 0;

  #sums = null;

  #sumsAt = 0;

  #sumsComps = 0;

  #sumsRows = 0;

  constructor(area, factor, grid) {
    this.area = area;
    this.factor = factor;
    this.rect = {
      x0: area.x * factor,
      y0: area.y * factor,
      x1: Math.min((area.x + area.width) * factor, grid.width),
      y1: Math.min((area.y + area.height) * factor, grid.height),
    };
    const columns = this.rect.x1 - this.rect.x0;
    const whole = Math.floor(columns / factor);
    this.#columns = { whole, rest: columns - whole * factor };
  }

  push(chunk) {
    const { area, factor, rect } = this;
    const { comps } = chunk;
    const rowLength = chunk.width * comps;
    const end = Math.min(chunk.y + chunk.rows, rect.y1);
    if (end > rect.y0) {
      this.#data ||= this.#createData(comps === 3);
    }
    for (let y = Math.max(chunk.y, rect.y0); y < end;) {
      const row = Math.floor(y / factor);
      const top = row * factor,
        bottom = Math.min(top + factor, rect.y1);
      const next = Math.min(bottom, end);
      const at = (y - chunk.y) * rowLength + (rect.x0 - chunk.x) * comps;
      const d = (row - area.y) * area.width * 4;
      if (y === top && next === bottom) {
        this.#reduceRow(chunk.data, comps, at, rowLength, d, next - y);
      } else {
        this.#addRows(chunk.data, comps, at, rowLength, next - y);
        this.#sumsAt = d;
        if (next === bottom) {
          this.#writeSums();
        }
      }
      if (next === bottom) {
        this.readRows = row - area.y + 1;
      }
      y = next;
    }
    return end === rect.y1;
  }

  #reduceRow(data, comps, at, rowLength, d, bh) {
    const { area, factor } = this;
    const dest = this.#data;
    if (factor === 1) {
      const copyRow = comps === 3 ? copyRgbRow : copyRgbaRow;
      copyRow(data, at, dest, d, area.width);
      return;
    }
    const averageRow = comps === 3 ? averageRgbRow : averageRgbaRow;
    const { whole, rest } = this.#columns;
    if (comps === 3 && factor === 2 && bh === 2) {
      halveRgbRow(data, at, rowLength, dest, d, whole);
    } else {
      averageRow(data, at, rowLength, dest, d, whole, factor, bh);
    }
    if (rest) {
      averageRow(
        data,
        at + whole * factor * comps,
        rowLength,
        dest,
        d + whole * 4,
        /* count = */ 1,
        rest,
        bh
      );
    }
  }

  #addRows(data, comps, at, rowLength, rows) {
    const { factor } = this;
    const { whole, rest } = this.#columns;
    const sums = (this.#sums ||= new Float64Array(this.area.width * 4));
    const restSums = sums.subarray(whole * 4);
    const addRow = comps === 3 ? addRgbRow : addRgbaRow;
    for (let r = 0; r < rows; r++, at += rowLength) {
      addRow(data, at, sums, factor, whole);
      if (rest) {
        addRow(data, at + whole * factor * comps, restSums, rest, 1);
      }
    }
    this.#sumsComps = comps;
    this.#sumsRows += rows;
  }

  #writeSums() {
    const sums = this.#sums,
      dest = this.#data;
    const { whole, rest } = this.#columns;
    for (let i = 0, d = this.#sumsAt; i < sums.length; i += 4, d += 4) {
      const area = (i < whole * 4 ? this.factor : rest) * this.#sumsRows;
      if (this.#sumsComps === 3) {
        for (let c = 0; c < 3; c++) {
          dest[d + c] = ((sums[i + c] + (area >> 1)) / area) | 0;
        }
      } else {
        writeMean(
          dest,
          d,
          sums[i],
          sums[i + 1],
          sums[i + 2],
          sums[i + 3],
          area
        );
      }
    }
    sums.fill(0);
    this.#sumsRows = 0;
  }

  #createData(isOpaque) {
    const { width, height } = this.area;
    const data = new Uint8ClampedArray(width * height * 4);
    if (isOpaque) {
      new Uint32Array(data.buffer).fill(
        FeatureTest.isLittleEndian ? 0xff000000 : 0x000000ff
      );
    }
    return data;
  }

  #repeatLastReadRowIntoMissingRows(data) {
    const rowLength = this.area.width * 4;
    const end = this.readRows * rowLength;
    for (let i = 0; i < SMOOTHING_MARGIN_ROWS; i++) {
      data.copyWithin(end + i * rowLength, end - rowLength, end);
    }
  }

  takeData() {
    const data = this.#data;
    this.#data = null;
    this.#repeatLastReadRowIntoMissingRows(data);
    return data;
  }
}

function asBytes(chunk) {
  const { data } = chunk;
  return data instanceof Uint8ClampedArray
    ? {
        ...chunk,
        data: new Uint8Array(data.buffer, data.byteOffset, data.length),
      }
    : chunk;
}

const sizeAt = ({ drawWidth, drawHeight }, power) => ({
  width: Math.ceil(drawWidth / 2 ** power),
  height: Math.ceil(drawHeight / 2 ** power),
});

function getDecoderPower(pdfImage, power) {
  if (pdfImage.mask || pdfImage.smask) {
    return 0;
  }
  let limit = 0;
  if (pdfImage.image instanceof JpegStream) {
    limit = 3;
  } else if (pdfImage.jpxDecoderOptions) {
    const { stream } = pdfImage.image;
    limit =
      JpxImage.getDecompositionLevels(stream) -
      pdfImage.jpxDecoderOptions.reducePower;
    stream.reset();
  }
  const least = sizeAt(pdfImage, power);
  let own = Math.min(power, limit);
  while (
    own > 0 &&
    (Math.ceil(pdfImage.width / 2 ** own) < least.width ||
      Math.ceil(pdfImage.height / 2 ** own) < least.height)
  ) {
    own--;
  }
  return Math.max(own, 0);
}

async function reduceRows(rows, grid, gridPower, areas, onArea) {
  let reducers = areas.map(
    area => new AreaReducer(area, 2 ** (area.power - gridPower), grid)
  );
  for await (const chunk of rows) {
    const bytes = asBytes(chunk);
    const open = [];
    for (const reducer of reducers) {
      if (reducer.push(bytes)) {
        await onArea(reducer.area, reducer.takeData());
      } else {
        open.push(reducer);
      }
    }
    reducers = open;
  }
  for (const reducer of reducers) {
    const { readRows } = reducer;
    if (readRows > 0) {
      await onArea(reducer.area, reducer.takeData(), readRows);
    }
  }
}

function getUnion(rects) {
  return {
    parts: rects,
    x0: Math.min(...rects.map(rect => rect.x0)),
    y0: Math.min(...rects.map(rect => rect.y0)),
    x1: Math.max(...rects.map(rect => rect.x1)),
    y1: Math.max(...rects.map(rect => rect.y1)),
  };
}

async function decodeRows(pdfImage, areas, { pause, scanLines }, onArea) {
  const powers = areas.map(({ power }) => power);
  const power = getDecoderPower(pdfImage, Math.min(...powers));
  const grid = sizeAt(pdfImage, power);
  const rect = getUnion(
    areas.map(
      area => new AreaReducer(area, 2 ** (area.power - power), grid).rect
    )
  );
  const rows = readPixelRows(pdfImage, { power, pause, scanLines }, grid, rect);
  await reduceRows(rows, grid, power, areas, onArea);
}

function isPlainJpeg({ image, smask, mask, needsDecode, colorSpace }) {
  return (
    image instanceof JpegStream &&
    !smask &&
    !mask &&
    !needsDecode &&
    ["DeviceGray", "DeviceRGB"].includes(colorSpace?.name)
  );
}

function drawFrame(ctx, frame, { width, height }) {
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(frame, 0, 0, width, height);
}

async function tryDecodeInBrowser(pdfImage, areas, limits, onArea) {
  if (!isPlainJpeg(pdfImage)) {
    return false;
  }
  const { image, drawWidth, drawHeight } = pdfImage;
  const maxPixels = Math.min(limits.browserJpegPixels, limits.picturePixels);
  const power = Math.min(...areas.map(area => area.power));
  const step = Math.min(
    ...areas.filter(area => area.power === power).map(area => area.step)
  );
  const reduced = sizeAt(pdfImage, power);
  const stored = getStoredSize(reduced, step);
  if (
    reduced.width * reduced.height > maxPixels ||
    (drawWidth * drawHeight > limits.browserJpegPixels &&
      !(await JpegStream.canReduceInImageDecoder))
  ) {
    return false;
  }
  const frame = await image.getTransferableImage(drawWidth, drawHeight, power);
  if (!frame) {
    return false;
  }
  let decoded;
  try {
    try {
      decoded = new OffscreenCanvas(stored.width, stored.height);
      drawFrame(decoded.getContext("2d", JPEG_CANVAS_OPTIONS), frame, stored);
    } finally {
      frame.close();
    }
    for (const area of areas) {
      const bitmap = drawArea(decoded, pdfImage, area);
      const { width, height } = bitmap;
      await onArea(area, { width, height, bitmap });
    }
    return true;
  } finally {
    if (decoded) {
      decoded.width = decoded.height = 0;
    }
  }
}

function renderBitmap(width, height, draw, contextOptions) {
  const canvas = new OffscreenCanvas(width, height);
  try {
    draw(canvas.getContext("2d", contextOptions));
    return canvas.transferToImageBitmap();
  } finally {
    canvas.width = canvas.height = 0;
  }
}

function drawArea(decoded, pdfImage, { power, step, x, y, width, height }) {
  const size = sizeAt(pdfImage, power);
  const stored = getStoredSize({ width, height }, step);
  return renderBitmap(
    stored.width,
    stored.height,
    ctx => {
      ctx.imageSmoothingQuality = "high";
      ctx.scale(stored.width / width, stored.height / height);
      ctx.drawImage(decoded, -x, -y, size.width, size.height);
    },
    JPEG_CANVAS_OPTIONS
  );
}

function toBitmap(data, width, height) {
  return renderBitmap(width, height, ctx => {
    ctx.putImageData(new ImageData(data, width, height), 0, 0);
  });
}

/**
 * Decodes areas of a picture without its full size in memory, in one pass over
 * its data.
 * @param {object} params
 * @param {() => Promise<PDFImage>} params.createImage - Its data must not have
 *   been read yet.
 * @param {Array<PictureArea>} params.areas
 * @param {(area: PictureArea, pixels: AreaPixels) => Promise<void> | void}
 *   params.onArea - In the order of the rows, and not for an area that has no
 *   readable rows. A second call for an area replaces the first.
 * @param {() => boolean} [params.isCancelled]
 * @param {object} params.options - The options of the evaluator.
 */
async function decodeAreas({
  createImage,
  areas,
  onArea,
  isCancelled = () => false,
  options,
}) {
  const { imageReduction, isOffscreenCanvasSupported } = options;
  const pdfImage = await createImage();

  if (
    isOffscreenCanvasSupported &&
    (await tryDecodeInBrowser(pdfImage, areas, imageReduction, onArea))
  ) {
    return;
  }

  const pause = createPause(isCancelled);
  const onData = async (area, decoded, readRows) => {
    const { width, height } = getStoredSize(area, area.step);
    const data = area.step ? shrink(decoded, area, { width, height }) : decoded;
    await onArea(
      area,
      isOffscreenCanvasSupported
        ? { width, height, readRows, bitmap: toBitmap(data, width, height) }
        : { width, height, readRows, data, kind: ImageKind.RGBA_32BPP }
    );
    await pause();
  };
  try {
    await decodeRows(pdfImage, areas, { pause }, onData);
  } catch (ex) {
    if (!(ex instanceof DNLMarkerError)) {
      throw ex;
    }
    const { scanLines } = ex;
    await decodeRows(await createImage(), areas, { pause, scanLines }, onData);
  }
}

async function openImage(params) {
  return params.image.dict.get("IM", "ImageMask")
    ? new PDFImage({ ...params, isMask: true })
    : PDFImage.buildImage(params);
}

function getDrawnPixels(dict) {
  const mask = dict.get("SMask") || dict.get("Mask");
  // A mask without a size has the one of its image, see `PDFImage`.
  return (
    Math.max(dict.get("W", "Width"), mask?.dict?.get("W", "Width") ?? 0) *
    Math.max(dict.get("H", "Height"), mask?.dict?.get("H", "Height") ?? 0)
  );
}

/**
 * Opens an image when it is too large to decode as a whole at its full size.
 * @param {object} params - The parameters of `PDFImage.buildImage`.
 * @param {object} limits - The `imageReduction` option.
 * @param {boolean} inTiles - Whether the display layer can ask for tiles of it.
 *   Otherwise the result has the `area` that `picturePixels` allows.
 * @returns {Promise<object | null>} What the display layer needs to know of the
 *   image; null when it is within the limits.
 */
async function getLargeImage(params, limits, inTiles) {
  const maxPixels = inTiles ? limits.minPixels : limits.picturePixels;
  if (!(getDrawnPixels(params.image.dict) > maxPixels)) {
    return null;
  }
  const pdfImage = await openImage(params);
  let size = sizeAt(pdfImage, 0);
  let area = { power: 0, step: 0, x: 0, y: 0, ...size };
  if (size.width * size.height <= maxPixels) {
    return null;
  }
  for (
    let level = 1;
    !inTiles && size.width * size.height > maxPixels;
    level++
  ) {
    const { power, step } = getReduction(level);
    area = { power, step, x: 0, y: 0, ...sizeAt(pdfImage, power) };
    size = getStoredSize(area, step);
  }
  return { ...size, area, interpolate: pdfImage.interpolate };
}

async function decodeReducedImage(params, { area }, options) {
  let imgData = null;
  await decodeAreas({
    createImage: () => openImage(params),
    areas: [area],
    onArea: (_, pixels) => {
      imgData = pixels;
    },
    options,
  });
  if (!imgData) {
    throw new Error("The image has no readable rows.");
  }
  imgData.dataLen = imgData.width * imgData.height * 4;
  return imgData;
}

async function copyJpegFrame(frame, { width, height }) {
  if (
    !frame.copyTo ||
    !frame.format ||
    ["BGRA", "BGRX", "RGBX"].includes(frame.format)
  ) {
    return null;
  }
  try {
    const pixels = new ImageData(width, height);
    const planes = await frame.copyTo(pixels.data, { format: "RGBA" });
    if (
      planes.length !== 1 ||
      planes[0].offset !== 0 ||
      planes[0].stride !== width * 4
    ) {
      return null;
    }
    return await createImageBitmap(pixels);
  } catch {
    return null;
  }
}

async function decodeWholeJpeg(pdfImage, tiles, limits) {
  const { image, drawWidth, drawHeight } = pdfImage;
  if (
    !tiles.length ||
    !isPlainJpeg(pdfImage) ||
    drawWidth * drawHeight > limits.browserJpegPixels
  ) {
    return null;
  }
  const { power, step } = tiles[0];
  const reduced = sizeAt(pdfImage, power);
  const columns = Math.ceil(reduced.width / TILE_SIZE);
  const rows = Math.ceil(reduced.height / TILE_SIZE);
  const stored = getStoredSize(reduced, step);
  if (
    tiles.length !== columns * rows ||
    tiles.some(tile => tile.power !== power || tile.step !== step) ||
    stored.width * stored.height > limits.picturePixels
  ) {
    return null;
  }
  const resize =
    reduced.width * reduced.height > limits.picturePixels ||
    (power > 0 && !(await JpegStream.canReduceInImageDecoder));
  const frame = await image.getTransferableImage(drawWidth, drawHeight, power, {
    ...stored,
    resize,
  });
  if (!frame || resize) {
    return frame;
  }
  try {
    if (
      power === 0 &&
      step === 0 &&
      frame.displayWidth === drawWidth &&
      frame.displayHeight === drawHeight
    ) {
      const bitmap = await copyJpegFrame(frame, stored);
      if (bitmap) {
        return bitmap;
      }
    }
    return renderBitmap(
      stored.width,
      stored.height,
      ctx => drawFrame(ctx, frame, stored),
      JPEG_CANVAS_OPTIONS
    );
  } finally {
    frame.close();
  }
}

/**
 * Decodes tiles of an image.
 * @param {object} params
 * @param {() => Promise<object>} params.fetchImage - Gives new parameters for
 *   `PDFImage.buildImage`, since the data can only be read once.
 * @param {Array<TileKey>} params.tiles - Distinct keys from the display grid.
 * @param {(tile: object) => Promise<void>} params.onTile - Receives each tile
 *   or one bitmap with `whole` set for the complete grid.
 * @param {() => boolean} [params.isCancelled]
 * @param {object} params.options - The options of the evaluator.
 */
async function decodeTiles({
  fetchImage,
  tiles,
  onTile,
  isCancelled,
  options,
}) {
  const createImage = async () => openImage(await fetchImage());
  const pdfImage = await createImage();
  const { drawWidth, drawHeight } = pdfImage;
  if (options.isOffscreenCanvasSupported) {
    const bitmap = await decodeWholeJpeg(
      pdfImage,
      tiles,
      options.imageReduction
    );
    if (bitmap) {
      const { power, step } = tiles[0];
      const { width, height } = bitmap;
      try {
        if (isCancelled?.()) {
          throw new AbortException("The decoding of an image was cancelled.");
        }
        await onTile({ whole: true, power, step, width, height, bitmap });
        return;
      } catch (reason) {
        bitmap.close();
        throw reason;
      }
    }
  }
  await decodeAreas({
    createImage,
    areas: tiles.map(tile => ({
      ...tile,
      ...getTileRect(drawWidth, drawHeight, tile),
    })),
    onArea: ({ power, step, column, row }, pixels) =>
      onTile({ power, step, column, row, ...pixels }),
    isCancelled,
    options,
  });
}

export { decodeAreas, decodeReducedImage, decodeTiles, getLargeImage };
