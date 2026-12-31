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

import { ColorSpaceUtils } from "./colorspace_utils.js";
import { FlateStream } from "./flate_stream.js";
import { JpegStream } from "./jpeg_stream.js";
import { PDFImage } from "./image.js";
import { PredictorStream } from "./predictor_stream.js";

const CHUNK_BYTES = 1 << 20;
const INFLATE_STEP = 1 << 15;

/**
 * Some rows of a picture, as interleaved samples of 8 bits.
 * @typedef {object} RowChunk
 * @property {Uint8Array | Uint8ClampedArray} data
 * @property {number} comps - The samples for each pixel.
 * @property {number} x - The column of the first pixel.
 * @property {number} width - The pixels in each row.
 * @property {number} y - The first row.
 * @property {number} rows
 */

/**
 * A rectangle of pixels, whose bounds `x1` and `y1` are exclusive. With
 * `parts`, only the pixels in these are needed.
 * @typedef {{x0: number, y0: number, x1: number, y1: number,
 *   parts?: Array<Rect>}} Rect
 */

/**
 * @typedef {object} RowOptions
 * @property {number} power - The decoder halves the picture this many times.
 * @property {number | null} [scanLines] - The height of a JPEG whose header has
 *   another one, see `DNLMarkerError`.
 * @property {() => Promise<void>} pause - Awaited at each chunk of work. It
 *   lets the worker read its messages, and throws when the work was cancelled.
 */

const MAX_UNCUT_BLOCK_ROWS = 32;

const chunkRowsOf = rowBytes =>
  Math.max(1, Math.floor(CHUNK_BYTES / rowBytes / MAX_UNCUT_BLOCK_ROWS)) *
  MAX_UNCUT_BLOCK_ROWS;

function undoSub(src, s, out, d, length, pix) {
  for (let i = 0; i < pix; i++) {
    out[d + i] = src[s + i];
  }
  for (let i = pix; i < length; i++) {
    out[d + i] = src[s + i] + out[d + i - pix];
  }
}

function undoUp(src, s, out, d, length) {
  const up = d - length;
  for (let i = 0; i < length; i++) {
    out[d + i] = src[s + i] + out[up + i];
  }
}

function undoAverage(src, s, out, d, length, pix) {
  const up = d - length;
  for (let i = 0; i < pix; i++) {
    out[d + i] = src[s + i] + (out[up + i] >> 1);
  }
  for (let i = pix; i < length; i++) {
    out[d + i] = src[s + i] + ((out[d + i - pix] + out[up + i]) >> 1);
  }
}

function undoPaeth(src, s, out, d, length, pix) {
  const up = d - length;
  for (let component = 0; component < pix; component++) {
    let a = 0,
      c = 0;
    for (let i = component; i < length; i += pix) {
      const b = out[up + i];
      let pa = b - c,
        pb = a - c,
        pc = pa + pb;
      pa = pa < 0 ? -pa : pa;
      pb = pb < 0 ? -pb : pb;
      pc = pc < 0 ? -pc : pc;
      if (pa > pb || pa > pc) {
        a = pb <= pc ? b : c;
      }
      a = (src[s + i] + a) & 255;
      out[d + i] = a;
      c = b;
    }
  }
}

function undoPngRows(src, rows, rowBytes, pix, out) {
  for (let r = 0; r < rows; r++) {
    const s = r * (rowBytes + 1) + 1,
      d = (r + 1) * rowBytes;
    switch (src[s - 1]) {
      case 1:
        undoSub(src, s, out, d, rowBytes, pix);
        break;
      case 2:
        undoUp(src, s, out, d, rowBytes);
        break;
      case 3:
        undoAverage(src, s, out, d, rowBytes, pix);
        break;
      case 4:
        undoPaeth(src, s, out, d, rowBytes, pix);
        break;
      default:
        out.set(src.subarray(s, s + rowBytes), d);
    }
  }
}

