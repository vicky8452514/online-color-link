import {GAME_CONFIG} from '../config/game.config';
import {
  coordKey,
  coordsEqual,
  getProofTargets,
  isOrthogonallyAdjacent,
  isWithinBounds,
} from './board';
import type {
  Coord,
  GameState,
  ProofPaths,
  ProofValidationIssue,
  ProofValidationResult,
} from './types';

export interface SinglePathEvaluation {
  readonly valid: boolean;
  readonly connected: boolean;
  readonly length: number;
  readonly issues: readonly ProofValidationIssue[];
}

export function evaluateSinglePath(
  state: GameState,
  colorId: string,
  path: readonly Coord[],
  minLength: number = GAME_CONFIG.minProofPathLength,
): SinglePathEvaluation {
  const target = getProofTargets(state).find((item) => item.colorId === colorId);
  const issues: ProofValidationIssue[] = [];

  if (!target || path.length === 0) {
    return {
      valid: false,
      connected: false,
      length: path.length,
      issues: [{code: 'missing_path', colorId}],
    };
  }

  const wallKeys = new Set(state.walls.map(coordKey));
  const foreignEndpointKeys = new Set<string>();
  for (const piece of state.pieces) {
    if (piece.colorId !== colorId) {
      foreignEndpointKeys.add(coordKey(piece.coord));
    }
  }

  const visited = new Set<string>();
  for (let index = 0; index < path.length; index += 1) {
    const cell = path[index];
    if (!isWithinBounds(cell, state.gridSize)) {
      issues.push({code: 'out_of_bounds', colorId, coord: cell});
      continue;
    }

    const key = coordKey(cell);
    if (wallKeys.has(key)) {
      issues.push({code: 'wall_collision', colorId, coord: cell});
    }
    if (foreignEndpointKeys.has(key)) {
      issues.push({code: 'foreign_endpoint', colorId, coord: cell});
    }
    if (visited.has(key)) {
      issues.push({code: 'cell_overlap', colorId, coord: cell});
    }
    visited.add(key);

    if (index > 0 && !isOrthogonallyAdjacent(path[index - 1], cell)) {
      issues.push({code: 'diagonal_step', colorId, coord: cell});
    }
  }

  const first = path[0];
  const last = path[path.length - 1];
  let connected = false;

  if (target.isCompletePair && target.endpoints.length >= 2) {
    const [a, b] = target.endpoints;
    connected =
      path.length >= 2 &&
      ((coordsEqual(first, a) && coordsEqual(last, b)) ||
        (coordsEqual(first, b) && coordsEqual(last, a)));
  } else if (target.endpoints.length === 1) {
    // An unpaired single piece must prove an open orthogonal path starting from itself of length >= minLength.
    const [anchor] = target.endpoints;
    connected = coordsEqual(first, anchor) || coordsEqual(last, anchor);
  }

  if (!connected) {
    issues.push({code: 'disconnected', colorId});
  }

  if (path.length < minLength) {
    issues.push({code: 'too_short', colorId, length: path.length});
  }

  return {
    valid: issues.length === 0,
    connected,
    length: path.length,
    issues,
  };
}

export function validateProofSolution(
  state: GameState,
  paths: ProofPaths,
  minLength: number = GAME_CONFIG.minProofPathLength,
): ProofValidationResult {
  const targets = getProofTargets(state);
  const issues: ProofValidationIssue[] = [];
  const validColorIds: string[] = [];
  const globalCellOwner = new Map<string, string>();

  for (const target of targets) {
    const path = paths[target.colorId] ?? [];
    const evaluation = evaluateSinglePath(state, target.colorId, path, minLength);

    let hasCrossOverlap = false;
    for (const cell of path) {
      if (!isWithinBounds(cell, state.gridSize)) {
        continue;
      }
      const key = coordKey(cell);
      const owner = globalCellOwner.get(key);
      if (owner && owner !== target.colorId) {
        hasCrossOverlap = true;
        issues.push({code: 'cell_overlap', colorId: target.colorId, coord: cell});
      } else {
        globalCellOwner.set(key, target.colorId);
      }
    }

    if (evaluation.valid && !hasCrossOverlap) {
      validColorIds.push(target.colorId);
    } else {
      issues.push(...evaluation.issues);
    }
  }

  return {
    valid:
      targets.length > 0 &&
      issues.length === 0 &&
      validColorIds.length === targets.length,
    validColorIds,
    issues,
  };
}

