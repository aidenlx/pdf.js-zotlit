/* Copyright 2021 Mozilla Foundation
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

import { EventBus } from "../../web/event_utils.js";
import { isNodeJS } from "../../src/shared/util.js";
import { OutputScale } from "../../src/display/display_utils.js";
import { PDFPageDetailView } from "../../web/pdf_page_detail_view.js";
import { PDFPageViewBuffer } from "../../web/pdf_viewer.js";
import { PDFRenderingQueue } from "../../web/pdf_rendering_queue.js";
import { RenderingStates } from "../../web/renderable_view.js";

describe("PDFViewer", function () {
  it("limits the padding of a large tiled draw and keeps the visible area", async () => {
    if (isNodeJS) {
      pending("document.createElement is not supported in Node.js.");
    }
    const ratio = 2;
    spyOnProperty(OutputScale, "pixelRatio", "get").and.returnValue(ratio);
    const draw = async (start, limit, maxPixels = 2e6) => {
      let result;
      const pageView = {
        div: document.createElement("div"),
        eventBus: new EventBus(),
        viewport: { width: 2000, height: 2000, scale: 1 },
        capCanvasAreaFactor: -1,
        maxCanvasPixels: maxPixels * ratio ** 2,
        imageTilePixelLimit: null,
        pdfPage: {
          render({ canvas, imageFocus }) {
            result = [canvas.width, canvas.height, ...imageFocus];
            return { promise: Promise.resolve() };
          },
        },
        _ensureCanvasWrapper() {
          return this.div;
        },
        _getRenderingContext: canvas => ({ canvas }),
        _refreshAnnotationLayer() {},
      };
      const detail = new PDFPageDetailView({ pageView });
      pageView.detailView = detail;
      detail.update({
        visibleArea: {
          minX: start,
          minY: start,
          maxX: start + 400,
          maxY: start + 320,
        },
      });
      pageView.imageTilePixelLimit = limit && limit * ratio ** 2;
      await detail.draw();
      return result;
    };
    const pixels = values => values.map(value => value * ratio);
    expect(await draw(500, null)).toEqual(
      pixels([1200, 960, 400, 320, 800, 640])
    );
    expect(await draw(500, 1e6)).toEqual(pixels([500, 400, 50, 40, 450, 360]));
    expect(await draw(0, 1e6)).toEqual(pixels([800, 640, 0, 0, 400, 320]));
    expect(await draw(500, 1e5, 128000)).toEqual(
      pixels([400, 320, 0, 0, 400, 320])
    );
  });

  it("pre-renders a neighbor of a tiled page only while scrolling", () => {
    const queue = new PDFRenderingQueue();
    const page = { id: 1, renderingState: RenderingStates.FINISHED };
    const next = { id: 2, renderingState: RenderingStates.INITIAL };
    const first = { id: page.id, view: page };
    const visible = { first, last: first, views: [first] };
    const priority = scrolling =>
      queue.getHighestPriority(
        visible,
        [page, next],
        true,
        false,
        false,
        scrolling
      );
    expect(priority(false)).toBe(next);
    page.imageTilePixelLimit = 8e6;
    expect(priority(false)).toBeNull();
    expect(priority(true)).toBe(next);
  });

  describe("PDFPageViewBuffer", function () {
    function createViewsMap(startId, endId) {
      const map = new Map();

      for (let id = startId; id <= endId; id++) {
        map.set(id, {
          id,
          destroy: () => {},
        });
      }
      return map;
    }

    it("handles `push` correctly", function () {
      const buffer = new PDFPageViewBuffer(3);

      const viewsMap = createViewsMap(1, 5),
        iterator = viewsMap.values();

      for (let i = 0; i < 3; i++) {
        const view = iterator.next().value;
        buffer.push(view);
      }
      // Ensure that the correct views are inserted.
      expect([...buffer]).toEqual([
        viewsMap.get(1),
        viewsMap.get(2),
        viewsMap.get(3),
      ]);

      for (let i = 3; i < 5; i++) {
        const view = iterator.next().value;
        buffer.push(view);
      }
      // Ensure that the correct views are evicted.
      expect([...buffer]).toEqual([
        viewsMap.get(3),
        viewsMap.get(4),
        viewsMap.get(5),
      ]);
    });

    it("handles `resize` correctly", function () {
      const buffer = new PDFPageViewBuffer(5);

      const viewsMap = createViewsMap(1, 5),
        iterator = viewsMap.values();

      for (let i = 0; i < 5; i++) {
        const view = iterator.next().value;
        buffer.push(view);
      }
      // Ensure that keeping the size constant won't evict any views.
      buffer.resize(5);

      expect([...buffer]).toEqual([
        viewsMap.get(1),
        viewsMap.get(2),
        viewsMap.get(3),
        viewsMap.get(4),
        viewsMap.get(5),
      ]);

      // Ensure that increasing the size won't evict any views.
      buffer.resize(10);

      expect([...buffer]).toEqual([
        viewsMap.get(1),
        viewsMap.get(2),
        viewsMap.get(3),
        viewsMap.get(4),
        viewsMap.get(5),
      ]);

      // Ensure that decreasing the size will evict the correct views.
      buffer.resize(3);

      expect([...buffer]).toEqual([
        viewsMap.get(3),
        viewsMap.get(4),
        viewsMap.get(5),
      ]);
    });

    it("handles `resize` correctly, with `idsToKeep` provided", function () {
      const buffer = new PDFPageViewBuffer(5);

      const viewsMap = createViewsMap(1, 5),
        iterator = viewsMap.values();

      for (let i = 0; i < 5; i++) {
        const view = iterator.next().value;
        buffer.push(view);
      }
      // Ensure that keeping the size constant won't evict any views,
      // while re-ordering them correctly.
      buffer.resize(5, new Set([1, 2]));

      expect([...buffer]).toEqual([
        viewsMap.get(3),
        viewsMap.get(4),
        viewsMap.get(5),
        viewsMap.get(1),
        viewsMap.get(2),
      ]);

      // Ensure that increasing the size won't evict any views,
      // while re-ordering them correctly.
      buffer.resize(10, new Set([3, 4, 5]));

      expect([...buffer]).toEqual([
        viewsMap.get(1),
        viewsMap.get(2),
        viewsMap.get(3),
        viewsMap.get(4),
        viewsMap.get(5),
      ]);

      // Ensure that decreasing the size will evict the correct views,
      // while re-ordering the remaining ones correctly.
      buffer.resize(3, new Set([1, 2, 5]));

      expect([...buffer]).toEqual([
        viewsMap.get(1),
        viewsMap.get(2),
        viewsMap.get(5),
      ]);
    });

    it("handles `has` correctly", function () {
      const buffer = new PDFPageViewBuffer(3);

      const viewsMap = createViewsMap(1, 2),
        iterator = viewsMap.values();

      for (let i = 0; i < 1; i++) {
        const view = iterator.next().value;
        buffer.push(view);
      }
      expect(buffer.has(viewsMap.get(1))).toBeTrue();
      expect(buffer.has(viewsMap.get(2))).toBeFalse();
    });
  });
});
