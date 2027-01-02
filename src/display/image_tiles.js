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

/** @typedef {import("../shared/image_tiles.js").TileKey} TileKey */

import { AbortException, Util, warn } from "../shared/util.js";
import {
  getReduction,
  getReductionFactor,
  getStoredSize,
  getTileRect,
  LEVELS_PER_POWER,
  TILE_SIZE,
} from "../shared/image_tiles.js";
import { MissingImagesException } from "./display_utils.js";

/**
 * The option of `getDocument` that limits the decoded pixels of images.
 * @typedef {object} ImageReduction
 * @property {number} minPixels - An image with more pixels is decoded in tiles,
 *   at the size at which it is drawn.
 * @property {number} picturePixels - The most decoded pixels that a draw adds
 *   each time it paints an image. The pixels that it already has are free.
 * @property {number} pagePixels - The most decoded pixels of all the images in
 *   one draw. An image gets at most half of what is left, so that there is
 *   something for the ones after it.
 * @property {number} documentPixels - The most decoded pixels that a document
 *   keeps for its next draws.
 * @property {number} browserJpegPixels - The most pixels of a JPEG that the
 *   browser decodes, when it can only decode it at its full size.
 */

const DEFAULT_LIMITS = {
  minPixels: 1e6,
  picturePixels: 8e6,
  pagePixels: 16e6,
  documentPixels: 16e6,
  browserJpegPixels: 12e6,
};

/**
 * @param {object | null} [limits] - Some of the limits.
 * @returns {ImageReduction | null} null when images are decoded whole.
 */
function parseImageReduction(limits) {
  if (!limits) {
    return null;
  }
  const parsed = { ...DEFAULT_LIMITS, ...limits };
  for (const name in DEFAULT_LIMITS) {
    if (!(typeof parsed[name] === "number" && parsed[name] >= 1)) {
      throw new Error(
        `Invalid \`imageReduction.${name}\`: expected a number of pixels.`
      );
    }
  }
  return parsed;
}

/** @typedef {[number, number, number, number]} BBox - x0, y0, x1, y1. */

/**
 * The matrix from the pixels of an image, with y down, to the pixels of a
 * canvas on which `transform` places the image as a unit square.
 */
function getPixelTransform(transform, { width, height }) {
  return Util.transform(transform, [1 / width, 0, 0, -1 / height, 0, 1]);
}

/**
 * @param {Array<number>} transform - See `getPixelTransform`.
 * @returns {number} The pixels of the image for each drawn pixel, in the
 *   direction that has the fewest.
 */
function getDensity([a, b, c, d]) {
  return 1 / Math.max(Math.hypot(a, b), Math.hypot(c, d));
}

/**
 * @param {number} density - See `getDensity`.
 * @returns {{first: number, last: number}} The levels of `getReduction` from
 *   the drawn power on that keep a stored pixel for each drawn pixel; 0 for an
 *   image that has fewer pixels than are drawn.
 */
function getSharpLevels(density) {
  const roundingError = 1e-6;
  let first = 0;
  while (
    getReductionFactor(getReduction(first + LEVELS_PER_POWER)) <=
    density + roundingError
  ) {
    first += LEVELS_PER_POWER;
  }
  let last = first;
  while (
    getReductionFactor(getReduction(last + 1)) <=
    density + roundingError
  ) {
    last++;
  }
  return { first, last };
}

/** @returns {BBox | null} The part of the image that `box` covers. */
function getPartUnder(box, transform, { width, height }) {
  const inverse = Util.inverseTransform(transform);
  if (!inverse.every(Number.isFinite)) {
    return null;
  }
  const part = [Infinity, Infinity, -Infinity, -Infinity];
  Util.axialAlignedBoundingBox(box, inverse, part);
  return overlap(part, [0, 0, width, height]);
}