async function* inflateRows(flate, predictor, rowBytes, chunkRows) {
  const inBytes = predictor ? rowBytes + 1 : rowBytes;
  const batch = new Uint8Array(chunkRows * inBytes);
  const rowsOut = predictor ? new Uint8Array((chunkRows + 1) * rowBytes) : null;
  const take = rows => {
    if (!predictor) {
      return batch.subarray(0, rows * rowBytes);
    }
    undoPngRows(batch, rows, rowBytes, predictor.pixBytes, rowsOut);
    return rowsOut.subarray(rowBytes, (rows + 1) * rowBytes);
  };
  let filled = 0;
  for await (const bytes of flate.inflateInSteps(INFLATE_STEP)) {
    for (let at = 0; at < bytes.length;) {
      const n = Math.min(bytes.length - at, batch.length - filled);
      batch.set(bytes.subarray(at, at + n), filled);
      filled += n;
      at += n;
      if (filled === batch.length) {
        yield take(chunkRows);
        rowsOut?.copyWithin(0, chunkRows * rowBytes);
        filled = 0;
      }
    }
  }
  const rows = Math.floor(filled / inBytes);
  if (rows) {
    yield take(rows);
  }
}

async function* packedRows(image, rowBytes, height, chunkRows, options) {
  const predictor = image instanceof PredictorStream ? image : null;
  const flate = predictor ? predictor.stream : image;
  let rowsYielded = 0;
  if (
    flate instanceof FlateStream &&
    flate.isAsync &&
    (!predictor ||
      (predictor.predictor !== 2 && predictor.rowBytes === rowBytes))
  ) {
    try {
      for await (const data of inflateRows(
        flate,
        predictor,
        rowBytes,
        chunkRows
      )) {
        yield data;
        rowsYielded += chunkRows;
      }
      return;
    } catch {}
  }

  image.reset();
  if (image.isImageStream || image.isAsync || !image.releaseRead) {
    const data = await image.getImageData(rowBytes * height, options);
    for (let y = 0; y < height; y += chunkRows) {
      yield data.subarray(y * rowBytes, (y + chunkRows) * rowBytes);
    }
    return;
  }
  for (let y = 0; y < height; y += chunkRows) {
    const data = image.getBytes(Math.min(chunkRows, height - y) * rowBytes);
    if (y >= rowsYielded) {
      yield data;
    }
    image.releaseRead(rowBytes);
  }
}

async function* packedComponents(pdfImage, { power, pause }, getRect) {
  const { image, numComps, bpc, jpxDecoderOptions } = pdfImage;
  const width = Math.ceil(pdfImage.width / 2 ** power),
    height = Math.ceil(pdfImage.height / 2 ** power);
  const { x0, y0, x1, y1 } = getRect({ width, height });
  const rowBytes = (width * numComps * bpc + 7) >> 3;
  const chunkRows = chunkRowsOf(rowBytes);
  const rows = packedRows(
    image,
    rowBytes,
    height,
    chunkRows,
    jpxDecoderOptions && {
      ...jpxDecoderOptions,
      reducePower: jpxDecoderOptions.reducePower + power,
    }
  );

  const x = x0 & ~7;
  const from = (x * numComps * bpc) >> 3,
    to = (x1 * numComps * bpc + 7) >> 3;
  let y = 0;
  for await (const data of rows) {
    await pause();
    const end = Math.min(y + Math.floor(data.length / rowBytes), y1);
    const start = Math.max(y, y0);
    if (start < end) {
      const ownedCopy = new Uint8Array((to - from) * (end - start));
      for (let r = start; r < end; r++) {
        const at = (r - y) * rowBytes;
        ownedCopy.set(
          data.subarray(at + from, at + to),
          (r - start) * (to - from)
        );
      }
      yield { data: ownedCopy, x, width: x1 - x, y: start, rows: end - start };
    }
    y += chunkRows;
    if (y >= y1) {
      return;
    }
  }
}

async function* jpegComponents(pdfImage, { power, pause, scanLines }, getRect) {
  let rect, numComps;
  const bands = pdfImage.image.decodePart({
    blockSize: 8 >> power,
    scanLines,
    getPart({ width, height, numComponents }) {
      numComps = numComponents;
      return (rect = getRect({ width, height }));
    },
  });

  let data, y, end;
  for await (const band of bands) {
    await pause();
    if (!band) {
      continue;
    }
    const { x0, y0, x1, y1 } = rect;
    const width = x1 - x0;
    const rowBytes = width * numComps;
    const chunkRows = chunkRowsOf(rowBytes);
    for (let r = 0; r < band.rows;) {
      if (!data) {
        y = band.y + r;
        end = Math.min((Math.floor(y / chunkRows) + 1) * chunkRows, y1);
        data = new Uint8Array((end - y) * rowBytes);
      }
      const n = Math.min(band.rows - r, end - (band.y + r));
      data.set(
        band.data.subarray(r * rowBytes, (r + n) * rowBytes),
        (band.y + r - y) * rowBytes
      );
      r += n;
      if (band.y + r === end) {
        yield { data, comps: numComps, x: x0, width, y, rows: end - y };
        data = null;
      }
    }
    if (band.y + band.rows === y1 && y0 < y1) {
      return;
    }
  }
}

