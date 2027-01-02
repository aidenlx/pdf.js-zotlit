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

import {
  chooseTiles,
  getDensity,
  ImageTileDraw,
  ImageTileStore,
  parseImageReduction,
} from "../../src/display/image_tiles.js";
import { DefaultFileReaderFactory, TEST_IMAGES_PATH } from "./test_utils.js";
import {
  getReductionFactor,
  getStoredSize,
  getTileRect,
} from "../../src/shared/image_tiles.js";
import { isNodeJS, stringToBytes } from "../../src/shared/util.js";
import {
  MissingImagesException,
  RenderingCancelledException,
} from "../../src/display/display_utils.js";
import { EventBus } from "../../web/event_utils.js";
import { getDocument } from "../../src/display/api.js";
import { PageViewport } from "../../src/display/page_viewport.js";
import { PDFPageView } from "../../web/pdf_page_view.js";
import { PDFViewer } from "../../web/pdf_viewer.js";
import { RenderingStates } from "../../web/renderable_view.js";
import { WorkerTask } from "../../src/core/worker.js";

const LIMITS = {
  minPixels: 1e6,
  picturePixels: 8e6,
  pagePixels: 16e6,
  documentPixels: 16e6,
  browserJpegPixels: 12e6,
};

async function deflate(bytes) {
  const stream = new Blob([bytes])
    .stream()
    .pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function toArithmeticCoding(jpegBytes) {
  const sof = jpegBytes.findIndex(
    (byte, i) => byte === 0xff && jpegBytes[i + 1] === 0xc0
  );
  jpegBytes[sof + 1] = 0xc9;
}

function createPdf(contents, resources, streams) {
  const objects = new Map([
    [1, ["<< /Type /Catalog /Pages 2 0 R >>"]],
    [2, ["<< /Type /Pages /Kids [3 0 R] /Count 1 >>"]],
    [
      3,
      [
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 500] /Contents 4 0 R" +
          ` /Resources << ${resources} >> >>`,
      ],
    ],
    ...[{ dict: "", data: contents }, ...streams].map(({ dict, data }, i) => [
      i === 0 ? 4 : 9 + i,
      [`<< ${dict} /Length ${data.length} >>\nstream\n`, data, "\nendstream"],
    ]),
  ]);
  const chunks = [];
  let length = 0;
  const write = data => {
    chunks.push(typeof data === "string" ? stringToBytes(data) : data);
    length += data.length;
  };
  write("%PDF-1.7\n");
  const entries = ["0 1\n0000000000 65535 f \n"];
  for (const [num, parts] of objects) {
    entries.push(`${num} 1\n${String(length).padStart(10, "0")} 00000 n \n`);
    write(`${num} 0 obj\n`);
    for (const part of parts) {
      write(part);
    }
    write("\nendobj\n");
  }
  const startXref = length;
  write(`xref\n${entries.join("")}trailer\n<< /Size 100 /Root 1 0 R >>\n`);
  write(`startxref\n${startXref}\n%%EOF`);
  const pdf = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    pdf.set(chunk, offset);
    offset += chunk.length;
  }
  return pdf;
}

async function createImage(width, height, writeRow, entries = "") {
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    writeRow(data.subarray(y * width * 3, (y + 1) * width * 3), y);
  }
  return {
    dict:
      `/Type /XObject /Subtype /Image /Width ${width} /Height ${height}` +
      " /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode" +
      ` ${entries}`,
    data: await deflate(data),
  };
}

const createFlatImage = (width, height, color, entries) =>
  createImage(
    width,
    height,
    row => {
      for (let i = 0, ii = row.length; i < ii; i++) {
        row[i] = color[i % 3];
      }
    },
    entries
  );

const createGradientImage = (width, height, entries) =>
  createImage(
    width,
    height,
    (row, y) => {
      for (let x = 0; x < width; x++) {
        row[x * 3] = (x * 255) / width;
        row[x * 3 + 1] = (y * 255) / height;
      }
    },
    entries
  );

async function openPage(data, params = { imageReduction: LIMITS }) {
  const loadingTask = getDocument({ data, ...params });
  const pdfDocument = await loadingTask.promise;
  const page = await pdfDocument.getPage(1);
  const { messageHandler } = pdfDocument._transport;
  const sendWithStream = messageHandler.sendWithStream.bind(messageHandler);
  let requests = [];
  messageHandler.sendWithStream = (name, message, ...args) => {
    if (name === "GetImageTiles") {
      requests.push(message);
    }
    return sendWithStream(name, message, ...args);
  };

  return {
    loadingTask,
    page,
    canvasFactory: pdfDocument.canvasFactory,
    takeRequests() {
      const taken = requests;
      requests = [];
      return taken;
    },
    async render({
      width,
      height,
      x = 0,
      y = 0,
      scale = 1,
      rotation = 0,
      transform = null,
      ...options
    }) {
      const viewport = page.getViewport({ scale, rotation });
      width ??= Math.ceil(viewport.width);
      height ??= Math.ceil(viewport.height);
      const { canvas, context } = pdfDocument.canvasFactory.create(
        width,
        height
      );
      await page.render({
        canvas,
        viewport,
        transform: transform || [1, 0, 0, 1, -x, -y],
        ...options,
      }).promise;
      return context.getImageData(0, 0, width, height);
    },
  };
}

function countColors({ data, width }, [x0, y0, x1, y1]) {
  const colors = new Map();
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      const color = data.slice(i, i + 3).join();
      colors.set(color, (colors.get(color) || 0) + 1);
    }
  }
  return colors;
}

function getMaxDifference(a, b) {
  let max = 0;
  for (let i = 0, ii = a.data.length; i < ii; i++) {
    max = Math.max(max, Math.abs(a.data[i] - b.data[i]));
  }
  return max;
}

function countPixels(image, tiles) {
  let pixels = 0;
  for (const tile of tiles) {
    const rect = getTileRect(image.width, image.height, tile);
    const { width, height } = getStoredSize(rect, tile.step);
    pixels += width * height;
  }
  return pixels;
}