/** @returns {BBox | null} null when only the edges touch. */
function overlap(box1, box2) {
  const x0 = Math.max(box1[0], box2[0]),
    y0 = Math.max(box1[1], box2[1]),
    x1 = Math.min(box1[2], box2[2]),
    y1 = Math.min(box1[3], box2[3]);
  return x0 < x1 && y0 < y1 ? [x0, y0, x1, y1] : null;
}

const overlapAll = (boxes, other) =>
  boxes.map(box => overlap(box, other)).filter(box => box);

function* getTilesOf([x0, y0, x1, y1], { power, step }) {
  const side = TILE_SIZE * 2 ** power;
  for (let row = Math.floor(y0 / side); row * side < y1; row++) {
    for (let column = Math.floor(x0 / side); column * side < x1; column++) {
      yield { power, step, column, row };
    }
  }
}

/** @returns {BBox} The part of the image in a tile, without its gutter. */
function getTileBox({ power, column, row }, { width, height }) {
  const side = TILE_SIZE * 2 ** power;
  return [
    column * side,
    row * side,
    Math.min((column + 1) * side, width),
    Math.min((row + 1) * side, height),
  ];
}

function getStoredPixels(image, tile) {
  const rect = getTileRect(image.width, image.height, tile);
  const { width, height } = getStoredSize(rect, tile.step);
  return width * height;
}

/** @returns {Array<BBox>} What is left of `box` without `hole`. */
function cutOut(box, hole) {
  const inner = hole && overlap(box, hole);
  if (!inner) {
    return [box];
  }
  const [x0, y0, x1, y1] = inner;
  return [
    [box[0], box[1], box[2], y0],
    [box[0], y0, x0, y1],
    [x1, y0, box[2], y1],
    [box[0], y1, box[2], box[3]],
  ].filter(([left, top, right, bottom]) => left < right && top < bottom);
}

const MAX_EXTRA_OUTER_LEVELS = 2 * LEVELS_PER_POWER;

/**
 * A tile, with the parts of the image to paint from it.
 * @typedef {TileKey & {boxes: Array<BBox>}} ChosenTile
 */

/** Yields the levels of the focus and of the rest, the sharpest first. */
function* getLevels(density, hasFocus) {
  const { first, last } = getSharpLevels(density);
  for (let level = first; level < last; level++) {
    yield { level, outerLevel: level };
  }
  for (let level = last; ; level++) {
    const softest = hasFocus ? level + MAX_EXTRA_OUTER_LEVELS : level;
    for (let outerLevel = level; outerLevel <= softest; outerLevel++) {
      yield { level, outerLevel };
    }
  }
}

/**
 * Chooses the tiles that cover a part of an image within a number of pixels.
 * All of them are sharp if there are enough pixels, then only the ones in the
 * focus. A charged tile is free, and it also replaces softer ones.
 * @param {{width: number, height: number}} image
 * @param {object} params
 * @param {number} params.density - See `getDensity`.
 * @param {BBox} params.part
 * @param {BBox | null} [params.focus]
 * @param {number} params.maxPixels - The most stored pixels of the tiles that
 *   are not charged.
 * @param {Array<TileKey>} [params.charged] - The sharpest first.
 * @returns {Array<ChosenTile> | null} null when not even one pixel is left.
 */
function chooseTiles(
  image,
  { density, part, focus = null, maxPixels, charged = [] }
) {
  const { last } = getSharpLevels(density);
  for (const { level, outerLevel } of getLevels(density, !!focus)) {
    const { tiles, newPixels } = coverPart(image, {
      level,
      outerLevel,
      sharpLevel: last,
      part,
      focus: outerLevel > level ? overlap(part, focus) : null,
      charged,
    });
    if (newPixels <= maxPixels) {
      return tiles;
    }
    if (newPixels === 1) {
      break;
    }
  }
  return null;
}

function getSoftness(tile, density) {
  const sourceDensity = Math.max(density, 1);
  const softnessWhenSharp = 1;
  return Math.max(getReductionFactor(tile) / sourceDensity, softnessWhenSharp);
}

