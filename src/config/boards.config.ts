import {GAME_CONFIG} from './game.config';
import {verifyBoardLayout} from '../core/proof';

export interface GridCoord {
  readonly row: number;
  readonly col: number;
}

export interface FixedPairPreset {
  readonly colorId: 'X' | 'Y';
  readonly a: GridCoord;
  readonly b: GridCoord;
}

export interface BoardPreset {
  readonly id: string;
  readonly nameKey: string;
  readonly nameParams?: Readonly<Record<string, string | number>>;
  readonly descriptionKey: string;
  readonly gridSize: number;
  readonly walls: readonly GridCoord[];
  readonly fixedPairs: readonly FixedPairPreset[];
}

export const RANDOM_BOARD_ID = 'random';

type CoordTuple = readonly [number, number];
type PairTuple = readonly ['X' | 'Y', CoordTuple, CoordTuple];

function toCoord([row, col]: CoordTuple): GridCoord {
  return {row, col};
}

/** Builds a numbered variant of a board category; every variant is verified solvable by tests. */
function variant(
  id: string,
  categoryKey: string,
  number: number,
  walls: readonly CoordTuple[],
  pairs: readonly PairTuple[],
): BoardPreset {
  return {
    id,
    nameKey: `${categoryKey}.variantName`,
    nameParams: {n: number},
    descriptionKey: `${categoryKey}.description`,
    gridSize: GAME_CONFIG.gridSize,
    walls: walls.map(toCoord),
    fixedPairs: pairs.map(([colorId, a, b]) => ({colorId, a: toCoord(a), b: toCoord(b)})),
  };
}