describe("display image_tiles", function () {
  describe("getDensity", function () {
    it("follows the direction with the most drawn pixels", function () {
      expect(getDensity([0.1, 0, 0, 0.5, 0, 0])).toEqual(2);
      expect(getDensity([0, 0.5, -0.1, 0, 0, 0])).toEqual(2);
    });
  });

  describe("chooseTiles", function () {
    const image = { width: 8192, height: 8192 };
    const part = [0, 0, 8192, 8192];
    const focus = [0, 0, 1000, 1000];

    const getFactors = (tiles, x, y) =>
      tiles
        .filter(({ boxes }) =>
          boxes.some(
            ([x0, y0, x1, y1]) => x0 <= x && x < x1 && y0 <= y && y < y1
          )
        )
        .map(getReductionFactor);

    it("covers only the part, at the drawn power", function () {
      expect(
        chooseTiles(image, {
          density: 2,
          part: [511, 512, 513, 1024],
          maxPixels: Infinity,
        })
      ).toEqual([
        { power: 1, step: 0, column: 0, row: 1, boxes: [[0, 512, 512, 1024]] },
        {
          power: 1,
          step: 0,
          column: 1,
          row: 1,
          boxes: [[512, 512, 1024, 1024]],
        },
      ]);
    });

    it("gives between one and two decoded pixels for a drawn pixel", function () {
      for (const [density, power] of [
        [0.5, 0],
        [1, 0],
        [1.96, 0],
        [2, 1],
        [3, 1],
        [3.9, 1],
        [4, 2],
        [1 / 0.0625, 4],
      ]) {
        const [tile] = chooseTiles(image, {
          density,
          part,
          maxPixels: Infinity,
        });
        expect([tile.power, tile.step])
          .withContext(density)
          .toEqual([power, 0]);
      }
    });

    it("keeps a picture sharp that is as large as an excerpt", function () {
      for (const [width, height, density] of [
        [3375, 3343, 1.561],
        [2449, 3266, 1.224],
        [6928, 9238, 3.464],
        [10247, 13663, 5.123],
        [9920, 14033, 4.167],
      ]) {
        const picture = { width, height };
        const drawnHeight = Math.min(2640 * density, height);
        const tiles = chooseTiles(picture, {
          density,
          part: [0, 0, width, drawnHeight],
          maxPixels: 8e6,
        });
        const factors = tiles.map(getReductionFactor);
        expect(density / Math.max(...factors))
          .withContext(`${width} x ${height}`)
          .toBeGreaterThanOrEqual(1);
        expect(countPixels(picture, tiles))
          .withContext(`${width} x ${height}`)
          .toBeLessThanOrEqual(8e6);
      }
    });

    it("reduces the tiles outside of the focus first", function () {
      const steps = [
        [70e6, 0, 0],
        [30e6, 0, 0],
        [20e6, 0, 1],
        [9e6, 0, 1],
        [6e6, 0, 2],
        [3e6, 0, 2],
        [1.2e6, 1, 3],
      ];
      let last = 0;
      for (const [maxPixels, inFocus, outside] of steps) {
        const tiles = chooseTiles(image, {
          density: 1,
          part,
          focus,
          maxPixels,
        });
        const [inner] = getFactors(tiles, 500, 500),
          [outer] = getFactors(tiles, 8000, 8000);
        expect([inner, outer].map(factor => Math.floor(Math.log2(factor))))
          .withContext(maxPixels)
          .toEqual([inFocus, outside]);
        expect(outer).withContext(maxPixels).toBeGreaterThanOrEqual(last);
        last = outer;
      }
    });

    it("keeps all tiles sharp before it reduces some of them", function () {
      const tiles = chooseTiles(image, {
        density: 1.9,
        part,
        focus,
        maxPixels: 30e6,
      });
      const factors = new Set(tiles.map(getReductionFactor));
      expect(factors.size).toEqual(1);
      expect(Math.max(...factors)).toBeLessThanOrEqual(1.9);
      expect(Math.max(...factors)).toBeGreaterThan(1);
    });

    it("paints each pixel from one tile", function () {
      const tiles = chooseTiles(image, {
        density: 1,
        part,
        focus: [3000, 3000, 4100, 5000],
        maxPixels: 8e6,
      });
      expect(new Set(tiles.map(getReductionFactor)).size).toEqual(2);
      let area = 0;
      for (const { boxes } of tiles) {
        for (const [x0, y0, x1, y1] of boxes) {
          area += (x1 - x0) * (y1 - y0);
        }
      }
      expect(area).toEqual(8192 * 8192);
      for (let y = 100; y < 8192; y += 256) {
        for (let x = 100; x < 8192; x += 256) {
          expect(getFactors(tiles, x, y).length).toEqual(1);
        }
      }
    });

    it("keeps the screen of a phone sharp at any zoom", function () {
      const pixelDetail = [1998, 3898],
        pixelScreen = [1080, 2400];
      const picture = { width: 14000, height: 14000 };
      for (let zoom = 20; zoom <= 40; zoom++) {
        const density = zoom / 20;
        for (const [x, y] of [
          [0, 0],
          [100, 900],
          [731, 377],
        ]) {
          const under = (left, top, [width, height]) => [
            x + left * density,
            y + top * density,
            x + (left + width) * density,
            y + (top + height) * density,
          ];
          const view = under(459, 749, pixelScreen);
          const tiles = chooseTiles(picture, {
            density,
            part: under(0, 0, pixelDetail),
            focus: view,
            maxPixels: 8e6,
          });
          expect(countPixels(picture, tiles)).toBeLessThanOrEqual(8e6);
          for (let row = 0; row <= 8; row++) {
            for (let column = 0; column <= 4; column++) {
              const [factor] = getFactors(
                tiles,
                view[0] + ((view[2] - view[0] - 1) * column) / 4,
                view[1] + ((view[3] - view[1] - 1) * row) / 8
              );
              expect(density / factor)
                .withContext(`${density}, ${x}, ${y}, ${column}, ${row}`)
                .toBeGreaterThan(0.999);
            }
          }
        }
      }
    });

    it("reduces all tiles without a focus", function () {
      const tiles = chooseTiles(image, { density: 1, part, maxPixels: 20e6 });
      expect(new Set(tiles.map(getReductionFactor)).size).toEqual(1);
    });

    it("always keeps to the budget", function () {
      for (const maxPixels of [30e6, 8e6, 3e6, 1.1e6, 1e5, 10, 1]) {
        const tiles = chooseTiles(image, {
          density: 1,
          part,
          focus,
          maxPixels,
        });
        expect(countPixels(image, tiles)).toBeLessThanOrEqual(maxPixels);
      }
    });

    it("paints charged tiles, or nothing, once no pixel is left", function () {
      const params = { density: 8, part: [0, 0, 1000, 500], maxPixels: 0 };
      const left = { power: 1, step: 3, column: 0, row: 0 },
        right = { power: 1, step: 0, column: 1, row: 0 };
      expect(chooseTiles(image, params)).toBeNull();
      expect(chooseTiles(image, { ...params, charged: [left] })).toBeNull();
      expect(chooseTiles(image, { ...params, charged: [right, left] })).toEqual(
        [
          { ...right, boxes: [[512, 0, 1000, 500]] },
          { ...left, boxes: [[0, 0, 512, 500]] },
        ]
      );
    });
  });

  describe("parseImageReduction", function () {
    it("fills in the limits that are not given", function () {
      expect(parseImageReduction({ picturePixels: 5e6 })).toEqual({
        minPixels: 1e6,
        picturePixels: 5e6,
        pagePixels: 16e6,
        documentPixels: 16e6,
        browserJpegPixels: 12e6,
      });
      expect(parseImageReduction(undefined)).toBeNull();
    });

    it("rejects a limit that is not a number of pixels", function () {
      for (const minPixels of ["1e6", NaN, 0, -1, null, undefined]) {
        expect(() => parseImageReduction({ minPixels }))
          .withContext(minPixels)
          .toThrowError(/imageReduction.minPixels/);
      }
    });
  });

  describe("ImageTileStore", function () {
    const image = { imageKey: "7R", width: 4096, height: 4096 };
    const at = (x, y, picture = image) => [
      { image: picture, transform: [4096, 0, 0, -4096, -x, 4096 - y] },
    ];
    const canvas = {
      clip: [0, 0, 200, 200],
      offsetX: 0,
      offsetY: 0,
    };

    function createStore(limits, { width, height } = image, readRows) {
      const requests = [];
      const closed = [];
      const store = new ImageTileStore(
        {
          sendWithStream(name, { tiles }) {
            requests.push(...tiles.map(({ column, row }) => [column, row]));
            return new ReadableStream({
              start(controller) {
                for (const tile of tiles) {
                  const rect = getTileRect(width, height, tile);
                  controller.enqueue({
                    ...tile,
                    ...getStoredSize(rect, tile.step),
                    readRows: tile.power ? readRows : undefined,
                    bitmap: {
                      close: () => closed.push([tile.column, tile.row]),
                    },
                  });
                }
                controller.close();
              },
            });
          },
        },
        { ...LIMITS, ...limits }
      );
      return { store, requests, closed };
    }

    const prepare = (draw, opIdx, uses, target = canvas) =>
      new Promise(resolve => {
        if (draw.prepare(opIdx, target, uses, resolve)) {
          resolve();
        }
      });

    it("asks once for a tile, and only for missing ones", async function () {
      const { store, requests } = createStore();
      const draw1 = new ImageTileDraw(store, { pageIndex: 0 });
      await prepare(draw1, 5, at(10, 10));
      expect(requests).toEqual([[0, 0]]);
      expect(draw1.getUses(5)[0].tiles.length).toEqual(1);
      expect(draw1.getUses(6)).toEqual([]);
      draw1.close();

      const draw2 = new ImageTileDraw(store, { pageIndex: 0 });
      await prepare(draw2, 5, at(100, 10));
      expect(requests).toEqual([
        [0, 0],
        [1, 0],
      ]);
      expect(draw2.getUses(5)[0].tiles.length).toEqual(2);
      draw2.close();
    });

    it("drops the tile that was drawn the longest ago", async function () {
      const { store, requests, closed } = createStore({
        documentPixels: 140e3,
      });
      for (const x of [10, 258, 10, 514]) {
        const draw = new ImageTileDraw(store, { pageIndex: 0 });
        await prepare(draw, 5, at(x, 10));
        draw.close();
      }
      expect(requests).toEqual([
        [0, 0],
        [1, 0],
        [2, 0],
      ]);
      expect(closed).toEqual([[1, 0]]);
    });

    it("keeps the detail of the last image drawn at page size", async function () {
      const { store, requests, closed } = createStore({
        documentPixels: 205e3,
      });
      const detail = at(10, 10);
      const page = [{ image, transform: [1024, 0, 0, -1024, 0, 1024] }];
      const other = at(258, 10, { ...image, imageKey: "8R" });
      const next = at(514, 10, { ...image, imageKey: "9R" });
      for (const uses of [detail, page, other, page, next, detail]) {
        const draw = new ImageTileDraw(store, { pageIndex: 0 });
        await prepare(draw, 5, uses);
        draw.close();
      }
      expect(closed).toEqual([[1, 0]]);
      expect(requests.length).toEqual(4);
    });

    const pageAt = size => [{ image, transform: [size, 0, 0, -size, 0, size] }];

    const full = { ...canvas, clip: [0, 0, 512, 512] };

    function createWholeStore(limits) {
      const { store, requests } = createStore(limits);
      const { messageHandler } = store;
      const bitmap = {
        closed: 0,
        close() {
          this.closed++;
        },
      };
      store.messageHandler = {
        sendWithStream(name, { tiles }) {
          store.messageHandler = messageHandler;
          requests.push(...tiles.map(({ column, row }) => [column, row]));
          const { power, step } = tiles[0];
          return new ReadableStream({
            start(controller) {
              controller.enqueue({
                whole: true,
                power,
                step,
                ...getStoredSize({ width: 512, height: 512 }, step),
                bitmap,
              });
              controller.close();
            },
          });
        },
      };
      return { store, requests, bitmap };
    }

    it("paints a complete grid from one bitmap at its stored size", async () => {
      const { store, requests, bitmap } = createWholeStore({
        picturePixels: 240e3,
        documentPixels: 480 ** 2,
      });
      const draw = new ImageTileDraw(store, { pageIndex: 0 });
      await prepare(draw, 1, pageAt(512), full);
      expect(requests).toEqual([
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 1],
      ]);
      const [{ tiles }] = draw.getUses(1);
      expect(draw.errors).toEqual([]);
      expect(tiles.length).toEqual(1);
      expect(tiles[0].step).toEqual(1);
      expect(tiles[0].rect).toEqual({ x: 0, y: 0, width: 512, height: 512 });
      expect(tiles[0].imgData.bitmap).toBe(bitmap);
      draw.close();
      expect(bitmap.closed).toEqual(0);
      store.trim(480 ** 2 - 1);
      expect(bitmap.closed).toEqual(1);
    });

    it("limits full-size pages without evicting detail or reduced pages", () => {
      const { store } = createStore({ picturePixels: 2 * 512 ** 2 });
      const closed = [];
      function add(key, tile) {
        store.add(key, key, {
          whole: true,
          power: 0,
          step: 0,
          width: 512,
          height: 512,
          bitmap: { close: () => closed.push(key) },
          ...tile,
        });
      }
      add("detail", {
        whole: false,
        column: 0,
        row: 0,
        width: 258,
        height: 258,
      });
      add("reduced", { power: 1 });
      add("resized", { step: 1, width: 480, height: 480 });
      add("first");
      add("second");
      store.trim();
      expect(closed).toEqual([]);
      store.pin("first", "first");
      store.unpin("first", "first");
      add("third");
      store.trim();
      expect(closed).toEqual(["second"]);
    });

    async function pauseAtRest({ distant }) {
      if (isNodeJS) {
        pending("PDFViewer needs a document.");
      }
      const size = 512;
      const { store, bitmap, requests } = createWholeStore({
        picturePixels: 300e3,
      });
      const draw = new ImageTileDraw(store, { pageIndex: 0 });
      const ac = new AbortController();
      const eventBus = new EventBus();
      const viewer = new PDFViewer({
        container: document.createElement("div"),
        viewer: document.createElement("div"),
        eventBus,
        l10n: {},
        abortSignal: ac.signal,
      });
      const page = new PDFPageView({
        id: 1,
        renderingQueue: viewer.renderingQueue,
        eventBus,
        l10n: {},
        defaultViewport: new PageViewport({
          viewBox: [0, 0, 512, 512],
          scale: 1,
          rotation: 0,
          userUnit: 1,
        }),
      });
      const { promise, reject } = Promise.withResolvers();
      const task = {
        promise,
        get imageTilePixelLimit() {
          return draw.imageTilePixelLimit;
        },
        cancel() {
          draw.close();
          reject(new RenderingCancelledException("Cancelled"));
        },
      };
      page.pdfPage = { render: () => task };
      const painting = page._drawCanvas({});
      try {
        const uses = pageAt(size);
        uses[0].image = { imageKey: "7R", width: size, height: size };
        await prepare(draw, 1, uses, full);
        expect(draw.getUses(1)[0].tiles[0].step).toBe(0);
        expect(draw.getUses(1)[0].tiles[0].imgData.bitmap).toBe(bitmap);
        task.onContinue(() => fail("The page no longer has priority"));
        expect(page.renderingState).toBe(RenderingStates.PAUSED);
        store.add("next", "next", {
          whole: true,
          power: 0,
          step: 0,
          width: size,
          height: size,
        });
        store.pin("next", "next");
        store.trim();
        expect(bitmap.closed).toBe(0);

        viewer.setDocument({
          numPages: distant ? 4 : 2,
          getPage: () => Promise.resolve(),
          getOptionalContentConfig: () => Promise.resolve(),
        });
        const current = {
          id: 2,
          renderingState: RenderingStates.FINISHED,
          imageTilePixelLimit: 300e3,
          cancelRendering() {},
        };
        viewer._pages = [page, current];
        page.dispatchPageRender();
        if (distant) {
          viewer._pages.push(
            { id: 3, cancelRendering() {} },
            {
              id: 4,
              renderTask: { imageTilePixelLimit: 300e3 },
              cancelRendering() {},
              reset() {
                store.unpin("next", "next");
                store.trim();
              },
            }
          );
          eventBus.dispatch("pagerender", { pageNumber: 4 });
        }
        const first = { id: 2, view: current };
        const visible = {
          first,
          last: first,
          views: [first],
          ids: new Set([2]),
        };
        viewer.update = () => viewer.forceRendering(visible);
        jasmine.clock().install();
        viewer._scrollUpdate();
        expect(bitmap.closed).toBe(0);
        jasmine.clock().tick(250);
        expect(page.renderingState).toBe(RenderingStates.INITIAL);
        return { store, bitmap, uses, requests };
      } finally {
        jasmine.clock().uninstall();
        page.reset();
        viewer.setDocument(null);
        ac.abort();
        await painting;
      }
    }

    it("releases an image delivered to a paused offscreen page at rest", async () => {
      const { bitmap } = await pauseAtRest({ distant: false });
      expect(bitmap.closed).toBe(1);
    });

    it("keeps the nearer paused image for the return within one picture budget", async () => {
      const { store, bitmap, uses, requests } = await pauseAtRest({
        distant: true,
      });
      const draw = new ImageTileDraw(store, { pageIndex: 0 });
      const count = requests.length;
      await prepare(draw, 1, uses, full);
      expect(requests.length).toBe(count);
      expect(draw.getUses(1)[0].tiles[0].imgData.bitmap).toBe(bitmap);
      draw.close();
      store.trim(0);
      expect(bitmap.closed).toBe(1);
    });

    it("keeps a whole bitmap for a crop waiting on a cancelled draw", async () => {
      const { store, requests, bitmap } = createWholeStore({
        documentPixels: 1,
      });
      const page = new ImageTileDraw(store, { pageIndex: 0 });
      const crop = new ImageTileDraw(store, { pageIndex: 1 });
      page.prepare(1, full, pageAt(512), () => fail("Cancelled draw resumed"));
      const pending = prepare(crop, 1, [
        { image, transform: [512, 0, 0, -512, -300, 212] },
      ]);
      page.close();
      await pending;
      expect(requests.length).toEqual(4);
      expect(crop.getUses(1)[0].tiles[0].imgData.bitmap).toBe(bitmap);
      expect(bitmap.closed).toEqual(0);
      crop.close();
      expect(bitmap.closed).toEqual(1);
    });

    it("reuses a whole page on zoom out within the grid budget", async () => {
      const { store, requests, bitmap } = createWholeStore();
      const page = new ImageTileDraw(store, { pageIndex: 0 });
      await prepare(page, 1, pageAt(512), full);
      page.close();
      requests.length = 0;
      for (const picturePixels of [4 * 258 ** 2, 512 ** 2]) {
        store.limits.picturePixels = picturePixels;
        const draw = new ImageTileDraw(store, { pageIndex: 0 });
        await prepare(draw, 1, pageAt(256), full);
        const [{ tiles }] = draw.getUses(1);
        if (picturePixels > 512 ** 2) {
          expect(requests).toEqual([]);
          expect(tiles[0].imgData.bitmap).toBe(bitmap);
        } else {
          expect(requests).toEqual([[0, 0]]);
          expect(tiles[0].power).toEqual(4);
        }
        draw.close();
      }
    });

    it("paints only the padding from a whole page behind sharp detail", async () => {
      const { store, requests, bitmap } = createWholeStore({
        pagePixels: 10 * 260 ** 2,
      });
      const page = new ImageTileDraw(store, { pageIndex: 0 });
      await prepare(page, 1, pageAt(512), full);
      page.close();
      requests.length = 0;
      const detail = new ImageTileDraw(store, {
        pageIndex: 0,
        focus: [0, 0, 100, 100],
      });
      await prepare(detail, 1, at(100, 100));
      expect(requests).toEqual([[0, 0]]);
      const [{ tiles }] = detail.getUses(1);
      expect(tiles.map(getReductionFactor)).toEqual([1, 8]);
      expect(tiles[1].imgData.bitmap).toBe(bitmap);
      expect(tiles[1].boxes).toEqual([
        [256, 0, 512, 256],
        [0, 256, 256, 512],
        [256, 256, 512, 512],
      ]);
      expect(detail.isSharpOnlyInFocus).toBeTrue();
      await prepare(detail, 2, at(100, 100, { ...image, imageKey: "8R" }));
      expect(detail.getUses(2)[0].tiles.map(getReductionFactor)).toEqual([
        1, 1, 1, 1,
      ]);
      detail.close();
    });

    async function cachePageTiles(store, size = 2048) {
      const page = new ImageTileDraw(store, { pageIndex: 0 });
      await prepare(page, 0, pageAt(size));
      page.close();
    }

    it("zooms out with all four cached tiles at twice the density", async () => {
      const { store, requests } = createStore();
      await cachePageTiles(store, 1536);
      expect(requests).toEqual([
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 1],
      ]);
      requests.length = 0;
      const draw = new ImageTileDraw(store, { pageIndex: 0 });
      await prepare(draw, 1, pageAt(1024));
      expect(requests).toEqual([]);
      expect(draw.getUses(1)[0].tiles.map(getReductionFactor)).toEqual([
        2, 2, 2, 2,
      ]);
      draw.close();
    });

    it("skips incomplete or over-budget tiles on zoom out", async () => {
      for (const [size, readRows, limits] of [
        [2048, undefined, {}],
        [1536, 10, {}],
        [1536, undefined, { picturePixels: 260e3 }],
        [1536, undefined, { pagePixels: 520e3 }],
        [1536, undefined, { documentPixels: 260e3 }],
      ]) {
        const { store, requests } = createStore({}, image, readRows);
        const page = new ImageTileDraw(store, { pageIndex: 0 });
        await prepare(page, 0, pageAt(size));
        Object.assign(store.limits, limits);
        requests.length = 0;
        const draw = new ImageTileDraw(store, { pageIndex: 0 });
        await prepare(draw, 1, pageAt(1024));
        expect(requests).toEqual([[0, 0]]);
        expect(draw.getUses(1)[0].tiles.map(getReductionFactor)).toEqual([4]);
        draw.close();
        page.close();
      }
    });

    it("reuses the page outside the focus and sharpens it on pan", async function () {
      const { store, requests } = createStore();
      await cachePageTiles(store);
      requests.length = 0;

      const left = new ImageTileDraw(store, {
        pageIndex: 0,
        focus: [0, 0, 100, 200],
      });
      await prepare(left, 1, at(100, 10));
      expect(requests).toEqual([[0, 0]]);
      const [{ tiles }] = left.getUses(1);
      expect(tiles.map(getReductionFactor)).toEqual([1, 2]);
      expect(tiles[1].boxes).toEqual([[256, 0, 512, 256]]);
      expect(left.isSharpOnlyInFocus).toBeTrue();
      expect(left.isBlurredByErrors).toBeFalse();
      left.close();

      const right = new ImageTileDraw(store, {
        pageIndex: 0,
        focus: [160, 0, 200, 200],
      });
      await prepare(right, 1, at(100, 10));
      expect(requests).toEqual([
        [0, 0],
        [1, 0],
      ]);
      expect(right.getUses(1)[0].tiles.map(getReductionFactor)).toEqual([1, 1]);
      expect(right.isSharpOnlyInFocus).toBeFalse();
      right.close();
    });

    it("charges a shared page tile once and skips an incomplete one", async function () {
      const pagePixels = 10 * 260 ** 2;
      for (const readRows of [undefined, 10]) {
        const { store } = createStore({ pagePixels }, image, readRows);
        await cachePageTiles(store);
        const draw = new ImageTileDraw(store, {
          pageIndex: 0,
          focus: [0, 0, 100, 100],
        });
        await prepare(draw, 1, at(100, 100));
        expect(draw.getUses(1)[0].tiles.map(getReductionFactor)).toEqual(
          readRows ? [1, 1, 1, 1] : [1, 2, 2, 2]
        );
        if (!readRows) {
          await prepare(draw, 2, at(100, 100, { ...image, imageKey: "8R" }));
          expect(draw.getUses(2)[0].tiles.map(getReductionFactor)).toEqual([
            1, 1, 1, 1,
          ]);
        }
        draw.close();
      }
    });

    it("keeps the tiles that a draw still has to paint", async function () {
      const { store, closed } = createStore({ documentPixels: 1 });
      const draw1 = new ImageTileDraw(store, { pageIndex: 0 });
      await prepare(draw1, 5, at(10, 10));
      const draw2 = new ImageTileDraw(store, { pageIndex: 1 });
      await prepare(draw2, 5, at(258, 10));
      expect(closed).toEqual([]);
      expect(draw1.getUses(5)[0].tiles.length).toEqual(1);

      await prepare(draw1, 6, at(514, 10));
      expect(closed).toEqual([[0, 0]]);
      draw1.close();
      draw2.close();
      expect(closed.length).toEqual(3);
    });

    it("shares the budget of a page between its images", async function () {
      const pagePixels = 9e6;
      const { store } = createStore({ pagePixels });
      const wide = {
        ...canvas,
        clip: [0, 0, 4096, 1000],
      };
      const draw = new ImageTileDraw(store, { pageIndex: 0 });
      const powers = [];
      let pixels = 0;
      for (let opIdx = 0; opIdx < 20; opIdx++) {
        const [use] = at(10, 10);
        use.image = { ...image, imageKey: `${opIdx + 1}R` };
        await new Promise(resolve => {
          draw.prepare(opIdx, wide, [use], resolve);
        });
        const { tiles } = draw.getUses(opIdx)[0];
        powers.push(tiles[0].power);
        for (const { imgData } of tiles) {
          pixels += imgData.width * imgData.height;
        }
      }
      expect(powers[0]).toEqual(0);
      expect(powers).toEqual(powers.toSorted((a, b) => a - b));
      expect(powers.at(-1)).toBeGreaterThan(3);
      expect(pixels).toBeLessThanOrEqual(pagePixels);
      draw.close();
    });

    it("has pixels for images of any size at any power", async function () {
      for (const [width, height] of [
        [14833, 7548],
        [8203, 11633],
        [9920, 7015],
        [1, 5000],
      ]) {
        const large = { imageKey: "9R", width, height };
        const { store } = createStore({}, large);
        for (let power = 0; power < 16; power++) {
          const scale = 2 ** -power;
          const draw = new ImageTileDraw(store, { pageIndex: 0 });
          const transform = [width * scale, 0, 0, -height * scale, 0, 200];
          await prepare(draw, 5, [{ image: large, transform }]);
          expect(draw.getUses(5)[0].tiles.length)
            .withContext(`${width} x ${height}, ${power}`)
            .toBeGreaterThan(0);
          draw.close();
        }
      }
    });

    it("paints nothing after the end of the budget", async function () {
      const large = { imageKey: "", width: 14833, height: 7548 };
      const { store } = createStore({}, large);
      const draw = new ImageTileDraw(store, { pageIndex: 0 });
      const wide = {
        ...canvas,
        clip: [0, 0, 4000, 2000],
      };
      let pixels = 0,
        painted = 0;
      for (let opIdx = 0; opIdx < 80; opIdx++) {
        const use = {
          image: { ...large, imageKey: `${opIdx + 1}R` },
          transform: [4000, 0, 0, -2000, 0, 2000],
        };
        await new Promise(resolve => {
          if (draw.prepare(opIdx, wide, [use], resolve)) {
            resolve();
          }
        });
        const [{ tiles }] = draw.getUses(opIdx);
        painted += tiles.length > 0 ? 1 : 0;
        for (const { imgData } of tiles) {
          pixels += imgData.width * imgData.height;
        }
      }
      expect(pixels).toBeLessThanOrEqual(LIMITS.pagePixels);
      expect(painted).toBeGreaterThan(20);
      expect(draw.getException().errors.length).toEqual(80 - painted);
      draw.close();
    });

    it("does not use a tile of another stored size", async function () {
      const { store, requests } = createStore({ picturePixels: 6e4 });
      const widths = [];
      for (const picturePixels of [6e4, 8e6]) {
        store.limits.picturePixels = picturePixels;
        const draw = new ImageTileDraw(store, { pageIndex: 0 });
        await prepare(draw, 5, at(10, 10));
        widths.push(draw.getUses(5)[0].tiles[0].imgData.width);
        draw.close();
      }
      expect(requests).toEqual([
        [0, 0],
        [0, 0],
      ]);
      expect(widths[0]).toBeLessThan(widths[1]);
      expect(widths[1]).toEqual(258);
    });

    it("paints softer tiles where the worker failed", async function () {
      const reason = new Error("damaged");
      let failing = false;
      const { store } = createStore({ picturePixels: 6e4 });
      const { messageHandler } = store;
      store.messageHandler = {
        sendWithStream(name, request) {
          if (!failing) {
            return messageHandler.sendWithStream(name, request);
          }
          return new ReadableStream({
            start: controller => controller.error(reason),
          });
        },
      };
      const small = new ImageTileDraw(store, { pageIndex: 0 });
      await prepare(small, 5, [
        { image, transform: [1024, 0, 0, -1024, 0, 1024] },
      ]);
      expect(small.errors).toEqual([]);
      small.getUses(5);
      expect(small.isBlurredByErrors).toBeFalse();
      small.close();

      failing = true;
      store.limits.picturePixels = 8e6;
      const smaller = new ImageTileDraw(store, { pageIndex: 0 });
      await prepare(smaller, 5, [
        { image, transform: [800, 0, 0, -800, 0, 800] },
      ]);
      expect(smaller.errors).toEqual([{ imageKey: "7R", reason }]);
      expect(smaller.getUses(5)[0].tiles[0].step).toEqual(1);
      expect(smaller.isBlurredByErrors).toBeFalse();
      smaller.close();

      const draw = new ImageTileDraw(store, { pageIndex: 0 });
      await prepare(draw, 5, at(258, 10));
      expect(draw.errors).toEqual([{ imageKey: "7R", reason }]);
      const [{ power, boxes }] = draw.getUses(5)[0].tiles;
      expect(power).toEqual(2);
      expect(boxes).toEqual([[256, 0, 512, 256]]);
      expect(draw.isBlurredByErrors).toBeTrue();
      draw.close();
    });

    it("moves the focus to the canvas of a group", async function () {
      const { store } = createStore({ picturePixels: 6e6 });
      const wide = {
        width: 4096,
        height: 2000,
        clip: [0, 0, 4096, 2000],
        offsetX: 3000,
        offsetY: 0,
      };
      const draw = new ImageTileDraw(store, {
        pageIndex: 0,
        focus: [3000, 0, 3500, 500],
      });
      await new Promise(resolve => {
        draw.prepare(0, wide, at(0, 0), resolve);
      });
      const sharp = draw
        .getUses(0)[0]
        .tiles.filter(tile => getReductionFactor(tile) === 1)
        .flatMap(({ boxes }) => boxes);
      expect(sharp).toContain([0, 0, 256, 256]);
      expect(sharp).not.toContain([3072, 0, 3328, 256]);
      draw.close();
    });
  });

  describe("rendering", function () {
    const IMAGES = "/XObject << /Im 10 0 R >>";
    const PLACED = "q 580.3 0 0 469.7 10.3 10.7 cm /Im Do Q";
    const TURN = [Math.cos(0.3), Math.sin(0.3), -Math.sin(0.3), Math.cos(0.3)];

    async function createStencil() {
      return {
        dict:
          "/Type /XObject /Subtype /Image /Width 3000 /Height 2430" +
          " /ImageMask true /BitsPerComponent 1 /Filter /FlateDecode",
        data: await deflate(new Uint8Array(375 * 2430)),
      };
    }

    const createJpeg = async () => ({
      dict:
        "/Type /XObject /Subtype /Image /Width 201 /Height 133" +
        " /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode",
      data: await DefaultFileReaderFactory.fetch({
        path: `${TEST_IMAGES_PATH}tiles_baseline_420.jpg`,
      }),
    });

    it("has no seams between tiles", async function () {
      const smask = {
        dict:
          "/Type /XObject /Subtype /Image /Width 3 /Height 3 /ColorSpace" +
          " /DeviceGray /BitsPerComponent 8",
        data: new Uint8Array(9).fill(128),
      };
      const images = {
        opaque: [await createFlatImage(3000, 2430, [200, 100, 50])],
        transparent: [
          await createFlatImage(3000, 2430, [200, 100, 50], "/SMask 11 0 R"),
          smask,
        ],
        mask: [await createStencil()],
      };
      const contents = `/Half gs 0 0.5 0.5 rg ${PLACED}`;
      const resources = `${IMAGES} /ExtGState << /Half << /ca 0.5 >> >>`;
      const cases = Object.entries(images).flatMap(([name, streams]) => [
        { name, streams, limits: LIMITS, isStoredSmaller: false },
        {
          name: `${name}, stored smaller`,
          streams,
          limits: { ...LIMITS, picturePixels: 1.6e6 },
          isStoredSmaller: true,
        },
      ]);
      for (const { name, streams, limits, isStoredSmaller } of cases) {
        const { loadingTask, render, takeRequests } = await openPage(
          createPdf(contents, resources, streams),
          { imageReduction: limits }
        );
        for (const [scale, rotation] of [
          [1, 0],
          [2.37, 0],
          [2.37, 90],
          [1.83, 180],
        ]) {
          const pixels = await render({ scale, rotation });
          const inside =
            rotation === 90 ? [22, 12, 478, 588] : [12, 22, 588, 478];
          const colors = countColors(
            pixels,
            inside.map(v => Math.round(v * scale))
          );
          expect(colors.size)
            .withContext(`${name}, ${scale}, ${rotation}`)
            .toEqual(1);
          expect(colors.has("255,255,255")).toEqual(false);
        }
        const pixels = await render({
          width: 400,
          height: 400,
          scale: 2,
          transform: [...TURN, -50, -550],
        });
        const colors = countColors(pixels, [0, 0, 400, 400]);
        expect(colors.size).withContext(`${name}, turned`).toEqual(1);
        expect(colors.has("255,255,255")).toEqual(false);
        const tiles = takeRequests().flatMap(request => request.tiles);
        expect(tiles.length).toBeGreaterThan(4);
        expect(tiles.some(({ step }) => step > 0))
          .withContext(name)
          .toEqual(isStoredSmaller);

        await loadingTask.destroy();
      }
    });

    it("paints the same as from the whole image", async function () {
      const data = createPdf(
        `${PLACED} q -200 0 0 100 300 20 cm /Im Do Q` +
          " q 200 0 0 30 350 100 cm /Im Do Q" +
          " q 80 60 -60 80 200 300 cm /Im Do Q",
        IMAGES,
        [await createGradientImage(3000, 2430)]
      );
      const reduced = await openPage(data.slice());
      const whole = await openPage(data, {});
      for (const options of [
        { scale: 1 },
        { scale: 1.7, rotation: 270 },
        { scale: 4.4, width: 700, height: 600, x: 900, y: 700 },
        { scale: 3, width: 500, height: 500, transform: [...TURN, 0, -400] },
      ]) {
        const a = await reduced.render(options);
        const b = await whole.render(options);
        let different = 0;
        for (let i = 0, ii = a.data.length; i < ii; i++) {
          if (Math.abs(a.data[i] - b.data[i]) > 4) {
            different++;
          }
        }
        expect(different / a.data.length)
          .withContext(JSON.stringify(options))
          .toBeLessThan(0.01);
      }
      expect(reduced.takeRequests().length).toBeGreaterThan(0);
      expect(whole.takeRequests()).toEqual([]);

      await reduced.loadingTask.destroy();
      await whole.loadingTask.destroy();
    });

    it("paints the same as from the whole JPEG", async function () {
      const data = createPdf(PLACED, IMAGES, [await createJpeg()]);
      const whole = await openPage(data.slice(), {});
      for (const [scale, power, maxMean] of [
        [1, 0, 1],
        [0.12, 1, 4],
        [0.06, 2, 4],
      ]) {
        const reduced = await openPage(data.slice(), {
          imageReduction: { minPixels: 100 },
        });
        const checkPixels = async (size, limit) => {
          const a = await reduced.render({ scale: size });
          const b = await whole.render({ scale: size });
          let sum = 0;
          for (let i = 0, ii = a.data.length; i < ii; i++) {
            sum += Math.abs(a.data[i] - b.data[i]);
          }
          expect(sum / a.data.length)
            .withContext(size)
            .toBeLessThan(limit);
        };
        await checkPixels(scale, maxMean);
        expect(reduced.takeRequests().map(request => request.power)).toEqual([
          power,
        ]);
        if (power === 1) {
          await checkPixels(0.06, 4);
          expect(reduced.takeRequests()).toEqual([]);
        }
        await reduced.loadingTask.destroy();
      }
      await whole.loadingTask.destroy();
    });

    it("resamples across the edges of tiles", async function () {
      for (const { waveLength, picturePixels, step } of [
        { waveLength: 12, picturePixels: 8e6, step: 0 },
        { waveLength: 60, picturePixels: 2.2e6, step: 4 },
      ]) {
        const wave = i => 128 + 120 * Math.sin((i * 2 * Math.PI) / waveLength);
        const image = await createImage(2000, 1620, (row, y) => {
          for (let x = 0; x < 2000; x++) {
            row[x * 3] = wave(x);
            row[x * 3 + 1] = wave(y);
          }
        });
        const data = createPdf(PLACED, IMAGES, [image]);
        const reduced = await openPage(data.slice(), {
          imageReduction: { ...LIMITS, picturePixels },
        });
        const whole = await openPage(data, {});
        const a = await reduced.render({ scale: 2.2 });
        const b = await whole.render({ scale: 2.2 });
        const [{ tiles }] = reduced.takeRequests();
        expect(tiles.length).toEqual(8 * 7);
        expect(tiles[0].step).toEqual(step);
        expect(getMaxDifference(a, b)).withContext(step).toBeLessThanOrEqual(4);

        await reduced.loadingTask.destroy();
        await whole.loadingTask.destroy();
      }
    });

    it("asks only for what a part of the page shows", async function () {
      const { loadingTask, render, takeRequests } = await openPage(
        createPdf(PLACED, IMAGES, [await createGradientImage(6000, 4857)]),
        { imageReduction: { picturePixels: 8e6 } }
      );
      const part = { scale: 5, width: 700, height: 500, x: 100, y: 200 };
      const getTiles = (columns, rows) =>
        rows.flatMap(row =>
          columns.map(column => ({ power: 1, step: 0, column, row }))
        );
      await render(part);
      expect(takeRequests()).toEqual([
        {
          pageIndex: 0,
          imageKey: "10R",
          power: 1,
          tiles: getTiles([0, 1, 2, 3], [0, 1, 2]),
        },
      ]);
      await render(part);
      expect(takeRequests()).toEqual([]);

      await render({ ...part, x: 600 });
      expect(takeRequests()[0].tiles).toEqual(getTiles([4, 5], [0, 1, 2]));
      await loadingTask.destroy();
    });

    const createStripes = (width, height, entries) =>
      createImage(
        width,
        height,
        (row, y) => row.fill(y % 2 ? 255 : 0),
        entries
      );

    function getContrast({ data, width }, [x0, y0, x1, y1]) {
      let min = 255,
        max = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const value = data[(y * width + x) * 4];
          min = Math.min(min, value);
          max = Math.max(max, value);
        }
      }
      return max - min;
    }

    it("keeps stripes sharp next to cached padding at high zoom", async () => {
      const pdf = createPdf("600 0 0 500 0 0 cm /Im Do", IMAGES, [
        await createStripes(1200, 1000),
      ]);
      const { render, loadingTask } = await openPage(pdf);
      await render({ scale: 1 });
      const imageFocus = [900, 750, 1500, 1250];
      const pixels = await render({ scale: 4, imageFocus });
      expect(getContrast(pixels, imageFocus)).toEqual(255);
      await loadingTask.destroy();
    });

    it("keeps the focus of a turned image sharp", async function () {
      const pdf = createPdf("600 0 0 500 0 0 cm /Im Do", IMAGES, [
        await createStripes(2400, 2000),
      ]);
      const whole = await openPage(pdf.slice(), { imageReduction: null });
      const inTiles = await openPage(pdf, {
        imageReduction: { ...LIMITS, picturePixels: 2e6 },
      });
      const factors = new Set();
      for (const angle of [0, 0.001, 0.05]) {
        const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
        const params = {
          scale: 4,
          transform: [cos, sin, -sin, cos, 0, 0],
          imageFocus: [900, 750, 1500, 1250],
        };
        const expected = await whole.render(params);
        const actual = await inTiles.render(params);
        for (const { tiles } of inTiles.takeRequests()) {
          tiles.map(getReductionFactor).forEach(factor => factors.add(factor));
        }
        let total = 0;
        for (let y = 750; y < 1250; y++) {
          for (let x = 900; x < 1500; x++) {
            const i = (y * expected.width + x) * 4;
            total += Math.abs(expected.data[i] - actual.data[i]);
          }
        }
        // The canvas rounds the place of a sample to a part of a pixel.
        const rounding = angle === 0 ? 0 : 255 / 16;
        expect(total / (600 * 500))
          .withContext(angle)
          .toBeLessThanOrEqual(rounding);
      }
      expect(factors.size).toBeGreaterThan(1);
      await whole.loadingTask.destroy();
      await inTiles.loadingTask.destroy();
    });

    it("has no seams around the focus of a turned image", async function () {
      for (const opacity of [255, 100]) {
        const { loadingTask, render } = await openPage(
          createPdf("600 0 0 500 0 0 cm /Im Do", IMAGES, [
            await createFlatImage(2400, 2000, [200, 100, 50], "/SMask 11 0 R"),
            {
              dict:
                "/Type /XObject /Subtype /Image /Width 1 /Height 1" +
                " /ColorSpace /DeviceGray /BitsPerComponent 8",
              data: new Uint8Array([opacity]),
            },
          ]),
          { imageReduction: { ...LIMITS, picturePixels: 2e6 } }
        );
        const pixels = await render({
          scale: 4,
          transform: [Math.cos(0.05), Math.sin(0.05), -Math.sin(0.05), 1, 0, 0],
          imageFocus: [900, 750, 1500, 1250],
        });
        const min = [255, 255, 255],
          max = [0, 0, 0];
        for (let y = 300; y < 1700; y++) {
          for (let x = 300; x < 2100; x++) {
            for (let c = 0; c < 3; c++) {
              const value = pixels.data[(y * pixels.width + x) * 4 + c];
              min[c] = Math.min(min[c], value);
              max[c] = Math.max(max[c], value);
            }
          }
        }
        for (let c = 0; c < 3; c++) {
          expect(max[c] - min[c])
            .withContext(`${opacity}, ${c}`)
            .toBeLessThanOrEqual(2);
        }
        await loadingTask.destroy();
      }
    });

    it("charges a tile that is painted many times once", async function () {
      const placed = "q 600 0 0 500 0 0 cm /Im Do Q";
      const { loadingTask, render } = await openPage(
        createPdf(Array(4).fill(placed).join("\n"), IMAGES, [
          await createStripes(3000, 2500),
        ])
      );
      const pixels = await render({ scale: 5 });
      for (const y of [100, 1200, 2400]) {
        expect(getContrast(pixels, [100, y, 110, y + 10]))
          .withContext(y)
          .toEqual(255);
      }
      await loadingTask.destroy();
    });

    it("asks only for the tiles inside of a clip", async function () {
      const { loadingTask, render, takeRequests } = await openPage(
        createPdf(
          "q 300 200 15 15 re W n 600 0 0 500 0 0 cm /Im Do Q",
          IMAGES,
          [await createStripes(2400, 2000)]
        )
      );
      const pixels = await render({ scale: 4 });
      expect(getContrast(pixels, [1202, 1142, 1258, 1198])).toBeGreaterThan(
        200
      );
      expect(takeRequests()[0].tiles.length).toBeLessThanOrEqual(4);
      await loadingTask.destroy();
    });

    for (const [name, group] of [
      ["form", ""],
      ["transparency group", "/Group << /S /Transparency >>"],
    ]) {
      it(`asks only for the part of a ${name} inside both clips`, async function () {
        const form = {
          dict:
            "/Type /XObject /Subtype /Form /BBox [10 55 360 100]" +
            " /Matrix [1 0 0 1 125 70]" +
            ` /Resources << ${IMAGES} >> ${group}`,
          data: "600 0 0 500 0 0 cm /Im Do",
        };
        const { loadingTask, render, takeRequests } = await openPage(
          createPdf("145 110 80 280 re W n /F Do", "/XObject << /F 11 0 R >>", [
            await createStripes(1200, 1000),
            form,
          ])
        );
        const pixels = await render({ scale: 2 });
        expect(getContrast(pixels, [300, 680, 440, 740])).toBeGreaterThan(200);
        expect(takeRequests()[0].tiles).toEqual([
          { power: 0, step: 0, column: 0, row: 3 },
        ]);
        await loadingTask.destroy();
      });
    }

    it("limits an image whose mask has another shape", async function () {
      const { loadingTask, page, render, takeRequests } = await openPage(
        createPdf(PLACED, IMAGES, [
          await createFlatImage(3072, 128, [200, 100, 50], "/SMask 11 0 R"),
          {
            dict:
              "/Type /XObject /Subtype /Image /Width 128 /Height 3072" +
              " /ColorSpace /DeviceGray /BitsPerComponent 8",
            data: new Uint8Array(128 * 3072).fill(255),
          },
        ])
      );
      const pixels = await render({ x: 200, y: 200, width: 120, height: 120 });
      expect([...countColors(pixels, [0, 0, 120, 120]).keys()]).toEqual([
        "200,100,50",
      ]);
      expect(takeRequests().length).toEqual(1);
      const [[, image]] = page.objs;
      expect([image.reduced, image.width, image.height]).toEqual([
        true,
        3072,
        3072,
      ]);
      await loadingTask.destroy();
    });

    it("tells that a truncated image has no pixels for a part", async () => {
      const image = await createFlatImage(1201, 1001, [200, 100, 50]);
      image.data = image.data.slice(0, image.data.length / 3);
      const { loadingTask, page, render, canvasFactory } = await openPage(
        createPdf("600 0 0 500 0 0 cm /Im Do", IMAGES, [image]),
        { imageReduction: LIMITS, verbosity: 0 }
      );
      await expectAsync(
        render({ scale: 2, width: 200, height: 200, x: 100, y: 790 })
      ).toBeRejectedWithError(MissingImagesException, /10R/);

      const { canvas, context } = canvasFactory.create(1200, 1000);
      const renderTask = page.render({
        canvas,
        viewport: page.getViewport({ scale: 2 }),
      });
      await renderTask.promise;
      const { data: pixel } = context.getImageData(100, 100, 1, 1);
      expect([...pixel]).toEqual([200, 100, 50, 255]);
      expect(renderTask.imageErrors.map(({ imageKey }) => imageKey)).toEqual([
        "10R",
      ]);
      await loadingTask.destroy();
    });

    it("decodes a tile once for two renders at once", async function () {
      const { loadingTask, render, takeRequests } = await openPage(
        createPdf("600 0 0 500 0 0 cm /Im Do", IMAGES, [
          await createStripes(2400, 2000),
        ])
      );
      const [, cropped] = await Promise.all([
        render({ scale: 4 }),
        render({ scale: 4, width: 510, height: 510, x: 400, y: 400 }),
      ]);
      const keys = takeRequests().flatMap(({ tiles }) =>
        tiles.map(({ column, row }) => `${column}_${row}`)
      );
      expect(keys.length).toEqual(10 * 8);
      expect(new Set(keys).size).toEqual(10 * 8);
      expect(getContrast(cropped, [0, 0, 510, 510])).toEqual(255);
      await loadingTask.destroy();
    });

    for (const cancelled of ["first", "second"]) {
      it(`shares the tiles of two renders, and cancels the ${cancelled}`, async () => {
        const { canvasFactory, loadingTask, page, render, takeRequests } =
          await openPage(
            createPdf("600 0 0 500 0 0 cm /Im Do", IMAGES, [
              await createStripes(2400, 2000),
            ])
          );
        const pdfDocument = await loadingTask.promise;
        const startRender = () => {
          const { canvas, context } = canvasFactory.create(2400, 2000);
          const renderTask = page.render({
            canvas,
            viewport: page.getViewport({ scale: 4 }),
          });
          return { context, renderTask };
        };
        const first = startRender(),
          second = startRender();
        const [ended, kept] =
          cancelled === "first" ? [first, second] : [second, first];
        loadingTask._worker.port.addEventListener("message", ({ data }) => {
          if (data.chunk?.column === 0) {
            ended.renderTask.cancel();
          }
        });
        await expectAsync(ended.renderTask.promise).toBeRejectedWithError(
          RenderingCancelledException
        );
        await kept.renderTask.promise;
        const pixels = kept.context.getImageData(0, 0, 2400, 2000);
        expect(getContrast(pixels, [1000, 1900, 1010, 1910])).toEqual(255);

        takeRequests();
        await pdfDocument.cleanup();
        await render({ scale: 4 });
        expect(takeRequests()[0]?.tiles.length).toEqual(10 * 8);
        await loadingTask.destroy();
      });
    }

    it("uses the size of an image for a mask without one", async function () {
      const { loadingTask, render, takeRequests } = await openPage(
        createPdf("600 0 0 500 0 0 cm /Im Do", IMAGES, [
          await createFlatImage(1201, 1001, [200, 100, 50], "/SMask 11 0 R"),
          {
            dict:
              "/Type /XObject /Subtype /Image /Height 1001" +
              " /ColorSpace /DeviceGray /BitsPerComponent 8",
            data: new Uint8Array(1201 * 1001).fill(255),
          },
        ]),
        { imageReduction: LIMITS, verbosity: 0 }
      );
      await render({ width: 80, height: 80 });
      expect(takeRequests().length).toEqual(1);
      await loadingTask.destroy();
    });

    it("limits each use of an image, and all uses of a draw", async function () {
      const image = { width: 3240, height: 2700 };
      const data = await createFlatImage(
        image.width,
        image.height,
        [200, 100, 50]
      );
      const clipped = [
        [0, 0],
        [300, 0],
        [0, 250],
        [300, 250],
      ].map(
        ([x, y]) => `q ${x} ${y} 300 250 re W n 600 0 0 500 0 0 cm /Im Do Q`
      );
      const placed = [
        "q 1200 0 0 1000 0 0 cm /Im Do Q",
        "q 1200 0 0 1000 -600 -500 cm /Im Do Q",
        "q 900 0 0 800 -300 -300 cm /Im Do Q",
      ];
      const [picturePixels, pagePixels] = [1e6, 2.5e6];
      for (const contents of [clipped, placed]) {
        const { loadingTask, render, takeRequests } = await openPage(
          createPdf(contents.join("\n"), IMAGES, [data]),
          { imageReduction: { ...LIMITS, picturePixels, pagePixels } }
        );
        const pixels = await render({ scale: 5.4 });
        const costs = takeRequests().map(({ tiles }) =>
          countPixels(image, tiles)
        );
        expect(Math.max(...costs)).toBeLessThanOrEqual(picturePixels);
        expect(costs.reduce((sum, cost) => sum + cost)).toBeLessThanOrEqual(
          pagePixels
        );
        expect([...countColors(pixels, [0, 0, 3240, 2700]).keys()]).toEqual([
          "200,100,50",
        ]);
        await loadingTask.destroy();
      }
    });

    it("keeps each copy and clipped part of an image sharp", async function () {
      const createBands = async (width, height, rows) => [
        await createImage(width, height, (row, y) =>
          row.fill(Math.floor(y / rows) % 2 ? 255 : 0)
        ),
      ];
      const createStrips = count =>
        Array.from(
          { length: count },
          (_, i) =>
            `q 0 ${(500 * (count - i - 1)) / count} 600 ${500 / count} re W n` +
            " 600 0 0 500 0 0 cm /Im Do Q"
        );
      const strips = createStrips(3);
      for (const [name, images, contents, options, areas] of [
        [
          "copies",
          await createBands(3940, 2228, 8),
          [
            "q 0 180 600 140 re W n 563 0 0 318 0 2 cm /Im Do Q",
            "q 563 0 0 318 0 370 cm /Im Do Q",
            "q 250 0 0 141 175 20 cm /Im Do Q",
          ],
          { scale: 7 },
          [
            [2100, 210, 2110, 274],
            [2100, 1575, 2110, 1639],
            [2100, 2555, 2110, 2619],
          ],
        ],
        [
          "strips before the focus",
          [await createStripes(3600, 3000)],
          createStrips(6),
          { scale: 6, imageFocus: [900, 1580, 2700, 2920] },
          [
            [1800, 2400, 1810, 2464],
            [1800, 2820, 1810, 2884],
          ],
        ],
        [
          "a strip painted twice",
          await createBands(4400, 3666, 4),
          [strips[0], ...strips],
          { scale: 4 },
          [
            [1200, 160, 1210, 224],
            [1200, 1600, 1210, 1664],
            [1200, 1880, 1210, 1944],
          ],
        ],
      ]) {
        const { loadingTask, render } = await openPage(
          createPdf(contents.join("\n"), IMAGES, images)
        );
        const pixels = await render(options);
        for (const area of areas) {
          expect(getContrast(pixels, area))
            .withContext(`${name}, ${area}`)
            .toBeGreaterThan(200);
        }
        await loadingTask.destroy();
      }
    });

    it("keeps a small clipped part of an image sharp", async function () {
      const { loadingTask, render, takeRequests } = await openPage(
        createPdf(
          "q 300 180 30 40 re W n 600 0 0 500 0 0 cm /Im Do Q",
          IMAGES,
          [await createStripes(2400, 2000)]
        ),
        { imageReduction: { ...LIMITS, picturePixels: 2e6 } }
      );
      const pixels = await render({ scale: 4 });
      expect(getContrast(pixels, [1210, 1130, 1310, 1270])).toEqual(255);
      expect(new Set(takeRequests()[0].tiles.map(getReductionFactor))).toEqual(
        new Set([1])
      );
      await loadingTask.destroy();
    });

    it("paints a smaller copy from the tiles of the first one", async () => {
      const image = { width: 1970, height: 986 };
      const { loadingTask, render, takeRequests } = await openPage(
        createPdf(
          [
            "q 600 0 0 300 0 0 cm /Im Do Q",
            "q 250 0 0 125 100 350 cm /Im Do Q",
          ].join("\n"),
          IMAGES,
          [
            await createImage(image.width, image.height, (row, y) =>
              row.fill((y >> 3) % 2 ? 255 : 0)
            ),
          ]
        ),
        { imageReduction: { ...LIMITS, picturePixels: 2.01e6 } }
      );
      const pixels = await render({ scale: 3.5 });
      const tiles = takeRequests().flatMap(request => request.tiles);
      expect(countPixels(image, tiles)).toBeLessThanOrEqual(2.01e6);
      expect(getContrast(pixels, [600, 200, 620, 240])).toBeGreaterThan(240);
      await loadingTask.destroy();
    });

    it("averages the tiles of the first copy in a much smaller one", async () => {
      const wide = await createStripes(1970, 986),
        tall = await createStripes(1000, 2004);
      for (const [image, scale, first, second, area] of [
        [wide, 3.5, "600 0 0 300", "100 0 0 50", [400, 400, 650, 500]],
        [wide, 3.5, "600 0 0 300", "281 0 0 140", [400, 400, 650, 500]],
        [wide, 3.5, "600 0 0 300", "300 0 0 87", [400, 400, 650, 500]],
        [tall, 4, "250 0 0 501", "125 0 0 250.25", [1300, 100, 1310, 1000]],
      ]) {
        const { loadingTask, render } = await openPage(
          createPdf(
            [
              `q ${first} 0 0 cm /Im Do Q`,
              `q ${second} ${image === tall ? "300 249.75" : "100 350"} cm /Im Do Q`,
            ].join("\n"),
            IMAGES,
            [image]
          ),
          { imageReduction: { ...LIMITS, picturePixels: 2.2e6 } }
        );
        const pixels = await render({ scale });
        expect(getContrast(pixels, area)).withContext(second).toBeLessThan(50);
        await loadingTask.destroy();
      }
    });

    it("does not paint the rows that a tile lacks", async function () {
      const [width, height] = [2400, 2000];
      const image = {
        dict:
          `/Type /XObject /Subtype /Image /Width ${width} /Height ${height}` +
          " /ColorSpace /DeviceRGB /BitsPerComponent 8",
        data: new Uint8Array(width * 1060 * 3).fill(120),
      };
      const place = clip =>
        `0 0 1 rg 0 0 600 500 re f q ${clip} re W n` +
        " 600 0 0 500 0 0 cm /Im Do Q";
      const params = {
        imageReduction: { ...LIMITS, picturePixels: 1.3e6 },
        verbosity: 0,
      };
      const unread = await openPage(
        createPdf(place("300 155 30 20"), IMAGES, [image]),
        params
      );
      await expectAsync(unread.render({ scale: 4 })).toBeRejectedWithError(
        MissingImagesException,
        /10R/
      );
      await unread.loadingTask.destroy();

      const partly = await openPage(
        createPdf(place("0 0 600 500"), IMAGES, [image]),
        params
      );
      for (const scale of [1, 4]) {
        const pixels = await partly.render({ scale });
        const colors = countColors(pixels, [0, 0, pixels.width, pixels.height]);
        expect([...colors.keys()].sort())
          .withContext(scale)
          .toEqual(["0,0,255", "120,120,120"]);
        expect(colors.get("120,120,120") / (pixels.width * pixels.height))
          .withContext(scale)
          .toBeCloseTo(1060 / height, 2);
      }
      await expectAsync(
        partly.render({ scale: 4, width: 100, height: 60, x: 0, y: 1200 })
      ).toBeRejectedWithError(MissingImagesException, /10R/);
      await partly.loadingTask.destroy();
    });

    it("does not paint past the rows of the file from a smaller tile", async () => {
      const [width, height, rows] = [9600, 8000, 4260];
      const { canvasFactory, loadingTask, page, render } = await openPage(
        createPdf(
          "0 0 1 rg 0 0 600 500 re f q 600 0 0 500 0 0 cm /Im Do Q",
          IMAGES,
          [
            {
              dict:
                `/Type /XObject /Subtype /Image /Width ${width}` +
                ` /Height ${height} /ColorSpace /DeviceGray` +
                " /BitsPerComponent 8",
              data: new Uint8Array(width * rows).fill(120),
            },
          ]
        ),
        { imageReduction: LIMITS, verbosity: 0 }
      );
      await render({ scale: 0.03 });
      const { canvas, context } = canvasFactory.create(100, 80);
      await expectAsync(
        page.render({
          canvas,
          viewport: page.getViewport({ scale: 16 }),
          transform: [1, 0, 0, 1, 0, -4440],
        }).promise
      ).toBeRejectedWithError(MissingImagesException, /10R/);
      expect([...context.getImageData(30, 20, 1, 1).data]).toEqual([
        0, 0, 255, 255,
      ]);
      await loadingTask.destroy();
    });

    it("reports the picture limit only for a tiled draw", async () => {
      const { canvasFactory, loadingTask, page } = await openPage(
        createPdf("250 0 0 500 0 0 cm /Im Do", IMAGES, [
          await createFlatImage(1200, 1000, [200, 100, 50]),
        ]),
        { imageReduction: { ...LIMITS, picturePixels: 750_000 } }
      );
      const { canvas } = canvasFactory.create(300, 500);
      const viewport = page.getViewport({ scale: 1 });
      for (const [x, limit] of [
        [0, 750_000],
        [300, null],
      ]) {
        const task = page.render({
          canvas,
          viewport,
          transform: [1, 0, 0, 1, -x, 0],
        });
        await task.promise;
        expect(task.imageTilePixelLimit).toBe(limit);
      }
      await loadingTask.destroy();
    });

    it("tells whether only the focus is sharp", async function () {
      const { canvasFactory, loadingTask, page } = await openPage(
        createPdf(
          [2, 1, 0]
            .map(
              i =>
                `q 0 ${(500 * i) / 3} 600 ${500 / 3} re W n` +
                " 600 0 0 500 0 0 cm /Im Do Q"
            )
            .join("\n"),
          IMAGES,
          [await createFlatImage(3600, 3000, [200, 100, 50])]
        ),
        { imageReduction: { ...LIMITS, pagePixels: 9e6 } }
      );
      const isSharpOnlyIn = async imageFocus => {
        const viewport = page.getViewport({ scale: 6 });
        const { canvas } = canvasFactory.create(3600, 3000);
        const task = page.render({ canvas, viewport, imageFocus });
        await task.promise;
        return task.isSharpOnlyInFocus;
      };
      expect(await isSharpOnlyIn(null)).toBeFalse();
      expect(await isSharpOnlyIn([900, 100, 2700, 800])).toBeTrue();
      expect(await isSharpOnlyIn([0, 0, 3600, 3000])).toBeFalse();
      expect(await isSharpOnlyIn([3700, 0, 3800, 100])).toBeFalse();
      await loadingTask.destroy();
    });

    it("does not take an enlarged copy for a soft one", async function () {
      const { canvasFactory, loadingTask, page, takeRequests } = await openPage(
        createPdf(
          [
            "q 240 0 0 160 0 340 cm /Im Do Q",
            "q 480 0 0 320 0 0 cm /Im Do Q",
          ].join("\n"),
          IMAGES,
          [await createFlatImage(1500, 1000, [200, 100, 50])]
        )
      );
      const task = page.render({
        canvas: canvasFactory.create(2400, 2000).canvas,
        viewport: page.getViewport({ scale: 4 }),
        imageFocus: [0, 0, 960, 640],
      });
      await task.promise;
      const tiles = takeRequests().flatMap(request => request.tiles);
      expect(new Set(tiles.map(getReductionFactor))).toEqual(new Set([1]));
      expect(task.isSharpOnlyInFocus).toBeFalse();
      await loadingTask.destroy();
    });

    it("asks for nothing more after both renders are cancelled", async () => {
      const { canvasFactory, loadingTask, page, takeRequests } = await openPage(
        createPdf("600 0 0 500 0 0 cm /Im Do", IMAGES, [
          await createStripes(2400, 2000),
        ])
      );
      const pdfDocument = await loadingTask.promise;
      const startCrop = x =>
        page.render({
          canvas: canvasFactory.create(1200, 2000).canvas,
          viewport: page.getViewport({ scale: 4 }),
          transform: [1, 0, 0, 1, -x, 0],
        });
      const first = startCrop(0),
        second = startCrop(600);
      loadingTask._worker.port.addEventListener("message", ({ data }) => {
        if (data.chunk?.column === 0) {
          first.cancel();
        } else if (data.chunk?.column === 5 && data.chunk.row === 3) {
          second.cancel();
        }
      });
      for (const { promise } of [first, second]) {
        await expectAsync(promise).toBeRejectedWithError(
          RenderingCancelledException
        );
      }
      expect(takeRequests().length).toEqual(2);
      await pdfDocument.cleanup();
      expect(takeRequests().length).toEqual(0);
      await loadingTask.destroy();
    });

    it("joins a turned image within its limit", async function () {
      const { canvasFactory, loadingTask, render } = await openPage(
        createPdf("300 0 0 250 0 0 cm /Im Do", IMAGES, [
          await createFlatImage(1200, 1000, [200, 100, 50]),
        ]),
        { imageReduction: { ...LIMITS, picturePixels: 5e5 } }
      );
      const live = new Map();
      let most = 0;
      const { create, destroy } = canvasFactory;
      canvasFactory.create = (width, height) => {
        const entry = create.call(canvasFactory, width, height);
        live.set(entry, width * height);
        most = Math.max(
          most,
          [...live.values()].reduce((sum, pixels) => sum + pixels, 0)
        );
        return entry;
      };
      canvasFactory.destroy = entry => {
        live.delete(entry);
        destroy.call(canvasFactory, entry);
      };
      await render({
        scale: 4,
        width: 1200,
        height: 1000,
        transform: [
          Math.cos(0.05),
          Math.sin(0.05),
          -Math.sin(0.05),
          1,
          0,
          -900,
        ],
        imageFocus: [550, 450, 650, 550],
      });
      const tilePixels = 260 * 260;
      expect(most).toBeLessThanOrEqual(1200 * 1000 + 5e5 + tilePixels);
      await loadingTask.destroy();
    });

    it("does not paint a softer tile for rows that it lacks", async () => {
      const image = await createFlatImage(1200, 1000, [200, 100, 50]);
      const { loadingTask, render, takeRequests } = await openPage(
        createPdf(
          "0 0 1 rg 0 0 600 500 re f q 600 0 0 500 0 0 cm /Im Do Q",
          IMAGES,
          [{ ...image, data: image.data.slice(0, image.data.length / 4) }]
        ),
        { imageReduction: LIMITS, verbosity: 0 }
      );
      await render({ scale: 0.5 });
      expect(takeRequests().length).toEqual(1);
      await expectAsync(
        render({ scale: 2, width: 100, height: 100, x: 500, y: 780 })
      ).toBeRejectedWithError(MissingImagesException, /10R/);
      await loadingTask.destroy();
    });

    it("asks for nothing under an empty clip", async function () {
      const image = await createFlatImage(1200, 1000, [200, 100, 50]);
      const { loadingTask, render, takeRequests } = await openPage(
        createPdf(
          "q 400 400 1 1 re W n 100 100 1 1 re W n" +
            " 600 0 0 500 0 0 cm /Im Do Q",
          IMAGES,
          [{ ...image, data: image.data.slice(0, 20) }]
        ),
        { imageReduction: LIMITS, verbosity: 0 }
      );
      await render({ scale: 2 });
      expect(takeRequests()).toEqual([]);
      await loadingTask.destroy();
    });

    it("keeps the images whole without the option", async function () {
      const { loadingTask, page, render, takeRequests } = await openPage(
        createPdf(PLACED, IMAGES, [await createGradientImage(3000, 2430)]),
        {}
      );
      await render({});
      const images = [...page.objs].map(([, image]) => image);
      expect(images.length).toEqual(1);
      expect(images[0].reduced).toBeUndefined();
      expect(images[0].width).toEqual(3000);
      expect(images[0].height).toEqual(2430);
      expect(takeRequests()).toEqual([]);
      await loadingTask.destroy();
    });

    it("paints an image and a mask many times", async function () {
      const small = {
        dict:
          "/Type /XObject /Subtype /Image /Width 8 /Height 1" +
          " /ImageMask true /BitsPerComponent 1",
        data: new Uint8Array(1),
      };
      const at = (name, size, x, y) =>
        `q ${size} 0 0 ${size} ${x} ${y} cm /${name} Do Q`;
      const places = Array.from({ length: 12 }, (_, i) => i * 45 + 20);
      const { loadingTask, render, takeRequests } = await openPage(
        createPdf(
          [
            "0 0 1 rg",
            ...places.map(x => at("Im", 40, x, 400)),
            ...places.map(x => at("Mask", 40, x, 300)),
            ...places.map((x, i) =>
              at(i % 2 ? "Mask" : "Small", 30 + i / 4, x, 200)
            ),
          ].join("\n"),
          "/XObject << /Im 10 0 R /Mask 11 0 R /Small 12 0 R >>",
          [
            await createFlatImage(3000, 2430, [200, 100, 50]),
            await createStencil(),
            small,
          ]
        )
      );
      const pixels = await render({});
      for (const x of places) {
        for (const [y, color] of [
          [80, "200,100,50"],
          [180, "0,0,255"],
          [280, "0,0,255"],
        ]) {
          expect([...countColors(pixels, [x + 2, y, x + 28, y + 15]).keys()])
            .withContext(`${x}, ${y}`)
            .toEqual([color]);
        }
      }
      const keys = takeRequests().map(({ imageKey }) => imageKey);
      expect(new Set(keys)).toEqual(new Set(["10R", "11R"]));
      await loadingTask.destroy();
    });

    it("reduces an image whose operator cannot wait", async function () {
      const cell = {
        dict:
          "/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1" +
          " /BBox [0 0 100 100] /XStep 100 /YStep 100" +
          ` /Resources << ${IMAGES} >>`,
        data: "100 0 0 100 0 0 cm /Im Do",
      };
      const { loadingTask, page, render, takeRequests } = await openPage(
        createPdf(
          "/Pattern cs /P scn 0 0 300 500 re f" +
            " q 200 0 0 200 350 20 cm /Im Do Q",
          `${IMAGES} /Pattern << /P 11 0 R >>`,
          [await createFlatImage(4000, 3000, [200, 100, 50]), cell]
        )
      );
      const pixels = await render({});
      for (const box of [
        [5, 5, 295, 495],
        [355, 300, 545, 475],
      ]) {
        expect([...countColors(pixels, box).keys()]).toEqual(["200,100,50"]);
      }
      expect(takeRequests().length).toEqual(1);
      const images = [];
      for (const [, image] of page.objs) {
        images.push([!!image.reduced, image.width, image.height]);
      }
      expect(images).toEqual(
        jasmine.arrayWithExactContents([
          [false, 3250, 2438],
          [true, 4000, 3000],
        ])
      );
      await loadingTask.destroy();
    });

    it("uses a canvas of the drawn part for a group", async function () {
      const group = {
        dict:
          "/Type /XObject /Subtype /Form /BBox [0 0 600 500]" +
          ` /Resources << ${IMAGES} >>` +
          " /Group << /S /Transparency /I true /CS /DeviceRGB >>",
        data: PLACED,
      };
      const maskGroup = {
        ...group,
        dict: group.dict.replace("DeviceRGB", "DeviceGray"),
      };
      const { canvasFactory, loadingTask, render, takeRequests } =
        await openPage(
          createPdf(
            "/G gs /Group Do",
            "/XObject << /Group 11 0 R >> /ExtGState <<" +
              " /G << /ca 0.5 /SMask << /S /Luminosity /G 12 0 R >> >> >>",
            [
              await createFlatImage(6000, 4857, [255, 255, 255]),
              group,
              maskGroup,
            ]
          )
        );
      const create = spyOn(canvasFactory, "create").and.callThrough();
      await render({ scale: 5, width: 400, height: 300, x: 500, y: 600 });
      const sizes = create.calls.allArgs();
      const isPart = ([w, h]) => w === 400 && h === 300;
      expect(sizes.filter(isPart).length)
        .withContext(JSON.stringify(sizes))
        .toBeGreaterThanOrEqual(3);
      expect(
        sizes.filter(size => !isPart(size) && size[0] * size[1] > 260 * 260)
      ).toEqual([]);
      expect(takeRequests().flatMap(({ tiles }) => tiles).length).toEqual(
        3 * 2
      );
      await loadingTask.destroy();
    });

    it("reports an image that cannot be decoded", async function () {
      const jpeg = await createJpeg();
      toArithmeticCoding(jpeg.data);
      const { loadingTask, page, canvasFactory } = await openPage(
        createPdf(`${PLACED} 0 0 1 rg 0 0 5 5 re f`, IMAGES, [jpeg]),
        { imageReduction: { minPixels: 100 }, verbosity: 0 }
      );
      const { canvas, context } = canvasFactory.create(600, 500);
      const renderTask = page.render({
        canvas,
        viewport: page.getViewport({ scale: 1 }),
      });
      await expectAsync(renderTask.promise).toBeRejectedWithError(
        MissingImagesException,
        /10R/
      );
      const { data: pixel } = context.getImageData(2, 497, 1, 1);
      expect([...pixel]).toEqual([0, 0, 255, 255]);
      expect(renderTask.imageErrors.map(({ imageKey }) => imageKey)).toEqual([
        "10R",
      ]);
      await loadingTask.destroy();
    });

    it("stops the decoding for a cancelled draw", async function () {
      if (!isNodeJS) {
        pending("The clock of a worker cannot be changed.");
      }
      const { canvasFactory, loadingTask, page, takeRequests } = await openPage(
        createPdf(PLACED, IMAGES, [await createGradientImage(2000, 6000)])
      );
      const { canvas } = canvasFactory.create(1800, 1500);
      let now = 0;
      spyOn(performance, "now").and.callFake(() => (now += 1000));
      const decodingEnded = Promise.withResolvers();
      const { finish } = WorkerTask.prototype;
      spyOn(WorkerTask.prototype, "finish").and.callFake(function () {
        finish.call(this);
        if (this.name.startsWith("GetImageTiles")) {
          decodingEnded.resolve();
        }
      });
      const messages = [];
      let end = Infinity;
      const renderTask = page.render({
        canvas,
        viewport: page.getViewport({ scale: 3 }),
      });
      loadingTask._worker.port.addEventListener("message", ({ data }) => {
        messages.push(data);
        if (data.chunk?.column === 0) {
          renderTask.cancel();
          end = now;
        }
      });
      await expectAsync(renderTask.promise).toBeRejectedWithError(
        RenderingCancelledException
      );
      await decodingEnded.promise;
      expect(now - end).toBeLessThan(5000);
      await loadingTask.destroy();

      expect(takeRequests()[0].tiles.length).toBeGreaterThan(2);
      expect(
        messages.filter(({ chunk }) => chunk?.bitmap || chunk?.data).length
      ).toBeLessThan(3);
      const reasons = messages.map(({ reason }) => reason?.message);
      expect(reasons).toContain(
        "The draw that waited for image tiles has ended."
      );
    });
  });
});
