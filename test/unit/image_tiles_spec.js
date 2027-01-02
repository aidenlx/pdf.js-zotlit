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

import { AbortException, isNodeJS, shadow } from "../../src/shared/util.js";
import { decodeAreas, decodeTiles } from "../../src/core/image_tiles.js";
import {
  DefaultBinaryDataFactory,
  DefaultFileReaderFactory,
  TEST_IMAGES_PATH,
  TEST_PDFS_PATH,
  WASM_URL,
  XRefMock,
} from "./test_utils.js";
import { Dict, isName, Name, Ref } from "../../src/core/primitives.js";
import {
  GlobalColorSpaceCache,
  LocalColorSpaceCache,
} from "../../src/core/image_utils.js";
import { BaseStream } from "../../src/core/base_stream.js";
import { FlateStream } from "../../src/core/flate_stream.js";
import { JpegStream } from "../../src/core/jpeg_stream.js";
import { JpxImage } from "../../src/core/jpx.js";
import { LocalPdfManager } from "../../src/core/pdf_manager.js";
import { PDFFunctionFactory } from "../../src/core/function.js";
import { PDFImage } from "../../src/core/image.js";
import { PredictorStream } from "../../src/core/predictor_stream.js";
import { RunLengthStream } from "../../src/core/run_length_stream.js";
import { Stream } from "../../src/core/stream.js";

const evaluatorOptions = {
  isOffscreenCanvasSupported: false,
  isImageDecoderSupported: false,
  imageReduction: { browserJpegPixels: 0, picturePixels: 0 },
};

function createRandom(seed) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

function createDict(entries) {
  const dict = new Dict();
  for (const [key, value] of Object.entries(entries)) {
    dict.set(key, value);
  }
  return dict;
}

async function deflate(bytes) {
  const stream = new Blob([bytes])
    .stream()
    .pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function filterPngRows(bytes, rowBytes, pixBytes) {
  const rows = bytes.length / rowBytes;
  const out = new Uint8Array(rows * (rowBytes + 1));
  for (let y = 0; y < rows; y++) {
    const filter = y % 5;
    out[y * (rowBytes + 1)] = filter;
    for (let x = 0; x < rowBytes; x++) {
      const at = (dx, dy) =>
        x < dx || y < dy ? 0 : bytes[(y - dy) * rowBytes + x - dx];
      const a = at(pixBytes, 0),
        b = at(0, 1),
        c = at(pixBytes, 1);
      const p = a + b - c;
      let paeth = a;
      for (const value of [b, c]) {
        if (Math.abs(p - value) < Math.abs(p - paeth)) {
          paeth = value;
        }
      }
      out[y * (rowBytes + 1) + 1 + x] =
        at(0, 0) - [0, a, b, (a + b) >> 1, paeth][filter];
    }
  }
  return out;
}

function imageParams(xref, image) {
  return {
    xref,
    image,
    pdfFunctionFactory: new PDFFunctionFactory({ xref }),
    globalColorSpaceCache: new GlobalColorSpaceCache(),
    localColorSpaceCache: new LocalColorSpaceCache(),
  };
}

function openImage(xref, image) {
  const params = imageParams(xref, image);
  return image.dict.get("IM", "ImageMask")
    ? new PDFImage({ ...params, isMask: true })
    : PDFImage.buildImage(params);
}

async function openImages(filename) {
  const factory = new DefaultBinaryDataFactory({ wasmUrl: WASM_URL });
  const manager = new LocalPdfManager({
    source: await DefaultFileReaderFactory.fetch({
      path: TEST_PDFS_PATH + filename,
    }),
    docId: "image_tiles",
    handler: {
      sendWithPromise: (name, params) => factory.fetch(params),
    },
    evaluatorOptions: { ...evaluatorOptions, useWasm: true, wasmUrl: WASM_URL },
  });
  await manager.ensureDoc("checkHeader");
  await manager.ensureDoc("parseStartXRef");
  await manager.ensureDoc("parse", [/* recoveryMode = */ false]);
  const { xref } = manager.pdfDocument;
  const refs = [];
  for (let num = 1; num < 100; num++) {
    const ref = Ref.get(num, 0);
    const object = xref.getEntry(num) && xref.fetch(ref);
    if (
      object instanceof BaseStream &&
      isName(object.dict.get("Subtype"), "Image")
    ) {
      refs.push(ref);
    }
  }
  return { xref, refs };
}

async function decodeWhole(createImage) {
  const pdfImage = await createImage();
  if (!pdfImage.imageMask) {
    return pdfImage.createImageData(
      /* forceRGBA = */ true,
      /* isOffscreenCanvasSupported = */ false
    );
  }
  const { width, height } = pdfImage;
  const mask = await PDFImage.createMask({ image: pdfImage.image });
  const rowBytes = (width + 7) >> 3;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const bit = (mask.data[y * rowBytes + (x >> 3)] >> (7 - (x & 7))) & 1;
      data[(y * width + x) * 4 + 3] = bit ? 0 : 255;
    }
  }
  return { width, height, data };
}