export const BOARD_PRESETS: readonly BoardPreset[] = [
  {
    id: 'standard',
    nameKey: 'boards.standard.name',
    descriptionKey: 'boards.standard.description',
    gridSize: GAME_CONFIG.gridSize,
    walls: [],
    fixedPairs: [],
  },
  {
    id: 'citadel-walls',
    nameKey: 'boards.citadel.name',
    descriptionKey: 'boards.citadel.description',
    gridSize: GAME_CONFIG.gridSize,
    walls: [
      {row: 2, col: 2},
      {row: 2, col: 7},
      {row: 4, col: 4},
      {row: 4, col: 5},
      {row: 5, col: 4},
      {row: 5, col: 5},
      {row: 7, col: 2},
      {row: 7, col: 7},
    ],
    fixedPairs: [],
  },
  {
    id: 'twin-anchors-xy',
    nameKey: 'boards.twinAnchors.name',
    descriptionKey: 'boards.twinAnchors.description',
    gridSize: GAME_CONFIG.gridSize,
    walls: [],
    fixedPairs: [
      {
        colorId: 'X',
        a: {row: 1, col: 1},
        b: {row: 8, col: 8},
      },
      {
        colorId: 'Y',
        a: {row: 1, col: 8},
        b: {row: 8, col: 1},
      },
    ],
  },
  {
    id: 'fortress-xy',
    nameKey: 'boards.fortress.name',
    descriptionKey: 'boards.fortress.description',
    gridSize: GAME_CONFIG.gridSize,
    walls: [
      {row: 3, col: 3},
      {row: 3, col: 6},
      {row: 4, col: 4},
      {row: 5, col: 5},
      {row: 6, col: 3},
      {row: 6, col: 6},
    ],
    fixedPairs: [
      {
        colorId: 'X',
        a: {row: 1, col: 1},
        b: {row: 8, col: 4},
      },
      {
        colorId: 'Y',
        a: {row: 1, col: 5},
        b: {row: 8, col: 8},
      },
    ],
  },
  {
    id: 'corridor-walls',
    nameKey: 'boards.corridor.name',
    descriptionKey: 'boards.corridor.description',
    gridSize: GAME_CONFIG.gridSize,
    walls: [
      {row: 1, col: 3},
      {row: 2, col: 3},
      {row: 3, col: 3},
      {row: 6, col: 6},
      {row: 7, col: 6},
      {row: 8, col: 6},
      {row: 4, col: 1},
      {row: 5, col: 8},
    ],
    fixedPairs: [],
  },
  // citadel variants
  variant('citadel-walls-2', 'boards.citadel', 2, [[1, 1], [1, 8], [2, 2], [2, 7], [4, 2], [4, 7], [5, 2], [5, 7], [7, 2], [7, 7], [8, 1], [8, 8]], []),
  variant('citadel-walls-3', 'boards.citadel', 3, [[1, 4], [1, 5], [3, 1], [3, 8], [4, 2], [4, 7], [5, 2], [5, 7], [6, 1], [6, 8], [8, 4], [8, 5]], []),
  variant('citadel-walls-4', 'boards.citadel', 4, [[1, 1], [1, 8], [4, 2], [4, 7], [5, 2], [5, 7], [8, 1], [8, 8]], []),
  variant('citadel-walls-5', 'boards.citadel', 5, [[2, 4], [2, 5], [3, 1], [3, 8], [4, 3], [4, 6], [5, 3], [5, 6], [6, 1], [6, 8], [7, 4], [7, 5]], []),
  variant('citadel-walls-6', 'boards.citadel', 6, [[1, 1], [1, 2], [1, 7], [1, 8], [2, 4], [2, 5], [3, 1], [3, 8], [6, 1], [6, 8], [7, 4], [7, 5], [8, 1], [8, 2], [8, 7], [8, 8]], []),
  variant('citadel-walls-7', 'boards.citadel', 7, [[2, 1], [2, 8], [3, 1], [3, 4], [3, 5], [3, 8], [4, 1], [4, 8], [5, 1], [5, 8], [6, 1], [6, 4], [6, 5], [6, 8], [7, 1], [7, 8]], []),
  variant('citadel-walls-8', 'boards.citadel', 8, [[3, 2], [3, 4], [3, 5], [3, 7], [4, 2], [4, 4], [4, 5], [4, 7], [5, 2], [5, 4], [5, 5], [5, 7], [6, 2], [6, 4], [6, 5], [6, 7]], []),
  variant('citadel-walls-9', 'boards.citadel', 9, [[1, 1], [1, 3], [1, 6], [1, 8], [2, 3], [2, 6], [7, 3], [7, 6], [8, 1], [8, 3], [8, 6], [8, 8]], []),
  variant('citadel-walls-10', 'boards.citadel', 10, [[2, 1], [2, 8], [3, 1], [3, 3], [3, 6], [3, 8], [6, 1], [6, 3], [6, 6], [6, 8], [7, 1], [7, 8]], []),
  // twin variants
  variant('twin-anchors-xy-2', 'boards.twinAnchors', 2, [], [['X', [1, 7], [8, 2]], ['Y', [7, 5], [2, 4]]]),
  variant('twin-anchors-xy-3', 'boards.twinAnchors', 3, [], [['X', [3, 3], [6, 6]], ['Y', [1, 1], [8, 1]]]),
  variant('twin-anchors-xy-4', 'boards.twinAnchors', 4, [], [['X', [4, 9], [5, 0]], ['Y', [7, 5], [2, 4]]]),
  variant('twin-anchors-xy-5', 'boards.twinAnchors', 5, [], [['X', [3, 8], [6, 1]], ['Y', [0, 2], [9, 2]]]),
  variant('twin-anchors-xy-6', 'boards.twinAnchors', 6, [], [['X', [7, 3], [2, 6]], ['Y', [1, 5], [8, 5]]]),
  variant('twin-anchors-xy-7', 'boards.twinAnchors', 7, [], [['X', [3, 6], [6, 3]], ['Y', [1, 9], [8, 9]]]),
  variant('twin-anchors-xy-8', 'boards.twinAnchors', 8, [], [['X', [3, 2], [6, 7]], ['Y', [1, 9], [8, 9]]]),
  variant('twin-anchors-xy-9', 'boards.twinAnchors', 9, [], [['X', [9, 7], [0, 2]], ['Y', [2, 4], [7, 5]]]),
  variant('twin-anchors-xy-10', 'boards.twinAnchors', 10, [], [['X', [8, 4], [1, 5]], ['Y', [7, 0], [2, 0]]]),
  // fortress variants
  variant('fortress-xy-2', 'boards.fortress', 2, [[2, 2], [2, 7], [4, 2], [4, 7], [5, 2], [5, 7], [7, 2], [7, 7]], [['X', [0, 9], [9, 0]], ['Y', [2, 3], [7, 3]]]),
  variant('fortress-xy-3', 'boards.fortress', 3, [[2, 2], [2, 7], [4, 1], [4, 8], [5, 1], [5, 8], [7, 2], [7, 7]], [['X', [1, 2], [8, 7]], ['Y', [2, 1], [7, 1]]]),
  variant('fortress-xy-4', 'boards.fortress', 4, [[3, 4], [3, 5], [4, 4], [4, 5], [5, 4], [5, 5], [6, 4], [6, 5]], [['X', [0, 9], [9, 0]], ['Y', [1, 6], [8, 6]]]),
  variant('fortress-xy-5', 'boards.fortress', 5, [[2, 2], [2, 7], [3, 2], [3, 7], [6, 2], [6, 7], [7, 2], [7, 7]], [['X', [7, 6], [2, 3]], ['Y', [1, 2], [8, 2]]]),
  variant('fortress-xy-6', 'boards.fortress', 6, [[2, 3], [2, 6], [4, 4], [4, 5], [5, 4], [5, 5], [7, 3], [7, 6]], [['X', [7, 4], [2, 5]], ['Y', [2, 1], [7, 1]]]),
  variant('fortress-xy-7', 'boards.fortress', 7, [[1, 1], [1, 8], [3, 1], [3, 8], [6, 1], [6, 8], [8, 1], [8, 8]], [['X', [1, 5], [8, 4]], ['Y', [9, 1], [0, 8]]]),
  variant('fortress-xy-8', 'boards.fortress', 8, [[2, 3], [2, 6], [3, 3], [3, 6], [6, 3], [6, 6], [7, 3], [7, 6]], [['X', [2, 9], [7, 0]], ['Y', [7, 4], [2, 4]]]),
  variant('fortress-xy-9', 'boards.fortress', 9, [[2, 4], [2, 5], [3, 1], [3, 8], [6, 1], [6, 8], [7, 4], [7, 5]], [['X', [1, 4], [8, 5]], ['Y', [1, 9], [8, 9]]]),
  variant('fortress-xy-10', 'boards.fortress', 10, [[1, 3], [1, 6], [2, 4], [2, 5], [7, 4], [7, 5], [8, 3], [8, 6]], [['X', [8, 7], [1, 2]], ['Y', [3, 7], [6, 2]]]),
  // corridor variants
  variant('corridor-walls-2', 'boards.corridor', 2, [[2, 1], [2, 2], [2, 3], [2, 6], [3, 6], [4, 3], [4, 6], [5, 3], [5, 6], [6, 3], [7, 3], [7, 6], [7, 7], [7, 8]], []),
  variant('corridor-walls-3', 'boards.corridor', 3, [[1, 5], [2, 5], [3, 4], [3, 5], [3, 6], [6, 3], [6, 4], [6, 5], [7, 4], [8, 4]], []),
  variant('corridor-walls-4', 'boards.corridor', 4, [[1, 7], [2, 4], [2, 7], [3, 4], [3, 5], [3, 7], [4, 4], [4, 5], [4, 7], [5, 2], [5, 4], [5, 5], [6, 2], [6, 4], [6, 5], [7, 2], [7, 5], [8, 2]], []),
  variant('corridor-walls-5', 'boards.corridor', 5, [[1, 4], [1, 5], [1, 6], [1, 7], [1, 8], [3, 4], [3, 5], [3, 6], [3, 7], [6, 2], [6, 3], [6, 4], [6, 5], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5]], []),
  variant('corridor-walls-6', 'boards.corridor', 6, [[1, 1], [1, 2], [1, 3], [4, 3], [4, 4], [4, 5], [4, 6], [5, 3], [5, 4], [5, 5], [5, 6], [8, 6], [8, 7], [8, 8]], []),
  variant('corridor-walls-7', 'boards.corridor', 7, [[3, 5], [3, 6], [3, 7], [3, 8], [4, 2], [4, 3], [4, 4], [4, 5], [4, 6], [5, 3], [5, 4], [5, 5], [5, 6], [5, 7], [6, 1], [6, 2], [6, 3], [6, 4]], []),
  variant('corridor-walls-8', 'boards.corridor', 8, [[1, 3], [1, 4], [1, 5], [1, 6], [2, 4], [3, 4], [4, 3], [4, 4], [4, 5], [5, 4], [5, 5], [5, 6], [6, 5], [7, 5], [8, 3], [8, 4], [8, 5], [8, 6]], []),
  variant('corridor-walls-9', 'boards.corridor', 9, [[2, 6], [3, 5], [3, 6], [4, 3], [4, 4], [4, 5], [4, 6], [4, 7], [4, 8], [5, 1], [5, 2], [5, 3], [5, 4], [5, 5], [5, 6], [6, 3], [6, 4], [7, 3]], []),
  variant('corridor-walls-10', 'boards.corridor', 10, [[1, 2], [2, 2], [2, 8], [3, 2], [3, 8], [4, 1], [4, 2], [4, 8], [5, 1], [5, 7], [5, 8], [6, 1], [6, 7], [7, 1], [7, 7], [8, 7]], []),
];

