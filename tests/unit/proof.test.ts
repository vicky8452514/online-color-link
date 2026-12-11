import {describe, expect, it} from 'vitest';
import {
  BOARD_PRESETS,
  generateRandomBoard,
  getBoardPresetById,
  RANDOM_BOARD_MODES,
  selectBoardPreset,
} from '../../src/config/boards.config';
import {
  evaluateSinglePath,
  solveBoardLayout,
  stepProofPath,
  validateProofSolution,
  verifyBoardLayout,
} from '../../src/core/proof';
import {createInitialGameState, placeTurnPieces} from '../../src/core/rules';

describe('Proof phase path validator', () => {
  const standardPreset = BOARD_PRESETS[0];
  const wallPreset = BOARD_PRESETS[1];
  const xyPreset = getBoardPresetById('twin-anchors-xy')!;
  const fortressPreset = getBoardPresetById('fortress-xy')!;

  it('accepts orthogonal paths of length >= 6 and rejects paths shorter than 6', () => {
    const start = createInitialGameState(standardPreset, 'host', 1_000, true);
    const t1 = placeTurnPieces(start, 'host', [{colorId: 'c1', coord: {row: 0, col: 0}}], 2_000);
    if (!t1.ok) return;
    const t2 = placeTurnPieces(
      t1.state,
      'guest',
      [
        {colorId: 'c1', coord: {row: 0, col: 4}},
        {colorId: 'c3', coord: {row: 9, col: 9}},
      ],
      3_000,
    );
    expect(t2.ok).toBe(true);
    if (!t2.ok) return;

    const shortPath = [
      {row: 0, col: 0},
      {row: 0, col: 1},
      {row: 0, col: 2},
      {row: 0, col: 3},
      {row: 0, col: 4},
    ];
    const shortEval = evaluateSinglePath(t2.state, 'c1', shortPath);
    expect(shortEval.valid).toBe(false);
    expect(shortEval.issues.some((i) => i.code === 'too_short')).toBe(true);

    const detourPath = [
      {row: 0, col: 0},
      {row: 1, col: 0},
      {row: 1, col: 1},
      {row: 1, col: 2},
      {row: 1, col: 3},
      {row: 1, col: 4},
      {row: 0, col: 4},
    ];
    const validEval = evaluateSinglePath(t2.state, 'c1', detourPath);
    expect(validEval.valid).toBe(true);
    expect(validEval.length).toBe(7);
  });

  it('rejects diagonal steps, wall collisions, unpaired-piece collisions, and cross-color overlaps', () => {
    const wallState = createInitialGameState(wallPreset, 'host', 1_000, true);
    const t1 = placeTurnPieces(wallState, 'host', [{colorId: 'c1', coord: {row: 2, col: 0}}], 2_000);
    if (!t1.ok) return;
    const t2 = placeTurnPieces(
      t1.state,
      'guest',
      [
        {colorId: 'c1', coord: {row: 2, col: 5}},
        {colorId: 'c4', coord: {row: 1, col: 2}},
      ],
      3_000,
    );
    expect(t2.ok).toBe(true);
    if (!t2.ok) return;

    // Through wall at (2,2) -> rejected
    const throughWall = [
      {row: 2, col: 0},
      {row: 2, col: 1},
      {row: 2, col: 2},
      {row: 2, col: 3},
      {row: 2, col: 4},
      {row: 2, col: 5},
    ];
    expect(
      evaluateSinglePath(t2.state, 'c1', throughWall).issues.some(
        (i) => i.code === 'wall_collision',
      ),
    ).toBe(true);

    // Through unpaired foreign piece c4 at (1,2) -> rejected
    const throughUnpaired = [
      {row: 2, col: 0},
      {row: 1, col: 0},
      {row: 1, col: 1},
      {row: 1, col: 2},
      {row: 1, col: 3},
      {row: 1, col: 4},
      {row: 1, col: 5},
      {row: 2, col: 5},
    ];
    expect(
      evaluateSinglePath(t2.state, 'c1', throughUnpaired).issues.some(
        (i) => i.code === 'foreign_endpoint',
      ),
    ).toBe(true);

    // Diagonal step -> rejected
    const diagonalPath = [
      {row: 2, col: 0},
      {row: 1, col: 1},
      {row: 1, col: 2},
      {row: 1, col: 3},
      {row: 1, col: 4},
      {row: 2, col: 5},
    ];
    expect(
      evaluateSinglePath(t2.state, 'c1', diagonalPath).issues.some(
        (i) => i.code === 'diagonal_step',
      ),
    ).toBe(true);

    // Cross-color overlap -> rejected
    const open = createInitialGameState(standardPreset, 'host', 1_000, true);
    const p1 = placeTurnPieces(open, 'host', [{colorId: 'c1', coord: {row: 0, col: 2}}], 2_000);
    if (!p1.ok) return;
    const p2 = placeTurnPieces(
      p1.state,
      'guest',
      [
        {colorId: 'c1', coord: {row: 5, col: 2}},
        {colorId: 'c2', coord: {row: 2, col: 0}},
      ],
      3_000,
    );
    if (!p2.ok) return;
    const p3 = placeTurnPieces(
      p2.state,
      'host',
      [
        {colorId: 'c2', coord: {row: 2, col: 5}},
        {colorId: 'c5', coord: {row: 9, col: 9}},
      ],
      4_000,
    );
    if (!p3.ok) return;

    const crossingResult = validateProofSolution(p3.state, {
      c1: [
        {row: 0, col: 2},
        {row: 1, col: 2},
        {row: 2, col: 2},
        {row: 3, col: 2},
        {row: 4, col: 2},
        {row: 5, col: 2},
      ],
      c2: [
        {row: 2, col: 0},
        {row: 2, col: 1},
        {row: 2, col: 2},
        {row: 2, col: 3},
        {row: 2, col: 4},
        {row: 2, col: 5},
      ],
    });
    expect(crossingResult.valid).toBe(false);
    expect(crossingResult.issues.some((i) => i.code === 'cell_overlap')).toBe(true);
  });

  it('proves both twin-anchors-xy and fortress-xy preset boards are solvable on turn 0', () => {
    // 1. twin-anchors-xy solution: Y inside, X along outer ring
    const twinState = createInitialGameState(xyPreset, 'host', 1_000, true);
    const twinSolution = validateProofSolution(twinState, {
      X: [
        {row: 1, col: 1},
        {row: 0, col: 1},
        {row: 0, col: 2},
        {row: 0, col: 3},
        {row: 0, col: 4},
        {row: 0, col: 5},
        {row: 0, col: 6},
        {row: 0, col: 7},
        {row: 0, col: 8},
        {row: 0, col: 9},
        {row: 1, col: 9},
        {row: 2, col: 9},
        {row: 3, col: 9},
        {row: 4, col: 9},
        {row: 5, col: 9},
        {row: 6, col: 9},
        {row: 7, col: 9},
        {row: 8, col: 9},
        {row: 8, col: 8},
      ],
      Y: [
        {row: 1, col: 8},
        {row: 2, col: 8},
        {row: 3, col: 8},
        {row: 4, col: 8},
        {row: 4, col: 7},
        {row: 4, col: 6},
        {row: 4, col: 5},
        {row: 4, col: 4},
        {row: 4, col: 3},
        {row: 4, col: 2},
        {row: 4, col: 1},
        {row: 5, col: 1},
        {row: 6, col: 1},
        {row: 7, col: 1},
        {row: 8, col: 1},
      ],
    });
    expect(twinSolution.valid).toBe(true);

    // 2. fortress-xy solution: X along left corridor, Y along right corridor
    const fortressState = createInitialGameState(fortressPreset, 'host', 1_000, true);
    const fortressSolution = validateProofSolution(fortressState, {
      X: [
        {row: 1, col: 1},
        {row: 2, col: 1},
        {row: 3, col: 1},
        {row: 4, col: 1},
        {row: 5, col: 1},
        {row: 6, col: 1},
        {row: 7, col: 1},
        {row: 8, col: 1},
        {row: 8, col: 2},
        {row: 8, col: 3},
        {row: 8, col: 4},
      ],
      Y: [
        {row: 1, col: 5},
        {row: 1, col: 6},
        {row: 1, col: 7},
        {row: 1, col: 8},
        {row: 2, col: 8},
        {row: 3, col: 8},
        {row: 4, col: 8},
        {row: 5, col: 8},
        {row: 6, col: 8},
        {row: 7, col: 8},
        {row: 8, col: 8},
      ],
    });
    expect(fortressSolution.valid).toBe(true);

    // Interactive stepping + backtracking
    const s1 = stepProofPath(fortressState, 'X', [], {row: 1, col: 1}, {});
    expect(s1.allowed).toBe(true);
    const s2 = stepProofPath(fortressState, 'X', s1.nextPath, {row: 2, col: 1}, {});
    expect(s2.allowed).toBe(true);
    const back = stepProofPath(fortressState, 'X', s2.nextPath, {row: 1, col: 1}, {});
    expect(back.action).toBe('backtrack');
    expect(back.nextPath).toHaveLength(1);
  });

  it('requires unpaired single pieces to also prove a >= 6-cell non-overlapping path', () => {
    const start = createInitialGameState(standardPreset, 'host', 1_000, true);
    const t1 = placeTurnPieces(start, 'host', [{colorId: 'c2', coord: {row: 3, col: 3}}], 2_000);
    expect(t1.ok).toBe(true);
    if (!t1.ok) return;

    // 5-cell path from unpaired c2 -> rejected as too short
    const shortSingle = validateProofSolution(t1.state, {
      c2: [
        {row: 3, col: 3},
        {row: 3, col: 4},
        {row: 3, col: 5},
        {row: 3, col: 6},
        {row: 3, col: 7},
      ],
    });
    expect(shortSingle.valid).toBe(false);
    expect(shortSingle.issues.some((i) => i.code === 'too_short' && i.colorId === 'c2')).toBe(true);

    // 6-cell path from unpaired c2 -> accepted
    const validSingle = validateProofSolution(t1.state, {
      c2: [
        {row: 3, col: 3},
        {row: 3, col: 4},
        {row: 3, col: 5},
        {row: 3, col: 6},
        {row: 3, col: 7},
        {row: 3, col: 8},
      ],
    });
    expect(validSingle.valid).toBe(true);
  });
});