const getLevel = ({ power, step }) => power * LEVELS_PER_POWER + step;

/** @returns {Array<ChosenTile> | null} */
function tryCoverWithCharged(image, boxes, charged) {
  const tiles = [];
  let left = boxes;
  for (const tile of charged) {
    const tileBox = getTileBox(tile, image);
    const pieces = overlapAll(left, tileBox);
    if (pieces.length > 0) {
      tiles.push({ ...tile, boxes: pieces });
      left = left.flatMap(box => cutOut(box, tileBox));
    }
    if (left.length === 0) {
      return tiles;
    }
  }
  return null;
}

function coverPart(
  image,
  { level, outerLevel, sharpLevel, part, focus, charged }
) {
  const tiles = [];
  let newPixels = 0;
  const add = (tile, boxes) => {
    const sharpEnough = charged.filter(
      other => getLevel(other) <= Math.max(getLevel(tile), sharpLevel)
    );
    const drawn = overlapAll(boxes, part);
    const covering = tryCoverWithCharged(image, drawn, sharpEnough);
    if (covering) {
      tiles.push(...covering);
    } else {
      newPixels += getStoredPixels(image, tile);
      tiles.push({ ...tile, boxes });
    }
  };

  let innerBox = null;
  if (focus) {
    for (const tile of getTilesOf(focus, getReduction(level))) {
      const box = getTileBox(tile, image);
      add(tile, [box]);
      innerBox = innerBox ? [innerBox[0], innerBox[1], box[2], box[3]] : box;
    }
  }
  for (const tile of getTilesOf(part, getReduction(outerLevel))) {
    const boxes = cutOut(getTileBox(tile, image), innerBox).filter(box =>
      overlap(box, part)
    );
    if (boxes.length > 0) {
      add(tile, boxes);
    }
  }
  return { tiles, newPixels };
}

const MAX_QUEUED_TILES = 16;

const getWholeKey = (imageKey, { power, step }) =>
  `${imageKey}_${power}_${step}_whole`;

const getKey = (imageKey, tile) =>
  tile.whole
    ? getWholeKey(imageKey, tile)
    : `${imageKey}_${tile.power}_${tile.step}_${tile.column}_${tile.row}`;

const isFullSizePicture = tile =>
  tile.whole && tile.power === 0 && tile.step === 0;

/** Yields a tile, and then the ones that can replace it. */
function* getSourcesOf(tile, { width, height }) {
  yield tile;
  let { power, column, row } = tile;
  const maxPower = Math.ceil(Math.log2(Math.max(width, height)));
  for (; power <= maxPower; power++, column >>= 1, row >>= 1) {
    for (let step = 0; step < LEVELS_PER_POWER; step++) {
      yield { power, step, column, row };
    }
  }
}

class ImageTileStore {
  /** @type {Map<string, Array<() => void>>} */
  #loading = new Map();

  #imagesByLastUse = new Map();

  #pixels = 0;

  #fullSizePixels = 0;

  /**
   * @param {object} messageHandler - Sends to the worker of the document.
   * @param {ImageReduction} limits
   */
  constructor(messageHandler, limits) {
    this.messageHandler = messageHandler;
    this.limits = limits;
  }

  waitForOrStartLoading(key, onLoaded) {
    const waiting = this.#loading.get(key);
    if (!waiting) {
      this.#loading.set(key, []);
      return null;
    }
    return new Promise(resolve => {
      waiting.push(() => resolve(onLoaded()));
    });
  }

  endLoading(key) {
    for (const onLoaded of this.#loading.get(key) ?? []) {
      onLoaded();
    }
    this.#loading.delete(key);
  }

  get(imageKey, source) {
    const tiles = this.#imagesByLastUse.get(imageKey);
    return (
      tiles?.get(getKey(imageKey, source))?.tile ??
      tiles?.get(getWholeKey(imageKey, source))?.tile ??
      null
    );
  }