export interface BoardCategoryOption {
  readonly id: string;
  readonly labelKey: string;
  readonly labelParams?: Readonly<Record<string, string | number>>;
  /** Preset used for the preview thumbnail; null for random options. */
  readonly preset: BoardPreset | null;
}

export interface BoardCategory {
  readonly id: string;
  readonly nameKey: string;
  readonly descriptionKey: string;
  /** Preset ids equal to the prefix or starting with `${prefix}-`; null for the fully random category. */
  readonly presetPrefix: string | null;
  /** Selection id that randomises inside this category; null when the category has no such option. */
  readonly randomOption: {readonly id: string; readonly nameKey: string} | null;
}

/** Top-level categories shown in the lobby and rematch pickers. */
export const BOARD_CATEGORIES: readonly BoardCategory[] = [
  {
    id: 'random-all',
    nameKey: 'boardCategories.randomAll.name',
    descriptionKey: 'boardCategories.randomAll.description',
    presetPrefix: null,
    randomOption: {id: RANDOM_BOARD_ID, nameKey: 'lobby.randomBoard'},
  },
  {
    id: 'blank',
    nameKey: 'boardCategories.blank.name',
    descriptionKey: 'boardCategories.blank.description',
    presetPrefix: 'standard',
    randomOption: null,
  },
  {
    id: 'citadel',
    nameKey: 'boardCategories.citadel.name',
    descriptionKey: 'boardCategories.citadel.description',
    presetPrefix: 'citadel-walls',
    randomOption: {id: 'random-citadel', nameKey: 'lobby.randomCitadel'},
  },
  {
    id: 'twin',
    nameKey: 'boardCategories.twin.name',
    descriptionKey: 'boardCategories.twin.description',
    presetPrefix: 'twin-anchors-xy',
    randomOption: {id: 'random-xy', nameKey: 'lobby.randomXy'},
  },
  {
    id: 'fortress',
    nameKey: 'boardCategories.fortress.name',
    descriptionKey: 'boardCategories.fortress.description',
    presetPrefix: 'fortress-xy',
    randomOption: {id: 'random-fortress', nameKey: 'lobby.randomFortress'},
  },
  {
    id: 'corridor',
    nameKey: 'boardCategories.corridor.name',
    descriptionKey: 'boardCategories.corridor.description',
    presetPrefix: 'corridor-walls',
    randomOption: {id: 'random-corridor', nameKey: 'lobby.randomCorridor'},
  },
];