export function stepProofPath(
  state: GameState,
  colorId: string,
  currentPath: readonly Coord[],
  nextCoord: Coord,
  allPaths: ProofPaths,
): {
  readonly allowed: boolean;
  readonly action: 'start' | 'append' | 'backtrack' | 'reject';
  readonly nextPath: Coord[];
} {
  if (!isWithinBounds(nextCoord, state.gridSize)) {
    return {allowed: false, action: 'reject', nextPath: [...currentPath]};
  }

  const target = getProofTargets(state).find((item) => item.colorId === colorId);
  if (!target) {
    return {allowed: false, action: 'reject', nextPath: [...currentPath]};
  }

  if (currentPath.length === 0) {
    if (target.endpoints.some((ep) => coordsEqual(nextCoord, ep))) {
      return {allowed: true, action: 'start', nextPath: [nextCoord]};
    }
    return {allowed: false, action: 'reject', nextPath: []};
  }

  if (
    currentPath.length >= 2 &&
    coordsEqual(currentPath[currentPath.length - 2], nextCoord)
  ) {
    return {
      allowed: true,
      action: 'backtrack',
      nextPath: currentPath.slice(0, -1),
    };
  }

  const head = currentPath[currentPath.length - 1];
  if (coordsEqual(head, nextCoord)) {
    return {allowed: false, action: 'reject', nextPath: [...currentPath]};
  }

  if (target.isCompletePair && target.endpoints.length >= 2) {
    const [a, b] = target.endpoints;
    const start = currentPath[0];
    const alreadyConnected =
      currentPath.length >= 2 &&
      ((coordsEqual(start, a) && coordsEqual(head, b)) ||
        (coordsEqual(start, b) && coordsEqual(head, a)));
    if (alreadyConnected) {
      return {allowed: false, action: 'reject', nextPath: [...currentPath]};
    }
  }

  if (!isOrthogonallyAdjacent(head, nextCoord)) {
    return {allowed: false, action: 'reject', nextPath: [...currentPath]};
  }

  const nextKey = coordKey(nextCoord);
  if (state.walls.some((wall) => coordKey(wall) === nextKey)) {
    return {allowed: false, action: 'reject', nextPath: [...currentPath]};
  }
  if (currentPath.some((cell) => coordKey(cell) === nextKey)) {
    return {allowed: false, action: 'reject', nextPath: [...currentPath]};
  }
  for (const piece of state.pieces) {
    if (piece.colorId !== colorId && coordsEqual(piece.coord, nextCoord)) {
      return {allowed: false, action: 'reject', nextPath: [...currentPath]};
    }
  }
  for (const [otherColor, otherPath] of Object.entries(allPaths)) {
    if (otherColor !== colorId && otherPath.some((cell) => coordKey(cell) === nextKey)) {
      return {allowed: false, action: 'reject', nextPath: [...currentPath]};
    }
  }

  return {
    allowed: true,
    action: 'append',
    nextPath: [...currentPath, nextCoord],
  };
}

export interface BoardLayout {
  readonly gridSize: number;
  readonly walls: readonly Coord[];
  readonly fixedPairs: readonly {
    readonly colorId: string;
    readonly a: Coord;
    readonly b: Coord;
  }[];
}

const ORTHOGONAL_STEPS: readonly Coord[] = [
  {row: -1, col: 0},
  {row: 1, col: 0},
  {row: 0, col: -1},
  {row: 0, col: 1},
];