function averageBlocks(whole, { power, x, y, width, height }) {
  const factor = 2 ** power;
  const out = new Uint8ClampedArray(width * height * 4);
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const sums = [0, 0, 0, 0];
      let pixels = 0;
      const x1 = Math.min((x + col + 1) * factor, whole.width),
        y1 = Math.min((y + row + 1) * factor, whole.height);
      for (let sy = (y + row) * factor; sy < y1; sy++) {
        for (let sx = (x + col) * factor; sx < x1; sx++) {
          const i = (sy * whole.width + sx) * 4;
          const opacity = whole.data[i + 3];
          for (let c = 0; c < 3; c++) {
            sums[c] += whole.data[i + c] * opacity;
          }
          sums[3] += opacity;
          pixels++;
        }
      }
      if (sums[3] > 0) {
        out.set(
          [
            ...sums.slice(0, 3).map(sum => Math.floor(sum / sums[3] + 0.5)),
            Math.floor(sums[3] / pixels + 0.5),
          ],
          (row * width + col) * 4
        );
      }
    }
  }
  return out;
}

function averageAreas(source, { width, height }) {
  const out = new Uint8ClampedArray(width * height * 4);
  const spanOf = (i, size, sourceSize) => {
    const start = (i * sourceSize) / size,
      end = ((i + 1) * sourceSize) / size;
    const span = [];
    for (let at = Math.floor(start); at < end; at++) {
      if (at < sourceSize) {
        span.push([at, Math.min(at + 1, end) - Math.max(at, start)]);
      }
    }
    return span;
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sums = [0, 0, 0, 0];
      let area = 0;
      for (const [sy, partY] of spanOf(y, height, source.height)) {
        for (const [sx, partX] of spanOf(x, width, source.width)) {
          const i = (sy * source.width + sx) * 4;
          const opacity = source.data[i + 3] * partX * partY;
          for (let c = 0; c < 3; c++) {
            sums[c] += source.data[i + c] * opacity;
          }
          sums[3] += opacity;
          area += partX * partY;
        }
      }
      if (sums[3] > 0) {
        const color = sums.slice(0, 3).map(sum => sum / sums[3]);
        out.set([...color, sums[3] / area], (y * width + x) * 4);
      }
    }
  }
  return out;
}

function createAreas(random, { width, height }, powers) {
  return powers.map(power => {
    const w = Math.ceil(width / 2 ** power),
      h = Math.ceil(height / 2 ** power);
    const x = Math.floor(random() * w),
      y = Math.floor(random() * h);
    return {
      power,
      step: 0,
      x,
      y,
      width: 1 + Math.floor(random() * (w - x)),
      height: 1 + Math.floor(random() * (h - y)),
    };
  });
}

function compare(actual, expected) {
  let max = 0,
    sum = 0;
  for (let i = 0, ii = expected.length; i < ii; i++) {
    const isTransparent = actual[i | 3] === 0 && expected[i | 3] === 0;
    const difference = isTransparent ? 0 : Math.abs(actual[i] - expected[i]);
    max = Math.max(max, difference);
    sum += difference;
  }
  return { max, mean: sum / expected.length };
}

async function decode(createImage, areas) {
  const decoded = new Map();
  await decodeAreas({
    createImage,
    areas,
    onArea: (area, pixels) => decoded.set(area, pixels),
    options: evaluatorOptions,
  });
  return decoded;
}

async function checkAreas(createImage, { name, powers = [0, 1, 2, 4, 10] }) {
  const random = createRandom(name.length * 7919);
  const whole = await decodeWhole(createImage);
  const areas = [
    ...createAreas(random, whole, powers),
    ...powers.map(power => createAreas(random, whole, [power])),
  ];
  for (const group of [
    areas.slice(0, powers.length),
    ...areas.slice(powers.length),
  ]) {
    const decoded = await decode(createImage, group);
    for (const area of group) {
      const { data, width, height } = decoded.get(area);
      expect([width, height]).toEqual([area.width, area.height]);
      expect(compare(data, averageBlocks(whole, area)).max)
        .withContext(`${name}: ${JSON.stringify(area)}`)
        .toEqual(0);
    }
  }
}

