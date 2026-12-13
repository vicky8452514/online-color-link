import {describe, expect, it} from 'vitest';
import {BOARD_PRESETS, type BoardPreset} from '../../src/config/boards.config';
import {coordKey, coordsEqual, getProofTargets, isWithinBounds} from '../../src/core/board';
import {solveProof} from '../../src/core/ai/solver';
import {validateProofSolution} from '../../src/core/proof';
import {createInitialGameState} from '../../src/core/rules';
import type {Coord, GameState} from '../../src/core/types';

type Cell = readonly [number, number];
type Piece = readonly [string, number, number];

function boardState(gridSize: number, walls: readonly Cell[], pieces: readonly Piece[]): GameState {
  const preset: BoardPreset = {
    id: 'solver-test',
    nameKey: '',
    descriptionKey: '',
    gridSize,
    walls: walls.map(([row, col]) => ({row, col})),
    fixedPairs: [],
  };
  const base = createInitialGameState(preset, 'host', 0, true);
  return {
    ...base,
    pieces: pieces.map(([colorId, row, col]) => ({
      colorId,
      coord: {row, col},
      isFixed: colorId === 'X' || colorId === 'Y',
      placedBy: null,
    })),
  };
}

function seeded(seed: number): () => number {
  let state = seed * 2654435761;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

/** Plain enumeration with no pruning, used as an independent oracle on small boards. */
function bruteForceSolvable(state: GameState, minLength: number): boolean {
  const targets = getProofTargets(state);
  const blocked = new Set<string>([
    ...state.walls.map(coordKey),
    ...state.pieces.map((piece) => coordKey(piece.coord)),
  ]);
  const used = new Set<string>();
  const steps: Coord[] = [
    {row: 1, col: 0},
    {row: -1, col: 0},
    {row: 0, col: 1},
    {row: 0, col: -1},
  ];

  const solveFrom = (index: number): boolean => {
    if (index === targets.length) return true;
    const target = targets[index];
    const end = target.isCompletePair ? target.endpoints[1] : null;
    const walk = (cell: Coord, length: number): boolean => {
      if (!end && length >= minLength) return solveFrom(index + 1);
      for (const step of steps) {
        const next = {row: cell.row + step.row, col: cell.col + step.col};
        if (!isWithinBounds(next, state.gridSize)) continue;
        if (end && coordsEqual(next, end)) {
          if (length + 1 >= minLength && solveFrom(index + 1)) return true;
          continue;
        }
        const key = coordKey(next);
        if (blocked.has(key) || used.has(key)) continue;
        used.add(key);
        const found = walk(next, length + 1);
        used.delete(key);
        if (found) return true;
      }
      return false;
    };
    return walk(target.endpoints[0], 1);
  };
  return solveFrom(0);
}

function expectWitness(state: GameState, minLength?: number) {
  const result = solveProof(state, minLength === undefined ? {} : {minLength});
  expect(result.status).toBe('solvable');
  if (result.status === 'solvable') {
    expect(validateProofSolution(state, result.paths, minLength).valid).toBe(true);
  }
  return result;
}

describe('Proof solver', () => {
  it('treats a board without proof targets as trivially solvable', () => {
    expect(solveProof(boardState(10, [], [])).status).toBe('solvable');
  });

  it('finds valid witnesses for distant, adjacent and two-apart pairs plus single pieces', () => {
    expectWitness(boardState(10, [], [['c1', 0, 0], ['c1', 9, 9]]));

    const adjacent = expectWitness(boardState(10, [], [['c1', 4, 4], ['c1', 4, 5]]));
    if (adjacent.status === 'solvable') {
      // Adjacent cells are an odd distance apart, so the path has an even cell count >= 6.
      expect(adjacent.paths.c1.length).toBe(6);
    }

    const twoApart = expectWitness(boardState(10, [], [['c1', 4, 4], ['c1', 4, 6]]));
    if (twoApart.status === 'solvable') {
      expect(twoApart.paths.c1.length).toBe(7);
    }

    expectWitness(boardState(10, [], [['c1', 0, 0], ['c2', 0, 2], ['c2', 2, 0], ['c3', 9, 9]]));
  });

  it('proves a single piece unsolvable when other pieces box it in', () => {
    const state = boardState(10, [], [['c1', 0, 0], ['c2', 0, 1], ['c2', 1, 0]]);
    expect(solveProof(state).status).toBe('unsolvable');
  });

  it('proves a single piece unsolvable when its open region is too small', () => {
    const state = boardState(
      10,
      [
        [0, 3],
        [1, 0],
        [1, 1],
        [1, 2],
      ],
      [['c1', 0, 0]],
    );
    expect(solveProof(state).status).toBe('unsolvable');
  });

  it('proves a pair unsolvable when its only corridor is shorter than the minimum length', () => {
    const state = boardState(
      10,
      [
        [1, 0],
        [1, 1],
        [1, 2],
        [1, 3],
        [0, 4],
      ],
      [['c1', 0, 0], ['c1', 0, 3]],
    );
    expect(solveProof(state).status).toBe('unsolvable');
  });

  it('proves crossing pairs unsolvable', () => {
    const state = boardState(3, [], [['c1', 1, 0], ['c1', 1, 2], ['c2', 0, 1], ['c2', 2, 1]]);
    expect(solveProof(state, {minLength: 2}).status).toBe('unsolvable');
  });

  it('finds witnesses for every preset board with fixed pairs', () => {
    for (const preset of BOARD_PRESETS.filter((item) => item.fixedPairs.length > 0)) {
      const state = createInitialGameState(preset, 'host', 0, true);
      const result = solveProof(state);
      expect(result.status, preset.id).toBe('solvable');
      if (result.status === 'solvable') {
        expect(validateProofSolution(state, result.paths).valid, preset.id).toBe(true);
      }
    }
  });

  it('answers unknown instead of guessing when the budget runs out', () => {
    const state = boardState(
      10,
      [],
      [
        ['c1', 0, 0],
        ['c1', 9, 9],
        ['c2', 0, 9],
        ['c2', 9, 0],
        ['c3', 4, 4],
        ['c3', 5, 5],
      ],
    );
    expect(solveProof(state, {quickAttempts: 0, nodeBudget: 3}).status).toBe('unknown');
  });

  it('reuses still-valid paths from an earlier witness and reroutes broken ones', () => {
    const before = boardState(10, [], [['c1', 0, 0], ['c1', 0, 9], ['c2', 9, 0], ['c2', 9, 9]]);
    const first = expectWitness(before);
    if (first.status !== 'solvable') return;

    const blockedCell = first.paths.c1[3];
    const after = boardState(10, [], [
      ['c1', 0, 0],
      ['c1', 0, 9],
      ['c2', 9, 0],
      ['c2', 9, 9],
      ['c3', blockedCell.row, blockedCell.col],
      ['c4', 5, 2],
      ['c4', 5, 7],
    ]);
    const second = solveProof(after, {hint: first.paths});
    expect(second.status).toBe('solvable');
    if (second.status === 'solvable') {
      expect(validateProofSolution(after, second.paths).valid).toBe(true);
      expect(second.paths.c2).toEqual(first.paths.c2);
    }

    // A hint that does not fit the board is ignored rather than trusted.
    const bogus = solveProof(after, {hint: {c1: [{row: 0, col: 0}, {row: 5, col: 5}]}});
    expect(bogus.status).toBe('solvable');
    if (bogus.status === 'solvable') {
      expect(validateProofSolution(after, bogus.paths).valid).toBe(true);
    }
  });

  it('agrees with plain enumeration on hundreds of small random boards', () => {
    let solvable = 0;
    let unsolvable = 0;
    let previousPaths = {};
    for (let seed = 1; seed <= 400; seed += 1) {
      const rng = seeded(seed);
      const gridSize = rng() < 0.5 ? 4 : 5;
      const minLength = [3, 4, 6][Math.floor(rng() * 3)];
      const taken = new Set<string>();
      const freeCell = (): Cell => {
        for (;;) {
          const cell: Cell = [Math.floor(rng() * gridSize), Math.floor(rng() * gridSize)];
          const key = `${cell[0]},${cell[1]}`;
          if (!taken.has(key)) {
            taken.add(key);
            return cell;
          }
        }
      };
      const walls = Array.from({length: Math.floor(rng() * 4)}, freeCell);
      const pieces: Piece[] = [];
      const colorCount = 1 + Math.floor(rng() * (gridSize === 4 ? 3 : 2));
      for (let color = 1; color <= colorCount; color += 1) {
        const count = rng() < 0.7 ? 2 : 1;
        for (let piece = 0; piece < count; piece += 1) {
          pieces.push([`c${color}`, ...freeCell()]);
        }
      }
      const state = boardState(gridSize, walls, pieces);
      const expected = bruteForceSolvable(state, minLength);
      // Half of the runs pass an unrelated earlier witness as a hint; it must never change answers.
      const hint = seed % 2 === 0 ? previousPaths : undefined;
      const result = solveProof(state, {minLength, seed, hint});
      expect(result.status, `seed ${seed}`).toBe(expected ? 'solvable' : 'unsolvable');
      if (result.status === 'solvable') {
        previousPaths = result.paths;
        expect(validateProofSolution(state, result.paths, minLength).valid, `seed ${seed}`).toBe(
          true,
        );
        solvable += 1;
      } else {
        unsolvable += 1;
      }
    }
    // Make sure the random sample exercises both answers.
    expect(solvable).toBeGreaterThan(40);
    expect(unsolvable).toBeGreaterThan(40);
  });
});