/** True when every non-wall cell can reach every other non-wall cell orthogonally. */
export function isFreeSpaceConnected(layout: BoardLayout): boolean {
  const blocked = new Set(layout.walls.map(coordKey));
  const free: Coord[] = [];
  for (let row = 0; row < layout.gridSize; row += 1) {
    for (let col = 0; col < layout.gridSize; col += 1) {
      if (!blocked.has(coordKey({row, col}))) {
        free.push({row, col});
      }
    }
  }
  if (free.length === 0) {
    return false;
  }
  const seen = new Set<string>([coordKey(free[0])]);
  const queue: Coord[] = [free[0]];
  while (queue.length > 0) {
    const head = queue.pop() as Coord;
    for (const step of ORTHOGONAL_STEPS) {
      const next = {row: head.row + step.row, col: head.col + step.col};
      const key = coordKey(next);
      if (isWithinBounds(next, layout.gridSize) && !blocked.has(key) && !seen.has(key)) {
        seen.add(key);
        queue.push(next);
      }
    }
  }
  return seen.size === free.length;
}

const HEURISTIC_ROUTING_ATTEMPTS = 400;

/** Deterministic pseudo-random sequence so witness search is reproducible. */
function seededRandom(seed: number): () => number {
  let state = (seed + 1) * 2654435761;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

/** Cheapest orthogonal route from `from` to `to` where each cell has a noisy cost; null if cut off. */
function routeWithNoise(
  layout: BoardLayout,
  from: Coord,
  to: Coord,
  blocked: ReadonlySet<string>,
  random: () => number,
): Coord[] | null {
  const size = layout.gridSize;
  const noise = Array.from({length: size * size}, () => 1 + random() * 2);
  const dist = new Map<string, number>([[coordKey(from), 0]]);
  const prev = new Map<string, Coord>();
  const open: Coord[] = [from];
  const done = new Set<string>();
  while (open.length > 0) {
    let best = 0;
    for (let i = 1; i < open.length; i += 1) {
      if ((dist.get(coordKey(open[i])) as number) < (dist.get(coordKey(open[best])) as number)) {
        best = i;
      }
    }
    const head = open.splice(best, 1)[0];
    const headKey = coordKey(head);
    if (done.has(headKey)) {
      continue;
    }
    done.add(headKey);
    if (coordsEqual(head, to)) {
      const route: Coord[] = [head];
      let cursor = headKey;
      while (prev.has(cursor)) {
        const before = prev.get(cursor) as Coord;
        route.unshift(before);
        cursor = coordKey(before);
      }
      return route;
    }
    for (const step of ORTHOGONAL_STEPS) {
      const next = {row: head.row + step.row, col: head.col + step.col};
      const key = coordKey(next);
      if (!isWithinBounds(next, size) || done.has(key)) {
        continue;
      }
      if (!coordsEqual(next, to) && blocked.has(key)) {
        continue;
      }
      const cost = (dist.get(headKey) as number) + noise[next.row * size + next.col];
      if (cost < (dist.get(key) ?? Infinity)) {
        dist.set(key, cost);
        prev.set(key, head);
        open.push(next);
      }
    }
  }
  return null;
}

/** Fast witness search: route pairs one after another with randomised costs and pair order. */
function solveByNoisyRouting(
  layout: BoardLayout,
  baseBlocked: ReadonlySet<string>,
  minLength: number,
): ProofPaths | null {
  for (let attempt = 0; attempt < HEURISTIC_ROUTING_ATTEMPTS; attempt += 1) {
    const random = seededRandom(attempt);
    const order = [...layout.fixedPairs].sort(() => random() - 0.5);
    const blocked = new Set(baseBlocked);
    const solution: ProofPaths = {};
    let failed = false;
    for (const pair of order) {
      const route = routeWithNoise(layout, pair.a, pair.b, blocked, random);
      if (!route || route.length < minLength) {
        failed = true;
        break;
      }
      solution[pair.colorId] = route;
      for (const cell of route) {
        blocked.add(coordKey(cell));
      }
    }
    if (!failed) {
      return solution;
    }
  }
  return null;
}

/**
 * Exhaustive search for non-overlapping connecting paths (each at least `minLength` cells)
 * for every fixed pair of a layout. Returns a witness solution, or null when none is found
 * within `nodeBudget` search steps (budget exhaustion is treated as "not proven solvable").
 */
export function solveBoardLayout(
  layout: BoardLayout,
  minLength: number = GAME_CONFIG.minProofPathLength,
  nodeBudget = 50000,
): ProofPaths | null {
  const blocked = new Set<string>(layout.walls.map(coordKey));
  for (const pair of layout.fixedPairs) {
    blocked.add(coordKey(pair.a));
    blocked.add(coordKey(pair.b));
  }
  const quick = solveByNoisyRouting(layout, blocked, minLength);
  if (quick) {
    return quick;
  }
  const solution: ProofPaths = {};
  let nodes = 0;

  // True when `from` can still reach `to` orthogonally without touching walls, endpoints of
  // other pairs, or cells in `used`. Used to prune partial paths that cut off a pair.
  const canReach = (from: Coord, to: Coord, used: ReadonlySet<string>): boolean => {
    const seen = new Set<string>([coordKey(from)]);
    const stack: Coord[] = [from];
    while (stack.length > 0) {
      const head = stack.pop() as Coord;
      for (const step of ORTHOGONAL_STEPS) {
        const next = {row: head.row + step.row, col: head.col + step.col};
        if (!isWithinBounds(next, layout.gridSize)) {
          continue;
        }
        if (coordsEqual(next, to)) {
          return true;
        }
        const key = coordKey(next);
        if (!blocked.has(key) && !used.has(key) && !seen.has(key)) {
          seen.add(key);
          stack.push(next);
        }
      }
    }
    return false;
  };

  const remainingPairsStillReachable = (fromIndex: number, used: ReadonlySet<string>): boolean => {
    for (let index = fromIndex; index < layout.fixedPairs.length; index += 1) {
      const pair = layout.fixedPairs[index];
      if (!canReach(pair.a, pair.b, used)) {
        return false;
      }
    }
    return true;
  };

  const extend = (pairIndex: number, path: Coord[], used: Set<string>): boolean => {
    const pair = layout.fixedPairs[pairIndex];
    const head = path[path.length - 1];
    const candidates = ORTHOGONAL_STEPS.map((step) => ({
      row: head.row + step.row,
      col: head.col + step.col,
    }))
      .filter((cell) => isWithinBounds(cell, layout.gridSize))
      .sort(
        (p, q) =>
          Math.abs(p.row - pair.b.row) + Math.abs(p.col - pair.b.col) -
          (Math.abs(q.row - pair.b.row) + Math.abs(q.col - pair.b.col)),
      );
    for (const next of candidates) {
      nodes += 1;
      if (nodes > nodeBudget) {
        return false;
      }
      if (coordsEqual(next, pair.b)) {
        if (path.length + 1 >= minLength) {
          solution[pair.colorId] = [...path, next];
          if (solveFrom(pairIndex + 1, used)) {
            return true;
          }
          delete solution[pair.colorId];
        }
        continue;
      }
      const key = coordKey(next);
      if (blocked.has(key) || used.has(key)) {
        continue;
      }
      used.add(key);
      path.push(next);
      const found =
        canReach(next, pair.b, used) &&
        remainingPairsStillReachable(pairIndex + 1, used) &&
        extend(pairIndex, path, used);
      path.pop();
      used.delete(key);
      if (found) {
        return true;
      }
    }
    return false;
  };

  const solveFrom = (pairIndex: number, usedBefore: Set<string>): boolean => {
    if (pairIndex >= layout.fixedPairs.length) {
      return true;
    }
    // Reserve the cells of earlier solved paths so later pairs cannot cross them.
    const used = new Set<string>(usedBefore);
    for (const path of Object.values(solution)) {
      for (const cell of path) {
        used.add(coordKey(cell));
      }
    }
    const pair = layout.fixedPairs[pairIndex];
    return extend(pairIndex, [pair.a], used);
  };

  return solveFrom(0, new Set()) ? solution : null;
}

/** A layout is provably solvable when free space is connected, all fixed pairs have a witness proof, and it has room for every piece. */
export function verifyBoardLayout(layout: BoardLayout): boolean {
  const requiredCells = GAME_CONFIG.playerColorCount * GAME_CONFIG.piecesPerColor;
  const freeCells =
    layout.gridSize * layout.gridSize - layout.walls.length - layout.fixedPairs.length * 2;
  if (freeCells < requiredCells + GAME_CONFIG.minProofPathLength) {
    return false;
  }
  if (!isFreeSpaceConnected(layout)) {
    return false;
  }
  return solveBoardLayout(layout) !== null;
}