async function checkReducedParts(
  createImage,
  { name, powers, meanDifference }
) {
  const random = createRandom(name.length * 7919);
  const full = await decodeWhole(createImage);
  for (const power of powers) {
    const width = Math.ceil(full.width / 2 ** power),
      height = Math.ceil(full.height / 2 ** power);
    const all = { power, step: 0, x: 0, y: 0, width, height };
    const reduced = (await decode(createImage, [all])).get(all).data;
    expect(compare(reduced, averageBlocks(full, all)).mean)
      .withContext(`${name}: ${power}`)
      .toBeLessThan(meanDifference);

    const [area] = createAreas(random, full, [power]);
    const { data } = (await decode(createImage, [area])).get(area);
    const expected = averageBlocks(
      { width, height, data: reduced },
      { ...area, power: 0 }
    );
    expect(compare(data, expected).max)
      .withContext(`${name}: ${JSON.stringify(area)}`)
      .toEqual(0);
  }
}

describe("image_tiles", function () {
  describe("decodeTiles", function () {
    const grid = [
      { power: 0, step: 1, column: 1, row: 0 },
      { power: 0, step: 1, column: 0, row: 0 },
      { power: 0, step: 1, column: 0, row: 1 },
      { power: 0, step: 1, column: 1, row: 1 },
    ];
    const browserJpegPixels = 301 * 259;
    const picturePixels = 283 * 243;
    let bytes;

    beforeEach(async function () {
      if (isNodeJS) {
        pending("There is no OffscreenCanvas.");
      }
      if (!bytes) {
        const canvas = new OffscreenCanvas(301, 259);
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "red";
        ctx.fillRect(0, 0, 301, 259);
        const blob = await canvas.convertToBlob({ type: "image/jpeg" });
        bytes = new Uint8Array(await blob.arrayBuffer());
      }
    });

    function request({
      tiles = grid,
      data = bytes,
      entries,
      limits,
      onTile,
      isCancelled,
    }) {
      const xref = new XRefMock();
      return decodeTiles({
        fetchImage() {
          const image = new JpegStream(new Stream(data));
          image.dict = createDict({
            Width: 301,
            Height: 259,
            BitsPerComponent: 8,
            ColorSpace: Name.get("DeviceRGB"),
            ...entries,
          });
          return imageParams(xref, image);
        },
        tiles,
        onTile,
        isCancelled,
        options: {
          isOffscreenCanvasSupported: true,
          imageReduction: { browserJpegPixels, picturePixels, ...limits },
        },
      });
    }

    it("sends one resized bitmap for the complete JPEG grid", async () => {
      const received = [];
      await request({
        onTile({ bitmap, ...tile }) {
          received.push(tile);
          const ctx = new OffscreenCanvas(1, 1).getContext("2d");
          ctx.drawImage(bitmap, -282, -242);
          bitmap.close();
          expect(ctx.getImageData(0, 0, 1, 1).data[0]).toBeGreaterThan(250);
        },
      });
      expect(received).toEqual([
        { whole: true, power: 0, step: 1, width: 283, height: 243 },
      ]);
    });

    describe("full-size JPEG", function () {
      let ctx, contexts, frame;

      beforeEach(async function () {
        if (!(await globalThis.ImageDecoder?.isTypeSupported("image/jpeg"))) {
          pending("There is no JPEG ImageDecoder.");
        }
        const decoder = new ImageDecoder({ data: bytes, type: "image/jpeg" });
        try {
          frame = (await decoder.decode()).image;
        } finally {
          decoder.close();
        }
        if (
          !frame.copyTo ||
          !frame.format ||
          ["BGRA", "BGRX", "RGBX"].includes(frame.format)
        ) {
          pending("The decoded JPEG cannot safely be copied to RGBA.");
        }
        ctx = new OffscreenCanvas(1, 1).getContext("2d");
        contexts = spyOn(
          OffscreenCanvas.prototype,
          "getContext"
        ).and.callThrough();
      });

      afterEach(function () {
        frame?.close();
        frame = null;
      });

      async function checkBitmap() {
        const { canUseImageDecoder } =
          Object.getOwnPropertyDescriptors(JpegStream);
        const received = [];
        try {
          shadow(JpegStream, "canUseImageDecoder", Promise.resolve(true));
          await request({
            tiles: grid.map(tile => ({ ...tile, step: 0 })),
            limits: { picturePixels: browserJpegPixels },
            onTile({ bitmap, ...tile }) {
              received.push(tile);
              ctx.drawImage(bitmap, -300, -258);
              bitmap.close();
            },
          });
        } finally {
          Object.defineProperties(JpegStream, { canUseImageDecoder });
        }
        expect(received).toEqual([
          { whole: true, power: 0, step: 0, width: 301, height: 259 },
        ]);
        const [red, , blue, alpha] = ctx.getImageData(0, 0, 1, 1).data;
        expect(red).toBeGreaterThan(250);
        expect(blue).toBeLessThan(5);
        expect(alpha).toEqual(255);
      }

      it("copies to RGBA without a worker canvas", async () => {
        const pixels = new ImageData(301, 259).data;
        let layout;
        try {
          layout = await frame.copyTo(pixels, { format: "RGBA" });
        } catch {
          pending("Cannot copy the JPEG to RGBA.");
        }
        if (
          layout.length !== 1 ||
          layout[0].offset !== 0 ||
          layout[0].stride !== 301 * 4 ||
          pixels[0] < 251 ||
          pixels[2] > 4
        ) {
          pending("The browser ignored the RGBA format.");
        }
        await checkBitmap();
        expect(contexts).not.toHaveBeenCalled();
      });

      for (const failure of ["rejects", "returns planar data"]) {
        it(`draws the JPEG when the RGBA copy ${failure}`, async () => {
          const copy = spyOn(VideoFrame.prototype, "copyTo");
          if (failure === "rejects") {
            copy.and.rejectWith(new DOMException("", "NotSupportedError"));
          } else {
            copy.and.resolveTo([
              { offset: 0, stride: 301 },
              { offset: browserJpegPixels, stride: 151 },
              { offset: browserJpegPixels + 151 * 130, stride: 151 },
            ]);
          }
          await checkBitmap();
          expect(contexts).toHaveBeenCalled();
          expect(copy).toHaveBeenCalled();
        });
      }
    });

    it("sends the browser's reduced JPEG as one bitmap", async () => {
      if (!(await globalThis.ImageDecoder?.isTypeSupported("image/jpeg"))) {
        pending("There is no JPEG ImageDecoder.");
      }
      const resize = spyOn(globalThis, "createImageBitmap").and.callThrough();
      const { canUseImageDecoder, canReduceInImageDecoder } =
        Object.getOwnPropertyDescriptors(JpegStream);
      try {
        shadow(JpegStream, "canUseImageDecoder", Promise.resolve(true));
        for (const canReduce of [true, false]) {
          shadow(
            JpegStream,
            "canReduceInImageDecoder",
            Promise.resolve(canReduce)
          );
          resize.calls.reset();
          const received = [];
          await request({
            tiles: [{ power: 1, step: 0, column: 0, row: 0 }],
            onTile({ bitmap, ...tile }) {
              received.push(tile);
              bitmap.close();
            },
          });
          expect(received).toEqual([
            { whole: true, power: 1, step: 0, width: 151, height: 130 },
          ]);
          expect(resize).toHaveBeenCalledTimes(canReduce ? 0 : 1);
        }
      } finally {
        Object.defineProperties(JpegStream, {
          canUseImageDecoder,
          canReduceInImageDecoder,
        });
      }
    });

    async function checkTiles({ tiles = grid, ...params } = {}) {
      const received = [];
      await request({
        ...params,
        tiles,
        onTile({ bitmap, power, step, column, row }) {
          received.push({ power, step, column, row });
          bitmap.close();
        },
      });
      expect(received).toEqual(jasmine.arrayWithExactContents(tiles));
    }

    it("keeps crops and mixed levels in tiles", async () => {
      const crop = grid.slice(1);
      await checkTiles({ tiles: crop });
      await checkTiles({ tiles: [...crop, { ...grid[0], step: 2 }] });
    });

    it("avoids a whole decode outside either budget or for an incompatible JPEG", async () => {
      const resize = spyOn(globalThis, "createImageBitmap").and.callThrough();
      await checkTiles({
        limits: { browserJpegPixels: browserJpegPixels - 1 },
      });
      await checkTiles({ limits: { picturePixels: picturePixels - 1 } });
      await checkTiles({ entries: { Width: 300 } });
      await checkTiles({ entries: { Mask: [0, 0, 0, 0, 0, 0] } });
      await checkTiles({ entries: { Decode: [1, 0, 1, 0, 1, 0] } });
      await checkTiles({ data: bytes.subarray(0, -2) });
      expect(resize).not.toHaveBeenCalled();
    });

    it("falls back to tiles if resizing fails or returns the wrong size", async () => {
      const wrong = await createImageBitmap(new ImageData(301, 259));
      const resize = spyOn(globalThis, "createImageBitmap").and.resolveTo(
        wrong
      );
      await checkTiles();
      expect(wrong.width).toEqual(0);
      resize.and.rejectWith(new Error("Resize failed"));
      await checkTiles();
    });

    it("releases a bitmap cancelled during decoding", async () => {
      const bitmap = await createImageBitmap(new ImageData(283, 243));
      const resize = spyOn(globalThis, "createImageBitmap").and.resolveTo(
        bitmap
      );
      const onTile = jasmine.createSpy("onTile");
      await expectAsync(
        request({ onTile, isCancelled: () => resize.calls.any() })
      ).toBeRejectedWithError(AbortException);
      expect(onTile).not.toHaveBeenCalled();
      expect(bitmap.width).toEqual(0);
    });
  });

  describe("decodeAreas", function () {
    const width = 611,
      height = 1301;

    function createBytes(length) {
      const random = createRandom(length);
      let value = 0;
      return Uint8Array.from(
        { length },
        (_, i) => (value = i % 7 === 0 ? random() * 256 : value)
      );
    }

    function createRawImage({ createStream, mask, smask, ...entries }) {
      const xref = new XRefMock();
      return () => {
        const image = createStream();
        image.dict = createDict({
          Width: width,
          Height: height,
          BitsPerComponent: 8,
          ColorSpace: Name.get("DeviceRGB"),
          ...entries,
        });
        for (const [key, create] of Object.entries({
          Mask: mask,
          SMask: smask,
        })) {
          if (create) {
            image.dict.set(
              key,
              typeof create === "function" ? create() : create
            );
          }
        }
        return openImage(xref, image);
      };
    }

    const createPlainStream = bytes => () => new Stream(bytes.slice());

    const kinds = {
      RGB: {},
      gray: { ColorSpace: Name.get("DeviceGray") },
      CMYK: { ColorSpace: Name.get("DeviceCMYK") },
      "1 bit": { ColorSpace: Name.get("DeviceGray"), BitsPerComponent: 1 },
      "4 bits with a color map": {
        ColorSpace: [
          Name.get("Indexed"),
          Name.get("DeviceRGB"),
          15,
          String.fromCharCode(...createBytes(48)),
        ],
        BitsPerComponent: 4,
      },
      "16 bits": { BitsPerComponent: 16 },
      "a decode array": { Decode: [1, 0, 0.2, 0.7, 0, 1] },
      "a color key": { Mask: [0, 90, 0, 90, 0, 90] },
      "a stencil mask": { ImageMask: true, BitsPerComponent: 1 },
      "an inverted stencil mask": {
        ImageMask: true,
        BitsPerComponent: 1,
        Decode: [1, 0],
      },
    };
    for (const [name, entries] of Object.entries(kinds)) {
      it(`reduces an image of the kind: ${name}`, async function () {
        const { BitsPerComponent: bpc = 8, ColorSpace, ImageMask } = entries;
        const comps =
          ImageMask || Array.isArray(ColorSpace)
            ? 1
            : { DeviceGray: 1, DeviceCMYK: 4 }[ColorSpace?.name] || 3;
        const bytes = createBytes(((width * comps * bpc + 7) >> 3) * height);
        await checkAreas(
          createRawImage({
            createStream: createPlainStream(bytes),
            ...entries,
          }),
          { name }
        );
      });
    }

    for (const predictor of [1, 2, 12]) {
      const checksums = predictor === 2 ? ["valid"] : ["valid", "damaged"];
      for (const checksum of checksums) {
        const name = `Flate, predictor ${predictor}, ${checksum} checksum`;
        it(`reads the rows of: ${name}`, async function () {
          const rowBytes = width * 3;
          const bytes = createBytes(rowBytes * height);
          const data = await deflate(
            predictor === 12 ? filterPngRows(bytes, rowBytes, 3) : bytes
          );
          if (checksum === "damaged") {
            data[data.length - 1] ^= 1;
          }
          const createStream = () =>
            new PredictorStream(
              new FlateStream(new Stream(data)),
              /* maybeLength = */ null,
              createDict({ Predictor: predictor, Colors: 3, Columns: width })
            );
          await checkAreas(
            createRawImage({ createStream, Decode: [0, 0.5, 0, 1, 1, 0] }),
            { name }
          );
        });
      }
    }

    it("stores an area at a part of its decoded size", async function () {
      const colors = createBytes(width * height * 3);
      const opacity = createBytes(width * height);
      const createImage = createRawImage({
        createStream: createPlainStream(colors),
        smask: () => {
          const smask = new Stream(opacity.slice());
          smask.dict = createDict({
            Width: width,
            Height: height,
            BitsPerComponent: 8,
            ColorSpace: Name.get("DeviceGray"),
          });
          return smask;
        },
      });
      for (const step of [1, 3, 7]) {
        const area = { power: 1, step, x: 40, y: 200, width: 260, height: 123 };
        const decodedArea = { ...area, step: 0 };
        const decoded = await decode(createImage, [area, decodedArea]);
        const stored = decoded.get(area);
        expect([stored.width, stored.height]).toEqual([
          Math.ceil((260 * (16 - step)) / 16),
          Math.ceil((123 * (16 - step)) / 16),
        ]);
        const expected = averageAreas(decoded.get(decodedArea), stored);
        expect(compare(stored.data, expected).max)
          .withContext(step)
          .toBeLessThanOrEqual(1);
      }
    });

    it("reads few rows at once at any power", async function () {
      const createImage = createRawImage({
        createStream: () =>
          new RunLengthStream(
            new Stream(
              new Uint8Array(9216 * 3 * 16).map((_, i) => 129 * (~i & 1))
            )
          ),
        Width: 9216,
        Height: 1024,
      });
      const pdfImage = await createImage();
      const readBytes = spyOn(pdfImage.image, "getBytes").and.callThrough();
      await decode(
        () => pdfImage,
        [{ power: 10, step: 0, x: 0, y: 0, width: 9, height: 1 }]
      );
      expect(readBytes.calls.count()).toBeGreaterThan(1);
      for (const [length] of readBytes.calls.allArgs()) {
        expect(length).toBeLessThan(2 ** 21);
      }
    });

    it("keeps the rows of truncated data", async function () {
      const bytes = createBytes(width * 3 * height);
      const data = await deflate(bytes);
      const createStream = () =>
        new FlateStream(new Stream(data.subarray(0, data.length / 2)));
      const createImage = createRawImage({ createStream });
      const all = { power: 1, step: 0, x: 0, y: 0, width: 306, height: 651 };
      const { data: decoded } = (await decode(createImage, [all])).get(all);
      const whole = {
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4).fill(255),
      };
      for (let i = 0, ii = width * height; i < ii; i++) {
        whole.data.set(bytes.subarray(i * 3, i * 3 + 3), i * 4);
      }
      const area = { power: 1, step: 0, x: 0, y: 0, width: 306, height: 200 };
      expect(
        compare(decoded.subarray(0, 306 * 200 * 4), averageBlocks(whole, area))
          .max
      ).toEqual(0);
    });

    for (const [name, maskWidth, maskHeight, matte] of [
      ["a soft mask", width, height],
      ["a smaller soft mask", 200, 411],
      ["a larger soft mask", 900, 1500],
      ["a soft mask with a matte color", width, height, [1, 0.5, 0]],
    ]) {
      it(`weighs the colors by the opacity of ${name}`, async function () {
        const colors = createBytes(width * 3 * height);
        const opacities = createBytes(maskWidth * maskHeight);
        const smask = () => {
          const entries = {
            Width: maskWidth,
            Height: maskHeight,
            BitsPerComponent: 8,
            ColorSpace: Name.get("DeviceGray"),
          };
          if (matte) {
            entries.Matte = matte;
          }
          const stream = new Stream(opacities);
          stream.dict = createDict(entries);
          return stream;
        };
        await checkAreas(
          createRawImage({ createStream: createPlainStream(colors), smask }),
          { name }
        );
      });
    }

    it("cuts an image with a stencil mask", async function () {
      const colors = createBytes(width * 3 * height);
      const bits = createBytes(((width + 7) >> 3) * height);
      const mask = () => {
        const stream = new Stream(bits);
        stream.dict = createDict({
          Width: width,
          Height: height,
          ImageMask: true,
          BitsPerComponent: 1,
        });
        return stream;
      };
      await checkAreas(
        createRawImage({ createStream: createPlainStream(colors), mask }),
        { name: "stencil" }
      );
    });

    for (const [filename, meanDifference] of [
      ["tiles_baseline_420.jpg", 4],
      ["tiles_progressive_420.jpg", 4],
      ["tiles_scans_422.jpg", 4],
      ["tiles_gray.jpg", 4],
    ]) {
      it(`decodes parts of ${filename}`, async function () {
        const bytes = await DefaultFileReaderFactory.fetch({
          path: TEST_IMAGES_PATH + filename,
        });
        const isGray = filename.includes("gray");
        const createImage = createRawImage({
          createStream: () => new JpegStream(new Stream(bytes)),
          Width: 201,
          Height: 133,
          ColorSpace: Name.get(isGray ? "DeviceGray" : "DeviceRGB"),
        });
        await checkAreas(createImage, { name: filename, powers: [0] });
        await checkReducedParts(createImage, {
          name: filename,
          powers: [1, 2, 3, 4],
          meanDifference,
        });
      });
    }

    describe("a JPEG whose header is wrong", function () {
      async function checkJpeg(change, entries) {
        const bytes = await DefaultFileReaderFactory.fetch({
          path: TEST_IMAGES_PATH + "tiles_baseline_420.jpg",
        });
        const createImage = createRawImage({
          createStream: () => new JpegStream(new Stream(change(bytes))),
          Width: 201,
          Height: 133,
          ...entries,
        });
        const createRightImage = createRawImage({
          createStream: () => new JpegStream(new Stream(bytes)),
          Width: 201,
          Height: 133,
        });
        const area = { power: 0, step: 0, x: 0, y: 0, width: 201, height: 133 };
        const { data } = (await decode(createImage, [area])).get(area);
        const right = (await decode(createRightImage, [area])).get(area);
        expect(compare(data, right.data).max).toEqual(0);
      }

      it("uses the height that follows the scan", async function () {
        await checkJpeg(bytes => {
          const sof = bytes.findIndex(
            (byte, i) => byte === 0xff && bytes[i + 1] === 0xc0
          );
          const changed = new Uint8Array(bytes.length + 6);
          changed.set(bytes);
          changed.set([1, 0], sof + 5);
          changed.set([0xff, 0xdc, 0, 4, 0, 133, 0xff, 0xd9], bytes.length - 2);
          return changed;
        });
      });

      it("uses its own components and not those of the dictionary", async () => {
        await checkJpeg(bytes => bytes, {
          ColorSpace: Name.get("DeviceGray"),
          BitsPerComponent: 1,
        });
      });
    });

    for (const [filename, meanDifference = 0] of [
      ["perf_codecs_ccitt.pdf"],
      ["perf_codecs_jbig2.pdf"],
      ["perf_codecs_legacy_filters.pdf"],
      ["perf_codecs_jpeg_cmyk.pdf", 4],
      ["perf_codecs_jpeg_gray_progressive.pdf", 4],
      ["perf_codecs_jpx.pdf", 4],
      ["jpx_smaskindata.pdf"],
    ]) {
      it(`decodes parts of the images in ${filename}`, async function () {
        const { xref, refs } = await openImages(filename);
        expect(refs.length).toBeGreaterThan(0);
        for (const ref of refs) {
          const createImage = () => openImage(xref, xref.fetch(ref));
          const name = `${filename} ${ref}`;
          if (meanDifference === 0) {
            await checkAreas(createImage, { name, powers: [0, 3] });
          } else {
            await checkAreas(createImage, { name, powers: [0] });
            await checkReducedParts(createImage, {
              name,
              powers: [1, 2, 3, 4],
              meanDifference,
            });
          }
        }
      });
    }

    it("weighs JPEG 2000 colors by a soft mask", async function () {
      const { xref, refs } = await openImages("perf_codecs_jpx.pdf");
      const { dict } = xref.fetch(refs[0]);
      const createImage = createRawImage({
        createStream: () => xref.fetch(refs[0]),
        Filter: Name.get("JPXDecode"),
        Width: dict.get("Width"),
        Height: dict.get("Height"),
        smask() {
          const stream = new Stream(new Uint8Array([64, 128, 192, 255]));
          stream.dict = createDict({
            Width: 2,
            Height: 2,
            BitsPerComponent: 8,
            ColorSpace: Name.get("DeviceGray"),
          });
          return stream;
        },
      });
      await checkAreas(createImage, { name: "masked JPX", powers: [0, 3] });
    });

    it("lets the JPEG 2000 decoder reduce an image", async function () {
      const { xref, refs } = await openImages("perf_codecs_jpx.pdf");
      const { stream } = xref.fetch(refs[0]);
      expect(JpxImage.getDecompositionLevels(stream)).toEqual(5);

      const decodeJpx = spyOn(JpxImage.instance, "decode").and.callThrough();
      const createImage = () => openImage(xref, xref.fetch(refs[0]));
      await decode(createImage, [
        { power: 3, step: 0, x: 0, y: 0, width: 9, height: 9 },
      ]);
      const { jpxDecoderOptions } = await createImage();
      const [[, { reducePower }]] = decodeJpx.calls.allArgs();
      expect(reducePower).toEqual(jpxDecoderOptions.reducePower + 3);
    });

    it("limits the decoded picture and releases its canvases", async () => {
      if (isNodeJS) {
        pending("There is no OffscreenCanvas.");
      }
      const bytes = await DefaultFileReaderFactory.fetch({
        path: TEST_IMAGES_PATH + "tiles_baseline_420.jpg",
      });
      const jpeg = new Blob([bytes], { type: "image/jpeg" });
      const decodeInBrowser = spyOn(
        JpegStream.prototype,
        "getTransferableImage"
      ).and.callFake(() => createImageBitmap(jpeg));
      const ctx = new OffscreenCanvas(1, 1).getContext("2d");
      const contexts = spyOn(
        OffscreenCanvas.prototype,
        "getContext"
      ).and.callThrough();
      const liveCanvases = () =>
        contexts.calls
          .all()
          .filter(({ object }) => object.width || object.height).length;
      const createImage = createRawImage({
        createStream: () => new JpegStream(new Stream(bytes)),
        Width: 201,
        Height: 133,
      });
      const areas = Array.from({ length: 12 }, (_, i) => ({
        power: 1,
        step: 7,
        x: 0,
        y: i * 5,
        width: 101,
        height: 5,
      }));
      const pictureSize = 101 * 67;
      function decodePicture(picturePixels, onArea) {
        return decodeAreas({
          createImage,
          areas,
          onArea,
          options: {
            isOffscreenCanvasSupported: true,
            isImageDecoderSupported: true,
            imageReduction: { browserJpegPixels: 1e6, picturePixels },
          },
        });
      }
      for (const [picturePixels, calls] of [
        [pictureSize - 1, 0],
        [pictureSize, 1],
      ]) {
        contexts.calls.reset();
        const bitmaps = [];
        try {
          await decodePicture(picturePixels, (_, { bitmap }) => {
            bitmaps.push(bitmap);
            expect(liveCanvases()).toBeLessThanOrEqual(calls);
          });
          expect(liveCanvases()).toEqual(0);
          expect(contexts).toHaveBeenCalled();
          for (const { returnValue } of contexts.calls.all()) {
            const { willReadFrequently } = returnValue.getContextAttributes();
            expect(willReadFrequently).toEqual(picturePixels === pictureSize);
          }
          expect(bitmaps.length).toEqual(areas.length);
          for (const bitmap of bitmaps) {
            ctx.clearRect(0, 0, 1, 1);
            ctx.drawImage(bitmap, 0, 0);
            expect(ctx.getImageData(0, 0, 1, 1).data[3]).toEqual(255);
          }
        } finally {
          for (const bitmap of bitmaps) {
            bitmap.close();
          }
        }
        expect(decodeInBrowser)
          .withContext(picturePixels)
          .toHaveBeenCalledTimes(calls);
      }
      const error = new Error("Failed to deliver a tile");
      await expectAsync(
        decodePicture(pictureSize, async (_, { bitmap }) => {
          bitmap.close();
          throw error;
        })
      ).toBeRejectedWith(error);
      expect(liveCanvases()).toEqual(0);
      for (const { returnValue } of decodeInBrowser.calls.all()) {
        expect((await returnValue).width).toEqual(0);
      }
    });

    it("keeps only the requested parts of a progressive JPEG", async () => {
      const { xref, refs } = await openImages(
        "perf_codecs_jpeg_gray_progressive.pdf"
      );
      const createImage = () => openImage(xref, xref.fetch(refs[1]));
      const { drawWidth, drawHeight } = await createImage();
      const corners = [
        [0, 0],
        [drawWidth - 64, 0],
        [0, drawHeight - 64],
        [drawWidth - 64, drawHeight - 64],
      ].map(([x, y]) => ({ power: 0, step: 0, x, y, width: 64, height: 64 }));

      let kept = 0;
      const { Int16Array } = globalThis;
      globalThis.Int16Array = class extends Int16Array {
        constructor(...args) {
          super(...args);
          kept += this.length;
        }
      };
      let decoded;
      try {
        decoded = await decode(createImage, corners);
      } finally {
        globalThis.Int16Array = Int16Array;
      }
      expect(kept).toBeGreaterThan(corners.length * 64 * 64);
      expect(kept).toBeLessThan((drawWidth * drawHeight) / 20);
      for (const corner of corners) {
        const alone = (await decode(createImage, [corner])).get(corner);
        expect(compare(decoded.get(corner).data, alone.data).max)
          .withContext(JSON.stringify(corner))
          .toEqual(0);
      }
    });

    it("gives no pixels for an area that has no data", async function () {
      const rowBytes = width * 3;
      const createImage = createRawImage({
        createStream: createPlainStream(createBytes(rowBytes * 400)),
      });
      const top = { power: 0, step: 0, x: 0, y: 300, width, height: 200 };
      const bottom = { ...top, y: 401 };
      const decoded = await decode(createImage, [top, bottom]);
      expect([...decoded.keys()]).toEqual([top]);
    });

    it("stops when it was cancelled", async function () {
      let now = 0;
      spyOn(performance, "now").and.callFake(() => (now += 1000));
      const createImage = createRawImage({
        createStream: createPlainStream(new Uint8Array(width * 3 * height)),
      });
      const onArea = jasmine.createSpy("onArea");
      await expectAsync(
        decodeAreas({
          createImage,
          areas: [{ power: 0, step: 0, x: 0, y: 0, width, height }],
          onArea,
          isCancelled: () => true,
          options: evaluatorOptions,
        })
      ).toBeRejectedWithError("The decoding of an image was cancelled.");
      expect(onArea).not.toHaveBeenCalled();
    });
  });
});