export function getCategoryPresets(category: BoardCategory): readonly BoardPreset[] {
  const prefix = category.presetPrefix;
  if (prefix === null) {
    return [];
  }
  return BOARD_PRESETS.filter((p) => p.id === prefix || p.id.startsWith(`${prefix}-`));
}

/** Finds the category owning a selection id (a preset id or a random option id). */
export function getBoardCategoryForSelection(selectionId: string): BoardCategory {
  return (
    BOARD_CATEGORIES.find(
      (category) =>
        category.randomOption?.id === selectionId ||
        getCategoryPresets(category).some((p) => p.id === selectionId),
    ) ?? BOARD_CATEGORIES[0]
  );
}

/** Detail options of a category: its random option first, then the numbered boards. */
export function getCategoryOptions(category: BoardCategory): readonly BoardCategoryOption[] {
  const presets = getCategoryPresets(category);
  const options: BoardCategoryOption[] = presets.map((preset, index) =>
    presets.length > 1
      ? {id: preset.id, labelKey: 'lobby.variantOption', labelParams: {n: index + 1}, preset}
      : {id: preset.id, labelKey: preset.nameKey, labelParams: preset.nameParams, preset},
  );
  if (category.randomOption) {
    options.unshift({id: category.randomOption.id, labelKey: category.randomOption.nameKey, preset: null});
  }
  return options;
}