  add(imageKey, key, tile) {
    const tiles = this.#imagesByLastUse.getOrInsertComputed(
      imageKey,
      () => new Map()
    );
    const entry = tiles.get(key);
    if (entry) {
      entry.tile.bitmap?.close();
      entry.tile = tile;
      return;
    }
    tiles.set(key, { tile, pins: 0 });
    const pixels = tile.width * tile.height;
    this.#pixels += pixels;
    if (isFullSizePicture(tile)) {
      this.#fullSizePixels += pixels;
    }
  }

  pin(imageKey, key) {
    const tiles = this.#imagesByLastUse.get(imageKey);
    const entry = tiles.get(key);
    entry.pins++;
    tiles.delete(key);
    tiles.set(key, entry);
    this.#imagesByLastUse.delete(imageKey);
    this.#imagesByLastUse.set(imageKey, tiles);
  }

  unpin(imageKey, key) {
    this.#imagesByLastUse.get(imageKey).get(key).pins--;
  }

  trim(maxPixels = this.limits.documentPixels) {
    const { picturePixels } = this.limits;
    if (this.#pixels <= maxPixels && this.#fullSizePixels <= picturePixels) {
      return;
    }
    for (const [imageKey, tiles] of this.#imagesByLastUse) {
      for (const [key, { tile, pins }] of tiles) {
        const fullSize = isFullSizePicture(tile);
        if (pins > 0 || (this.#pixels <= maxPixels && !fullSize)) {
          continue;
        }
        tile.bitmap?.close();
        tiles.delete(key);
        const pixels = tile.width * tile.height;
        this.#pixels -= pixels;
        if (fullSize) {
          this.#fullSizePixels -= pixels;
        }
        if (!tiles.size) {
          this.#imagesByLastUse.delete(imageKey);
        }
        if (
          this.#pixels <= maxPixels &&
          this.#fullSizePixels <= picturePixels
        ) {
          return;
        }
      }
    }
  }
}

const NO_ROWS = "The image has no readable rows in an area.";

class ImageTileDraw {
  #closed = false;

  /** @type {Array<{imageKey: string, reason: Error}>} */
  errors = [];

  isBlurredByErrors = false;

  isSharpOnlyInFocus = false;

  /** @type {Set<string>} */
  #unpaintedImageKeys = new Set();

  /** @type {Set<string>} */
  #failedImageKeys = new Set();

  #focus;

  #operator = null;

  #pageIndex;

  #pinned = new Map();

  #chargedPixels = 0;

  #chargedTiles = new Map();

  #softness = new Map();

  #readers = new Set();

  #store;

  /**
   * @param {ImageTileStore} store
   * @param {object} params
   * @param {number} params.pageIndex
   * @param {BBox | null} [params.focus] - The part of the canvas that stays
   *   sharp the longest.
   */
  constructor(store, { pageIndex, focus = null }) {
    this.#store = store;
    this.#pageIndex = pageIndex;
    this.#focus = focus;
  }