const componentsOf = (pdfImage, options, getRect) =>
  (pdfImage.image instanceof JpegStream ? jpegComponents : packedComponents)(
    pdfImage,
    options,
    getRect
  );

function withSizeOf(pdfImage, { width, rows }) {
  return Object.create(pdfImage, {
    width: { value: width },
    height: { value: rows },
  });
}

async function* colorRows(pdfImage, options, getRect) {
  const { bpc, colorSpace } = pdfImage;
  const hasColorKey = Array.isArray(pdfImage.mask);

  for await (const chunk of componentsOf(pdfImage, options, getRect)) {
    const { width, rows } = chunk;
    if (chunk.comps && chunk.comps !== pdfImage.numComps) {
      // The components of the JPEG are right, and not the image dictionary.
      const data = new Uint8ClampedArray(width * rows * 3);
      const { [chunk.comps]: jpegColorSpace } = {
        1: ColorSpaceUtils.gray,
        3: ColorSpaceUtils.rgb,
        4: ColorSpaceUtils.cmyk,
      };
      jpegColorSpace.fillRgb(
        data,
        width,
        rows,
        width,
        rows,
        rows,
        /* bpc = */ 8,
        chunk.data,
        /* alpha01 = */ 0
      );
      yield { ...chunk, data, comps: 3 };
      continue;
    }
    const comps = hasColorKey ? 4 : 3;
    const { needsDecode } = pdfImage;
    if (colorSpace.name === "DeviceRGBA") {
      if (pdfImage.jpxPremultiplied) {
        const [r, g, b] = pdfImage.preblendMatte ?? [0, 0, 0];
        PDFImage.undoPreblend(chunk.data, chunk.data.length, r, g, b);
      }
      yield { ...chunk, comps: 4 };
      continue;
    }
    if (!hasColorKey && !needsDecode && colorSpace.isPassthrough(bpc)) {
      yield { ...chunk, comps };
      continue;
    }
    const part = withSizeOf(pdfImage, chunk);
    const values = part.getComponents(chunk.data);
    const data = new Uint8ClampedArray(width * rows * comps);
    if (hasColorKey) {
      // Color key masking must be performed before decoding.
      await part.fillOpacity(data, width, rows, rows, values);
    }
    if (needsDecode) {
      part.decodeBuffer(values);
    }
    colorSpace.fillRgb(
      data,
      width,
      rows,
      width,
      rows,
      rows,
      bpc,
      values,
      /* alpha01 = */ comps - 3
    );
    yield { ...chunk, data, comps };
  }
}

async function* opacityRows(isStencil, pdfImage, options, getRect) {
  const { bpc, needsDecode, numComps } = pdfImage;
  if (numComps !== 1) {
    throw new Error(`Reading opacity from a color image: ${numComps}`);
  }
  const scale = 255 / ((1 << bpc) - 1);
  for await (const chunk of componentsOf(pdfImage, options, getRect)) {
    const part = withSizeOf(pdfImage, chunk);
    const values = part.getComponents(chunk.data);
    if (needsDecode) {
      part.decodeBuffer(values);
    }
    const data = new Uint8Array(values.length);
    // The paint goes where a stencil mask is 0.
    const invert = isStencil ? 255 : 0;
    for (let i = 0, ii = values.length; i < ii; i++) {
      data[i] = (values[i] * scale) ^ invert;
    }
    yield { ...chunk, data, comps: 1 };
  }
}

function scaleRect(rect, grid, size) {
  const x = size.width / grid.width,
    y = size.height / grid.height;
  return {
    parts: rect.parts?.map(part => scaleRect(part, grid, size)),
    x0: Math.floor(rect.x0 * x),
    y0: Math.floor(rect.y0 * y),
    x1: Math.floor((rect.x1 - 1) * x) + 1,
    y1: Math.floor((rect.y1 - 1) * y) + 1,
  };
}

