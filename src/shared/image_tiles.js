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

/** The side of a tile, in decoded pixels. */
const TILE_SIZE = 256;

const TILE_GUTTER = 2;

const STORED_SIZE_STEPS = 16;
const LEVELS_PER_POWER = STORED_SIZE_STEPS / 2;

/**
 * A part of a picture that is decoded at 1 / 2 ** `power` of its size.
 * @typedef {object} TileKey
 * @property {number} power
 * @property {number} step - The decoded tile is stored at 1 - `step` / 16 of
 *   its size, for a `step` from 0 to 7. The step after that is the next power.
 * @property {number} column
 * @property {number} row
 */

/** @returns {{power: number, step: number}} */
function getReduction(level) {
  return {
    power: Math.floor(level / LEVELS_PER_POWER),
    step: level % LEVELS_PER_POWER,
  };
}

/** @returns {number} The pixels of the picture for each stored pixel. */
function getReductionFactor({ power, step }) {
  return (2 ** power * STORED_SIZE_STEPS) / (STORED_SIZE_STEPS - step);
}

/** @returns {{width: number, height: number}} */
function getStoredSize({ width, height }, step) {
  const storedPart = (STORED_SIZE_STEPS - step) / STORED_SIZE_STEPS;
  return {
    width: Math.ceil(width * storedPart),
    height: Math.ceil(height * storedPart),
  };
}

/**
 * @param {number} width - The width of the picture at its full size.
 * @param {number} height - The height of the picture at its full size.
 * @param {TileKey} tile
 * @returns {{x: number, y: number, width: number, height: number}} The decoded
 *   pixels that the tile holds, with its gutter, in the reduced picture.
 */
function getTileRect(width, height, { power, column, row }) {
  const x = Math.max(column * TILE_SIZE - TILE_GUTTER, 0),
    y = Math.max(row * TILE_SIZE - TILE_GUTTER, 0);
  const x1 = Math.min(
      (column + 1) * TILE_SIZE + TILE_GUTTER,
      Math.ceil(width / 2 ** power)
    ),
    y1 = Math.min(
      (row + 1) * TILE_SIZE + TILE_GUTTER,
      Math.ceil(height / 2 ** power)
    );
  return { x, y, width: x1 - x, height: y1 - y };
}

export {
  getReduction,
  getReductionFactor,
  getStoredSize,
  getTileRect,
  LEVELS_PER_POWER,
  TILE_SIZE,
};