export function getBoardPresetById(id: string): BoardPreset | undefined {
  return BOARD_PRESETS.find((preset) => preset.id === id);
}

export interface RandomBoardMode {
  readonly id: string;
  readonly nameKey: string;
  readonly descriptionKey: string;
  readonly wallSegments: {readonly min: number; readonly max: number} | null;
  readonly hasFixedPairs: boolean;
}

export const RANDOM_GENERATION_CONFIG = {
  maxAttempts: 200,
  segmentLength: {min: 3, max: 4},
  minAnchorSpan: 5,
  minWallsPerSegmentCount: 6,
} as const;

/** Random sub-modes; the plain RANDOM_BOARD_ID picks any preset and is handled separately. */
export const RANDOM_BOARD_MODES: readonly RandomBoardMode[] = [
  {
    id: 'random-xy',
    nameKey: 'lobby.randomXy',
    descriptionKey: 'lobby.randomXyDesc',
    wallSegments: null,
    hasFixedPairs: true,
  },
  {
    id: 'random-corridor',
    nameKey: 'lobby.randomCorridor',
    descriptionKey: 'lobby.randomCorridorDesc',
    wallSegments: {min: 2, max: 4},
    hasFixedPairs: false,
  },
  {
    id: 'random-fortress',
    nameKey: 'lobby.randomFortress',
    descriptionKey: 'lobby.randomFortressDesc',
    wallSegments: {min: 2, max: 3},
    hasFixedPairs: true,
  },
];

function randomInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function randomCoord(rng: () => number, size: number): GridCoord {
  return {row: randomInt(rng, 0, size - 1), col: randomInt(rng, 0, size - 1)};
}

function coordId(c: GridCoord): string {
  return `${c.row},${c.col}`;
}

function generateWalls(rng: () => number, size: number, mode: RandomBoardMode): GridCoord[] {
  if (!mode.wallSegments) {
    return [];
  }
  const {segmentLength} = RANDOM_GENERATION_CONFIG;
  const segments = randomInt(rng, mode.wallSegments.min, mode.wallSegments.max);
  const cells = new Map<string, GridCoord>();
  for (let i = 0; i < segments; i += 1) {
    const length = randomInt(rng, segmentLength.min, segmentLength.max);
    const horizontal = rng() < 0.5;
    const row = randomInt(rng, 1, size - 2 - (horizontal ? 0 : length - 1));
    const col = randomInt(rng, 1, size - 2 - (horizontal ? length - 1 : 0));
    for (let k = 0; k < length; k += 1) {
      const cell = horizontal ? {row, col: col + k} : {row: row + k, col};
      cells.set(coordId(cell), cell);
    }
  }
  return [...cells.values()];
}