  /**
   * Chooses the tiles for an operator, and asks for the missing ones.
   * @param {number} opIdx
   * @param {object} canvas - The box of the `clip` of the canvas, and the
   *   offset of the canvas on the one of the page.
   * @param {Array<{image: object, transform: Array<number>}>} uses - The images
   *   that the operator paints, with their transforms.
   * @param {() => void} onReady
   * @returns {boolean} Whether the operator can be painted. Otherwise `onReady`
   *   is called once it can.
   */
  prepare(opIdx, canvas, uses, onReady) {
    if (this.#operator?.opIdx === opIdx) {
      return this.#operator.isReady;
    }
    this.#release();
    const operator = (this.#operator = {
      opIdx,
      isReady: true,
      uses: uses.map(use => this.#choose(canvas, use)),
    });

    const missing = new Map();
    for (const { image, tiles } of operator.uses) {
      for (const tile of tiles) {
        if (!this.#pin(image.imageKey, tile)) {
          missing
            .getOrInsertComputed(image.imageKey, () => new Map())
            .set(getKey(image.imageKey, tile), {
              power: tile.power,
              step: tile.step,
              column: tile.column,
              row: tile.row,
            });
        }
      }
    }
    if (missing.size > 0) {
      operator.isReady = false;
      this.#loadAll(missing).then(() => {
        operator.isReady = true;
        if (!this.#closed) {
          onReady();
        }
      });
    }
    return operator.isReady;
  }

  #pin(imageKey, source) {
    const tile = this.#store.get(imageKey, source);
    if (!tile) {
      return false;
    }
    const key = getKey(imageKey, tile);
    if (!this.#pinned.has(key)) {
      this.#store.pin(imageKey, key);
      this.#pinned.set(key, imageKey);
    }
    return true;
  }

  #choose({ clip, offsetX, offsetY }, { image, transform }) {
    const pixelTransform = getPixelTransform(transform, image);
    const snapMargin = 1;
    const getSnappedPart = ([x0, y0, x1, y1]) =>
      getPartUnder(
        [x0 - snapMargin, y0 - snapMargin, x1 + snapMargin, y1 + snapMargin],
        pixelTransform,
        image
      );
    const isEmpty = clip[0] >= clip[2] || clip[1] >= clip[3];
    const part = isEmpty ? null : getSnappedPart(clip);
    if (!part) {
      return { image, transform, part, focus: null, tiles: [] };
    }
    let focusPixelBox = null,
      focus = null;
    if (this.#focus) {
      const [x0, y0, x1, y1] = this.#focus;
      focusPixelBox = [
        Math.floor(x0 - offsetX),
        Math.floor(y0 - offsetY),
        Math.ceil(x1 - offsetX),
        Math.ceil(y1 - offsetY),
      ];
      focus = getSnappedPart(focusPixelBox) || [0, 0, 0, 0];
    }
    const density = getDensity(pixelTransform);
    const tiles = this.#chooseWithinLimits(image, { density, part, focus });
    if (focus) {
      this.#compareWithFocus(image.imageKey, tiles, { density, part, focus });
    }
    const focusPart = focus && overlap(focus, part);
    return {
      image,
      transform,
      part,
      focus: focusPart && { pixelBox: focusPixelBox, part: focusPart },
      tiles,
    };
  }

  #chooseWithinLimits(image, { density, part, focus }) {
    const charged = this.#chargedTiles.getOrInsertComputed(
      image.imageKey,
      () => new Map()
    );
    const { picturePixels, pagePixels, documentPixels } = this.#store.limits;
    const left = pagePixels - this.#chargedPixels;
    const maxPixels = Math.min(picturePixels, left / 2);
    let tiles =
      chooseTiles(image, {
        density,
        part,
        focus,
        maxPixels,
        charged: [...charged.values()].sort(
          (tile1, tile2) => getLevel(tile1) - getLevel(tile2)
        ),
      }) ?? [];
    if (
      !focus &&
      !charged.size &&
      tiles[0]?.power > 0 &&
      tiles.some(tile => !this.#store.get(image.imageKey, tile))
    ) {
      tiles = this.#reuseOnZoomOut(
        image,
        part,
        tiles,
        Math.min(maxPixels, documentPixels)
      );
    } else if (focus && overlap(part, focus)) {
      for (const [i, tile] of tiles.entries()) {
        if (
          !tile.boxes.some(box => overlap(box, focus)) &&
          !charged.has(getKey(image.imageKey, tile))
        ) {
          tiles[i] = this.#reuseOutsideFocus(image, tile);
        }
      }
    }
    for (const tile of tiles) {
      const key = getKey(image.imageKey, tile);
      if (!charged.has(key)) {
        charged.set(key, tile);
        this.#chargedPixels += getStoredPixels(image, tile);
      }
    }
    return tiles;
  }

  #reuseOnZoomOut(image, part, tiles, maxPixels) {
    const { power, step } = tiles[0];
    const denser = [];
    let pixels = 0;
    for (const tile of getTilesOf(part, { power: power - 1, step })) {
      const cached = this.#store.get(image.imageKey, tile);
      if (!cached || cached.readRows !== undefined) {
        return tiles;
      }
      pixels += getStoredPixels(image, tile);
      if (pixels > maxPixels) {
        return tiles;
      }
      denser.push({ ...tile, boxes: [getTileBox(tile, image)] });
    }
    return denser;
  }

  #reuseOutsideFocus(image, tile) {
    for (const source of getSourcesOf(tile, image)) {
      const cached = this.#store.get(image.imageKey, source);
      if (
        cached &&
        cached.readRows === undefined &&
        getStoredPixels(image, source) <= getStoredPixels(image, tile)
      ) {
        return { ...source, boxes: tile.boxes };
      }
    }
    return tile;
  }

  #compareWithFocus(imageKey, tiles, { density, part, focus }) {
    const softness = this.#softness.getOrInsertComputed(imageKey, () => ({
      inFocus: Infinity,
      outside: 1,
    }));
    for (const { boxes, ...tile } of tiles) {
      const ownSoftness = getSoftness(tile, density);
      const painted = overlapAll(boxes, part);
      if (painted.some(box => overlap(box, focus))) {
        softness.inFocus = Math.min(softness.inFocus, ownSoftness);
      }
      if (painted.some(box => cutOut(box, focus).length > 0)) {
        softness.outside = Math.max(softness.outside, ownSoftness);
      }
    }
    this.isSharpOnlyInFocus ||= softness.outside > softness.inFocus;
  }

  #loadAll(missing) {
    return Promise.all(
      Array.from(missing, ([imageKey, tiles]) => this.#load(imageKey, tiles))
    );
  }

  /** Loads the tiles that no other draw loads, and waits for the others. */
  async #load(imageKey, tiles) {
    const own = new Map();
    const others = [];
    for (const [key, tile] of tiles) {
      const loaded = this.#store.waitForOrStartLoading(key, () =>
        this.#closed || this.#pin(imageKey, tile) ? null : [key, tile]
      );
      if (loaded) {
        others.push(loaded);
      } else {
        own.set(key, tile);
      }
    }
    if (own.size > 0) {
      await this.#request(imageKey, own);
    }
    const left = (await Promise.all(others)).filter(entry => entry);
    if (left.length > 0 && !this.#closed) {
      await this.#load(imageKey, new Map(left));
    }
  }

  async #request(imageKey, tilesByKey) {
    const tiles = [...tilesByKey.values()];
    const reader = this.#store.messageHandler
      .sendWithStream(
        "GetImageTiles",
        {
          pageIndex: this.#pageIndex,
          imageKey,
          power: Math.min(...tiles.map(({ power }) => power)),
          tiles,
        },
        { highWaterMark: MAX_QUEUED_TILES }
      )
      .getReader();
    this.#readers.add(reader);
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        const key = getKey(imageKey, value);
        this.#store.add(imageKey, key, value);
        if (!this.#closed) {
          this.#pin(imageKey, value);
        }
        if (value.whole) {
          for (const pending of tilesByKey.keys()) {
            this.#store.endLoading(pending);
          }
          tilesByKey.clear();
        } else {
          this.#store.endLoading(key);
          tilesByKey.delete(key);
        }
        this.#store.trim();
      }
      if (tilesByKey.size > 0 && !this.#closed) {
        this.#addError(imageKey, NO_ROWS);
      }
    } catch (reason) {
      if (!this.#closed) {
        warn(`Unable to decode tiles of image "${imageKey}": "${reason}".`);
        this.#failedImageKeys.add(imageKey);
        this.errors.push({ imageKey, reason });
      }
    } finally {
      this.#readers.delete(reader);
      for (const key of tilesByKey.keys()) {
        this.#store.endLoading(key);
      }
    }
  }

  get maxJoinedPixels() {
    return this.#store.limits.picturePixels;
  }

  get imageTilePixelLimit() {
    return this.#chargedPixels > 0 ? this.#store.limits.picturePixels : null;
  }

  /**
   * @param {number} opIdx
   * @returns {Array<object>} The `uses` of `prepare`, each with the drawn
   *   `part` of its image and with the decoded tiles.
   */
  getUses(opIdx) {
    if (this.#operator?.opIdx !== opIdx) {
      return [];
    }
    return this.#operator.uses.map(use => {
      const { image, transform, part, tiles } = use;
      const { imageKey } = image;
      const density = getDensity(getPixelTransform(transform, image));
      const paintable = [];
      const whole = new Map();
      let missing = false;
      for (const tile of tiles) {
        const pixels = this.#getPixels(use, tile);
        if (!pixels) {
          missing = true;
          continue;
        }
        this.isBlurredByErrors ||=
          getLevel(pixels) > getLevel(tile) && getSoftness(pixels, density) > 1;
        if (pixels.imgData.whole) {
          const previous = whole.get(pixels.imgData);
          if (previous) {
            previous.boxes.push(...pixels.boxes);
            continue;
          }
          whole.set(pixels.imgData, pixels);
        }
        paintable.push(pixels);
      }
      const isUnpainted = part && paintable.length === 0;
      if (isUnpainted || (missing && this.#failedImageKeys.has(imageKey))) {
        this.#unpaintedImageKeys.add(imageKey);
      }
      if (
        isUnpainted &&
        !this.errors.some(error => error.imageKey === imageKey)
      ) {
        this.#addError(
          imageKey,
          tiles.length > 0
            ? NO_ROWS
            : "The images before this one have used up `pagePixels`."
        );
      }
      return { ...use, tiles: paintable };
    });
  }

  #addError(imageKey, message) {
    this.errors.push({ imageKey, reason: new Error(message) });
  }

  #getPixels({ image, part }, { boxes, ...tile }) {
    for (const source of getSourcesOf(tile, image)) {
      const imgData = this.#store.get(image.imageKey, source);
      if (!imgData) {
        continue;
      }
      const rect = imgData.whole
        ? {
            x: 0,
            y: 0,
            width: Math.ceil(image.width / 2 ** source.power),
            height: Math.ceil(image.height / 2 ** source.power),
          }
        : getTileRect(image.width, image.height, source);
      const { readRows = rect.height } = imgData;
      const readBox = [
        0,
        0,
        image.width,
        (rect.y + readRows) * 2 ** source.power,
      ];
      const readBoxes = overlapAll(boxes, readBox);
      if (readBoxes.some(box => overlap(box, part))) {
        return { ...source, boxes: readBoxes, rect, imgData };
      }
    }
    return null;
  }

  /** @returns {MissingImagesException | null} */
  getException() {
    if (this.#unpaintedImageKeys.size === 0) {
      return null;
    }
    return new MissingImagesException(
      this.errors.filter(({ imageKey }) =>
        this.#unpaintedImageKeys.has(imageKey)
      )
    );
  }

  #release() {
    for (const [key, imageKey] of this.#pinned) {
      this.#store.unpin(imageKey, key);
    }
    this.#pinned.clear();
    this.#operator = null;
    this.#store.trim();
  }

  close() {
    this.#closed = true;
    for (const reader of this.#readers) {
      reader.cancel(
        new AbortException("The draw that waited for image tiles has ended.")
      );
    }
    this.#release();
  }
}

export {
  chooseTiles,
  getDensity,
  getPixelTransform,
  ImageTileDraw,
  ImageTileStore,
  parseImageReduction,
};