describe('Board catalogue solvability', () => {
  const categoryOf = (id: string) => id.replace(/-\d+$/, '');

  function expectProvablySolvable(preset: {
    id: string;
    gridSize: number;
    walls: readonly {row: number; col: number}[];
    fixedPairs: readonly {colorId: string; a: {row: number; col: number}; b: {row: number; col: number}}[];
  }) {
    expect(verifyBoardLayout(preset), preset.id).toBe(true);
    if (preset.fixedPairs.length > 0) {
      const paths = solveBoardLayout(preset);
      expect(paths, preset.id).not.toBeNull();
      // Re-validate the witness with the same validator used during real proof phases.
      const state = createInitialGameState(preset as never, 'host', 0, false);
      expect(validateProofSolution(state, paths!).valid, preset.id).toBe(true);
    }
  }

  it('keeps ids unique and offers at least 10 boards in every non-trivial category', () => {
    const ids = BOARD_PRESETS.map((preset) => preset.id);
    expect(new Set(ids).size).toBe(ids.length);

    const counts = new Map<string, number>();
    for (const preset of BOARD_PRESETS) {
      counts.set(categoryOf(preset.id), (counts.get(categoryOf(preset.id)) ?? 0) + 1);
    }
    for (const category of ['citadel-walls', 'twin-anchors-xy', 'fortress-xy', 'corridor-walls']) {
      expect(counts.get(category), category).toBeGreaterThanOrEqual(10);
    }
  });

  it('proves every preset board solvable from its initial position', () => {
    for (const preset of BOARD_PRESETS) {
      expectProvablySolvable(preset);
    }
  });

  it('rejects unsolvable layouts', () => {
    const boxedIn = {
      gridSize: 10,
      walls: [
        {row: 0, col: 1},
        {row: 1, col: 0},
      ],
      fixedPairs: [{colorId: 'X', a: {row: 0, col: 0}, b: {row: 9, col: 9}}],
    };
    expect(verifyBoardLayout(boxedIn)).toBe(false);
  });

  it('generates verified random boards for every sub-mode across many seeds', () => {
    for (const mode of RANDOM_BOARD_MODES) {
      for (let seed = 1; seed <= 25; seed += 1) {
        let state = seed * 2654435761;
        const rng = () => {
          state = (state * 1664525 + 1013904223) % 4294967296;
          return state / 4294967296;
        };
        const board = generateRandomBoard(mode, rng);
        expectProvablySolvable(board);
        expect(board.fixedPairs.length > 0).toBe(mode.hasFixedPairs);
        expect(board.walls.length > 0).toBe(mode.wallSegments !== null);
      }
      expectProvablySolvable(selectBoardPreset(mode.id));
    }
  });
});