function generateFixedPairs(
  rng: () => number,
  size: number,
  walls: readonly GridCoord[],
): FixedPairPreset[] | null {
  const taken = new Set(walls.map(coordId));
  const picks: GridCoord[] = [];
  for (let i = 0; i < 4; i += 1) {
    const cell = randomCoord(rng, size);
    if (taken.has(coordId(cell))) {
      return null;
    }
    taken.add(coordId(cell));
    picks.push(cell);
  }
  const span = (a: GridCoord, b: GridCoord) => Math.abs(a.row - b.row) + Math.abs(a.col - b.col);
  if (
    span(picks[0], picks[1]) < RANDOM_GENERATION_CONFIG.minAnchorSpan ||
    span(picks[2], picks[3]) < RANDOM_GENERATION_CONFIG.minAnchorSpan
  ) {
    return null;
  }
  return [
    {colorId: 'X', a: picks[0], b: picks[1]},
    {colorId: 'Y', a: picks[2], b: picks[3]},
  ];
}

/**
 * Generates a random board for a sub-mode and only returns layouts that pass
 * `verifyBoardLayout` (connected free space plus a witness proof for every fixed pair).
 * Falls back to a verified static preset of the same flavour if no attempt succeeds.
 */
export function generateRandomBoard(
  mode: RandomBoardMode,
  rng: () => number = Math.random,
): BoardPreset {
  const size = GAME_CONFIG.gridSize;
  for (let attempt = 0; attempt < RANDOM_GENERATION_CONFIG.maxAttempts; attempt += 1) {
    const walls = generateWalls(rng, size, mode);
    if (mode.wallSegments && walls.length < RANDOM_GENERATION_CONFIG.minWallsPerSegmentCount) {
      continue;
    }
    const fixedPairs = mode.hasFixedPairs ? generateFixedPairs(rng, size, walls) : [];
    if (!fixedPairs || !verifyBoardLayout({gridSize: size, walls, fixedPairs})) {
      continue;
    }
    return {
      id: mode.id,
      nameKey: mode.nameKey,
      descriptionKey: mode.descriptionKey,
      gridSize: size,
      walls,
      fixedPairs,
    };
  }
  const fallbackPool = BOARD_PRESETS.filter(
    (preset) =>
      (preset.walls.length > 0) === (mode.wallSegments !== null) &&
      (preset.fixedPairs.length > 0) === mode.hasFixedPairs,
  );
  return fallbackPool[Math.floor(rng() * fallbackPool.length) % fallbackPool.length];
}

/** Resolves the i18n key (and params) used to display a board id, including generated random boards. */
export function getBoardDisplayName(
  boardId: string,
): {readonly key: string; readonly params?: Readonly<Record<string, string | number>>} | null {
  const preset = getBoardPresetById(boardId);
  if (preset) {
    return {key: preset.nameKey, params: preset.nameParams};
  }
  const mode = RANDOM_BOARD_MODES.find((item) => item.id === boardId);
  return mode ? {key: mode.nameKey} : null;
}

export function selectBoardPreset(
  presetId: string,
  rng: () => number = Math.random,
): BoardPreset {
  if (presetId === RANDOM_BOARD_ID) {
    const index = Math.floor(rng() * BOARD_PRESETS.length) % BOARD_PRESETS.length;
    return BOARD_PRESETS[index];
  }
  const mode = RANDOM_BOARD_MODES.find((item) => item.id === presetId);
  if (mode) {
    return generateRandomBoard(mode, rng);
  }
  const pickCategory = BOARD_CATEGORIES.find((item) => item.randomOption?.id === presetId);
  if (pickCategory) {
    const pool = getCategoryPresets(pickCategory);
    if (pool.length > 0) {
      return pool[Math.floor(rng() * pool.length) % pool.length];
    }
  }
  return getBoardPresetById(presetId) ?? BOARD_PRESETS[0];
}
