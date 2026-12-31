/* Copyright 2017 Mozilla Foundation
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

import { FeatureTest, isNodeJS } from "../../src/shared/util.js";
import { DOMCanvasFactory } from "../../src/display/dom_canvas_factory.js";

describe("canvas_factory", function () {
  describe("DOMCanvasFactory", function () {
    let canvasFactory;

    beforeAll(function () {
      canvasFactory = new DOMCanvasFactory({});
    });

    afterAll(function () {
      canvasFactory = null;
    });

    it("`create` should throw an error if the dimensions are invalid", function () {
      // Invalid width.
      expect(function () {
        return canvasFactory.create(-1, 1);
      }).toThrowError("Invalid canvas size");

      // Invalid height.
      expect(function () {
        return canvasFactory.create(1, -1);
      }).toThrowError("Invalid canvas size");
    });

    it("`create` should return a canvas if the dimensions are valid", function () {
      if (isNodeJS) {
        pending("Document is not supported in Node.js.");
      }

      const { canvas, context } = canvasFactory.create(20, 40);
      expect(canvas).toBeInstanceOf(HTMLCanvasElement);
      expect(context).toBeInstanceOf(CanvasRenderingContext2D);
      expect(canvas.width).toBe(20);
      expect(canvas.height).toBe(40);
    });

    it("should keep only the page canvas in GPU memory without a canvas filter", function () {
      const ownerDocument = {
        createElement: () => ({ getContext: (_type, options) => options }),
      };
      const willReadFrequently = enableHWA => {
        const factory = new DOMCanvasFactory({ ownerDocument, enableHWA });
        return {
          temporary: factory.create(20, 40).context.willReadFrequently,
          page: factory.getNoAlphaContext(ownerDocument.createElement("canvas"))
            .willReadFrequently,
        };
      };
      const name = "isCanvasFilterSupported";
      const original = Object.getOwnPropertyDescriptor(FeatureTest, name);
      try {
        for (const value of [true, false]) {
          Object.defineProperty(FeatureTest, name, {
            value,
            configurable: true,
          });
          expect(willReadFrequently(true)).toEqual({
            temporary: !value,
            page: false,
          });
          expect(willReadFrequently(false)).toEqual({
            temporary: true,
            page: true,
          });
        }
      } finally {
        Object.defineProperty(FeatureTest, name, original);
      }
    });

    it("`reset` should throw an error if no canvas is provided", function () {
      const canvasAndContext = { canvas: null, context: null };

      expect(function () {
        return canvasFactory.reset(canvasAndContext, 20, 40);
      }).toThrowError("Canvas is not specified");
    });

    it("`reset` should throw an error if the dimensions are invalid", function () {
      const canvasAndContext = { canvas: "foo", context: "bar" };

      // Invalid width.
      expect(function () {
        return canvasFactory.reset(canvasAndContext, -1, 1);
      }).toThrowError("Invalid canvas size");

      // Invalid height.
      expect(function () {
        return canvasFactory.reset(canvasAndContext, 1, -1);
      }).toThrowError("Invalid canvas size");
    });

    it("`reset` should alter the canvas/context if the dimensions are valid", function () {
      if (isNodeJS) {
        pending("Document is not supported in Node.js.");
      }

      const canvasAndContext = canvasFactory.create(20, 40);
      canvasFactory.reset(canvasAndContext, 60, 80);

      const { canvas, context } = canvasAndContext;
      expect(canvas).toBeInstanceOf(HTMLCanvasElement);
      expect(context).toBeInstanceOf(CanvasRenderingContext2D);
      expect(canvas.width).toBe(60);
      expect(canvas.height).toBe(80);
    });

    it("`destroy` should throw an error if no canvas is provided", function () {
      expect(function () {
        return canvasFactory.destroy({});
      }).toThrowError("Canvas is not specified");
    });

    it("`destroy` should clear the canvas/context", function () {
      if (isNodeJS) {
        pending("Document is not supported in Node.js.");
      }

      const canvasAndContext = canvasFactory.create(20, 40);
      canvasFactory.destroy(canvasAndContext);

      const { canvas, context } = canvasAndContext;
      expect(canvas).toBeNull();
      expect(context).toBeNull();
    });
  });
});