async function* stretchedRows(readRows, pdfImage, options, grid, rect) {
  let size = null;
  const chunks = readRows(pdfImage, options, ownSize => {
    size = ownSize;
    return scaleRect(rect, grid, size);
  });
  const width = rect.x1 - rect.x0;
  let columns, out, y, end;
  for await (const chunk of chunks) {
    if (size.width === grid.width && size.height === grid.height) {
      yield chunk;
      continue;
    }
    const { comps } = chunk;
    const chunkRows = chunkRowsOf(width * comps);
    const sourceRow = row => Math.floor((row * size.height) / grid.height);
    columns ??= Uint32Array.from(
      { length: width },
      (_, i) => Math.floor(((rect.x0 + i) * size.width) / grid.width) - chunk.x
    );
    y ??= rect.y0;
    while (y < rect.y1 && sourceRow(y) < chunk.y + chunk.rows) {
      if (!out) {
        end = Math.min((Math.floor(y / chunkRows) + 1) * chunkRows, rect.y1);
        out = { comps, x: rect.x0, width, y, rows: end - y };
        out.data = new Uint8Array(width * comps * out.rows);
      }
      const from = (sourceRow(y) - chunk.y) * chunk.width * comps;
      copyColumns(
        chunk.data,
        from,
        columns,
        out.data,
        (y - out.y) * width * comps,
        comps
      );
      if (++y === end) {
        yield out;
        out = null;
      }
    }
  }
  if (out) {
    yield { ...out, rows: y - out.y };
  }
}

function copyColumns(src, from, columns, dest, d, comps) {
  for (let x = 0, ii = columns.length; x < ii; x++) {
    const i = from + columns[x] * comps;
    for (let c = 0; c < comps; c++) {
      dest[d++] = src[i + c];
    }
  }
}

async function* mergeRows(colors, opacities, rect, undoPreblend) {
  const width = rect.x1 - rect.x0;
  let color = null;
  try {
    for await (const opacity of opacities) {
      let { y } = opacity;
      const end = y + opacity.rows;
      while (y < end) {
        while (colors && !(color && y < color.y + color.rows)) {
          const { value, done } = await colors.next();
          if (done) {
            return;
          }
          color = value;
        }
        const rows = (color ? Math.min(end, color.y + color.rows) : end) - y;
        const data = new Uint8ClampedArray(width * rows * 4);
        for (let r = 0; r < rows; r++, y++) {
          const d = r * width * 4;
          if (color) {
            mergeColorRow(color, y, rect.x0, data, d, width);
          }
          mergeOpacityRow(opacity, y, rect.x0, data, d, width);
        }
        undoPreblend?.(data);
        yield { data, comps: 4, x: rect.x0, width, y: y - rows, rows };
      }
    }
  } finally {
    await colors?.return();
  }
}

function mergeColorRow(chunk, y, x0, dest, d, width) {
  const { data, comps } = chunk;
  let i = ((y - chunk.y) * chunk.width + x0 - chunk.x) * comps;
  for (const end = d + width * 4; d < end; d += 4, i += comps) {
    dest[d] = data[i];
    dest[d + 1] = data[i + 1];
    dest[d + 2] = data[i + 2];
  }
}

function mergeOpacityRow(chunk, y, x0, dest, d, width) {
  const { data } = chunk;
  let i = (y - chunk.y) * chunk.width + x0 - chunk.x;
  for (const end = d + width * 4; d < end; d += 4, i++) {
    dest[d + 3] = data[i];
  }
}

/**
 * Yields the rows in `rect` of a picture with its mask, in pixels of `grid`:
 * the size of the largest of the two, or that size reduced as the color
 * decoder reduces it.
 * @param {PDFImage} pdfImage
 * @param {RowOptions} options
 * @param {{width: number, height: number}} grid
 * @param {Rect} rect
 * @returns {AsyncGenerator<RowChunk>} RGB when each pixel is opaque, else RGBA.
 */
function readPixelRows(pdfImage, options, grid, rect) {
  const { smask, mask, imageMask } = pdfImage;
  const opacity = imageMask
    ? pdfImage
    : smask || (Array.isArray(mask) ? null : mask);
  const colors = imageMask
    ? null
    : stretchedRows(colorRows, pdfImage, options, grid, rect);
  if (!opacity) {
    return colors;
  }
  return mergeRows(
    colors,
    stretchedRows(
      opacityRows.bind(null, /* isStencil = */ !smask),
      opacity,
      { ...options, power: 0 },
      grid,
      rect
    ),
    rect,
    smask?.matte
      ? data => pdfImage.undoPreblend(data, data.length / 4, /* height = */ 1)
      : null
  );
}

export { readPixelRows };
