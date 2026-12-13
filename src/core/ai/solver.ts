import {AI_CONFIG} from '../../config/ai.config';
import {GAME_CONFIG} from '../../config/game.config';
import {getProofTargets, isWithinBounds} from '../board';
import type {Coord, GameState, ProofPaths} from '../types';

/** The parts of a game state the solver reads: grid size, walls and every piece on the board. */
export type SolverBoard = Pick<GameState, 'gridSize' | 'walls' | 'pieces'>;

export type SolveStatus = 'solvable' | 'unsolvable' | 'unknown';

/**
 * - `solvable`: `paths` is a witness proof for every target on the board.
 * - `unsolvable`: the search finished and proved that no valid proof exists.
 * - `unknown`: the node budget or deadline ran out first; nothing is proven either way.
 */
export type SolveResult =
  | {readonly status: 'solvable'; readonly paths: ProofPaths; readonly nodes: number}
  | {readonly status: 'unsolvable' | 'unknown'; readonly nodes: number};

export interface SolveOptions {
  readonly minLength?: number;
  readonly nodeBudget?: number;
  readonly quickAttempts?: number;
  readonly quickNodeBudget?: number;
  /** Time (in the units of `now`) after which the solver stops and answers `unknown`. */
  readonly deadline?: number;
  readonly now?: () => number;
  readonly seed?: number;
  /**
   * A witness for an earlier position of the same game. Paths that are still valid are kept
   * as they are and only the other targets are routed, which is much faster after a move.
   */
  readonly hint?: ProofPaths;
}

const FREE = 0;
const BLOCKED = -1;

interface SearchGrid {
  readonly size: number;
  readonly cellCount: number;
  readonly baseCells: Int16Array;
  readonly neighbors: readonly (readonly number[])[];
}

interface SearchTarget {
  readonly colorId: string;
  /** Cell indices of the target's pieces: two for a pair, one for a single piece. */
  readonly endpoints: readonly number[];
}

function createSearchGrid(board: SolverBoard): SearchGrid {
  const size = board.gridSize;
  const cellCount = size * size;
  const baseCells = new Int16Array(cellCount);
  for (const blocker of [...board.walls, ...board.pieces.map((piece) => piece.coord)]) {
    if (isWithinBounds(blocker, size)) {
      baseCells[blocker.row * size + blocker.col] = BLOCKED;
    }
  }
  const neighbors: number[][] = [];
  for (let index = 0; index < cellCount; index += 1) {
    const row = Math.floor(index / size);
    const col = index % size;
    const list: number[] = [];
    if (row > 0) list.push(index - size);
    if (row < size - 1) list.push(index + size);
    if (col > 0) list.push(index - 1);
    if (col < size - 1) list.push(index + 1);
    neighbors.push(list);
  }
  return {size, cellCount, baseCells, neighbors};
}

/** Small deterministic generator so randomised attempts are reproducible. */
export function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Depth-first search that routes one target at a time, cell by cell. Every pruning rule only
 * removes branches that cannot lead to a solution (or that are dominated by a branch using a
 * subset of the same cells), so a search that finishes without a witness proves the board
 * unsolvable.
 */
class ProofSearch {
  public nodes = 0;
  public aborted = false;

  private readonly cells: Int16Array;
  private readonly pathIndex: Int16Array;
  private readonly componentOf: Int16Array;
  private readonly componentSize: number[] = [];
  private readonly componentDemand: number[] = [];
  private readonly queue: Int16Array;
  private readonly done: boolean[];
  private readonly solution: (number[] | null)[];
  private remaining: number;
  private activeTarget = -1;
  private activePath: number[] = [];
  private activeEnd = -1;

  constructor(
    private readonly grid: SearchGrid,
    private readonly targets: readonly SearchTarget[],
    private readonly minLength: number,
    private readonly nodeLimit: number,
    private readonly rng: (() => number) | null,
    private readonly now: () => number,
    private readonly deadline: number,
    private readonly checkInterval: number,
  ) {
    this.cells = grid.baseCells.slice();
    this.pathIndex = new Int16Array(grid.cellCount);
    this.componentOf = new Int16Array(grid.cellCount);
    this.queue = new Int16Array(grid.cellCount);
    this.done = targets.map(() => false);
    this.solution = targets.map(() => null);
    this.remaining = targets.length;
  }

  public run(): boolean {
    return this.feasible() && this.solveRemaining();
  }

  public toPaths(): ProofPaths {
    const size = this.grid.size;
    const paths: ProofPaths = {};
    this.targets.forEach((target, index) => {
      const cells = this.solution[index];
      if (cells) {
        paths[target.colorId] = cells.map(
          (cell): Coord => ({row: Math.floor(cell / size), col: cell % size}),
        );
      }
    });
    return paths;
  }

  private tick(): boolean {
    this.nodes += 1;
    if (
      this.nodes > this.nodeLimit ||
      (this.nodes % this.checkInterval === 0 && this.now() > this.deadline)
    ) {
      this.aborted = true;
    }
    return this.aborted;
  }

  private manhattan(a: number, b: number): number {
    const size = this.grid.size;
    return (
      Math.abs(Math.floor(a / size) - Math.floor(b / size)) + Math.abs((a % size) - (b % size))
    );
  }

  private freeNeighborCount(cell: number): number {
    let count = 0;
    for (const next of this.grid.neighbors[cell]) {
      if (this.cells[next] === FREE) count += 1;
    }
    return count;
  }

  /**
   * Fewest cells a pair path can still add after `head` (counting the end piece). Grid paths
   * alternate checkerboard colours, so the count keeps the parity of the Manhattan distance.
   */
  private pairStepsNeeded(pathLength: number, head: number, end: number): number {
    const distance = this.manhattan(head, end);
    let steps = Math.max(distance, this.minLength - pathLength);
    if ((steps - distance) % 2 !== 0) steps += 1;
    return steps;
  }

  private labelComponents(): void {
    const {cellCount, neighbors} = this.grid;
    this.componentOf.fill(-1);
    let count = 0;
    for (let start = 0; start < cellCount; start += 1) {
      if (this.cells[start] !== FREE || this.componentOf[start] !== -1) continue;
      let head = 0;
      let tail = 0;
      this.queue[tail++] = start;
      this.componentOf[start] = count;
      while (head < tail) {
        const cell = this.queue[head++];
        for (const next of neighbors[cell]) {
          if (this.cells[next] === FREE && this.componentOf[next] === -1) {
            this.componentOf[next] = count;
            this.queue[tail++] = next;
          }
        }
      }
      this.componentSize[count] = tail;
      this.componentDemand[count] = 0;
      count += 1;
    }
  }

  private touchesComponent(cell: number, component: number): boolean {
    for (const next of this.grid.neighbors[cell]) {
      if (this.componentOf[next] === component) return true;
    }
    return false;
  }

  /**
   * Necessary conditions for the remaining targets: each one needs a free region next to its
   * open end(s) that is large enough for the cells it must still add, and targets that can only
   * use one region must fit in it together.
   */
  private feasible(): boolean {
    this.labelComponents();
    for (let target = 0; target < this.targets.length; target += 1) {
      if (this.done[target]) continue;
      const endpoints = this.targets[target].endpoints;
      const isPair = endpoints.length === 2;
      let from: number;
      let to = -1;
      let need: number;
      if (target === this.activeTarget) {
        const path = this.activePath;
        from = path[path.length - 1];
        if (isPair) {
          to = this.activeEnd;
          need = this.pairStepsNeeded(path.length, from, to) - 1;
        } else {
          need = this.minLength - path.length;
        }
      } else if (isPair) {
        from = endpoints[0];
        to = endpoints[1];
        need = this.pairStepsNeeded(1, from, to) - 1;
      } else {
        from = endpoints[0];
        need = this.minLength - 1;
      }
      if (need <= 0) continue;

      let first = -1;
      let distinct = 0;
      for (const next of this.grid.neighbors[from]) {
        const component = this.componentOf[next];
        if (component < 0 || component === first || this.componentSize[component] < need) continue;
        if (to >= 0 && !this.touchesComponent(to, component)) continue;
        if (first === -1) {
          first = component;
          distinct = 1;
        } else {
          distinct = 2;
          break;
        }
      }
      if (distinct === 0) return false;
      if (distinct === 1) {
        this.componentDemand[first] += need;
        if (this.componentDemand[first] > this.componentSize[first]) return false;
      }
    }
    return true;
  }

  /** Most constrained target first: fewest free cells around its least open piece. */
  private selectTarget(): {readonly target: number; readonly start: number; readonly end: number} {
    let best = {target: -1, start: -1, end: -1};
    let bestScore = Infinity;
    for (let target = 0; target < this.targets.length; target += 1) {
      if (this.done[target]) continue;
      const endpoints = this.targets[target].endpoints;
      let score: number;
      let start = endpoints[0];
      let end = -1;
      if (endpoints.length === 2) {
        const freeA = this.freeNeighborCount(endpoints[0]);
        const freeB = this.freeNeighborCount(endpoints[1]);
        start = freeA <= freeB ? endpoints[0] : endpoints[1];
        end = freeA <= freeB ? endpoints[1] : endpoints[0];
        score = Math.min(freeA, freeB) * 100 - this.manhattan(start, end);
      } else {
        score = this.freeNeighborCount(start) * 100 + 50;
      }
      if (this.rng) score += this.rng() * 120;
      if (score < bestScore) {
        bestScore = score;
        best = {target, start, end};
      }
    }
    return best;
  }

  private solveRemaining(): boolean {
    if (this.remaining === 0) return true;
    const {target, start, end} = this.selectTarget();
    this.activeTarget = target;
    this.activePath = [start];
    this.activeEnd = end;
    this.pathIndex[start] = 0;
    return this.extend(target, this.activePath, end);
  }

  private completeTarget(target: number, path: number[]): boolean {
    this.solution[target] = path.slice();
    this.done[target] = true;
    this.remaining -= 1;
    const previous = {target: this.activeTarget, path: this.activePath, end: this.activeEnd};
    this.activeTarget = -1;
    const solved = this.feasible() && this.solveRemaining();
    this.activeTarget = previous.target;
    this.activePath = previous.path;
    this.activeEnd = previous.end;
    if (!solved) {
      this.solution[target] = null;
      this.done[target] = false;
      this.remaining += 1;
    }
    return solved;
  }

  /**
   * A pair path that touches one of its own earlier cells can be shortcut through that contact.
   * When the shortcut would still be long enough, the shorter path uses a subset of the same
   * cells and is explored on another branch, so this branch can be skipped.
   */
  private touchesOwnPath(target: number, path: readonly number[], next: number, end: number): boolean {
    const headIndex = path.length - 1;
    const tail = this.manhattan(next, end);
    for (const cell of this.grid.neighbors[next]) {
      let index: number;
      if (cell === path[0]) {
        index = 0;
      } else if (this.cells[cell] === target + 1) {
        index = this.pathIndex[cell];
      } else {
        continue;
      }
      if (index < headIndex && index + 2 + tail >= this.minLength) return true;
    }
    return false;
  }

  private orderMoves(path: readonly number[], end: number): number[] {
    const head = path[path.length - 1];
    const moves: number[] = [];
    const keys: number[] = [];
    for (const next of this.grid.neighbors[head]) {
      if (this.cells[next] !== FREE) continue;
      // Hug walls and other paths to keep open space in one piece.
      let key = this.freeNeighborCount(next);
      if (end >= 0) {
        const distance = this.manhattan(next, end);
        if (path.length + 1 + distance >= this.minLength) key += distance * 8;
      }
      if (this.rng) key += this.rng() * 6;
      let position = moves.length;
      while (position > 0 && keys[position - 1] > key) position -= 1;
      moves.splice(position, 0, next);
      keys.splice(position, 0, key);
    }
    return moves;
  }

  private extend(target: number, path: number[], end: number): boolean {
    const head = path[path.length - 1];
    const isPair = end >= 0;
    // Closing the pair as soon as it is long enough dominates every longer detour.
    if (isPair && this.manhattan(head, end) === 1 && path.length + 1 >= this.minLength) {
      if (this.tick()) return false;
      path.push(end);
      const solved = this.completeTarget(target, path);
      path.pop();
      return solved;
    }
    for (const next of this.orderMoves(path, end)) {
      if (this.tick()) return false;
      if (isPair && this.touchesOwnPath(target, path, next, end)) continue;
      this.cells[next] = target + 1;
      this.pathIndex[next] = path.length;
      path.push(next);
      const solved =
        !isPair && path.length >= this.minLength
          ? this.completeTarget(target, path)
          : this.feasible() && this.extend(target, path, end);
      path.pop();
      this.cells[next] = FREE;
      if (solved) return true;
      if (this.aborted) return false;
    }
    return false;
  }
}

/** True when `path` is still a valid route for `target` on `cells` (endpoints excluded). */
function hintPathFits(
  grid: SearchGrid,
  cells: Int16Array,
  target: SearchTarget,
  path: readonly Coord[],
  minLength: number,
): boolean {
  if (path.length < minLength) return false;
  const indices: number[] = [];
  for (const coord of path) {
    if (!isWithinBounds(coord, grid.size)) return false;
    indices.push(coord.row * grid.size + coord.col);
  }
  const [start, end] = target.endpoints;
  const first = indices[0];
  const last = indices[indices.length - 1];
  if (target.endpoints.length === 2) {
    if (!((first === start && last === end) || (first === end && last === start))) return false;
  } else if (first !== start) {
    return false;
  }
  const interiorEnd = target.endpoints.length === 2 ? indices.length - 1 : indices.length;
  const seen = new Set<number>([first]);
  for (let position = 1; position < indices.length; position += 1) {
    const cell = indices[position];
    if (seen.has(cell) || !grid.neighbors[indices[position - 1]].includes(cell)) return false;
    if (position < interiorEnd && cells[cell] !== FREE) return false;
    seen.add(cell);
  }
  return true;
}

/**
 * Decides whether every proof target on the board (complete pairs, fixed pairs and single
 * pieces) can be given non-overlapping orthogonal paths of at least `minLength` cells.
 * Randomised short searches run first; a final exhaustive search settles the rest.
 */
export function solveProof(board: SolverBoard, options: SolveOptions = {}): SolveResult {
  const config = AI_CONFIG.solver;
  const minLength = options.minLength ?? GAME_CONFIG.minProofPathLength;
  const now = options.now ?? (() => Date.now());
  const deadline = options.deadline ?? Infinity;
  const seed = options.seed ?? 1;
  const grid = createSearchGrid(board);
  const targets: SearchTarget[] = getProofTargets(board).map((target) => ({
    colorId: target.colorId,
    endpoints: target.endpoints
      .filter((coord) => isWithinBounds(coord, grid.size))
      .map((coord) => coord.row * grid.size + coord.col),
  }));
  if (targets.length === 0) {
    return {status: 'solvable', paths: {}, nodes: 0};
  }

  let nodes = 0;
  const attempts = options.quickAttempts ?? config.quickAttempts;
  const quickBudget = options.quickNodeBudget ?? config.quickNodeBudget;

  if (options.hint) {
    const frozen = grid.baseCells.slice();
    const kept: ProofPaths = {};
    const rest: SearchTarget[] = [];
    for (const target of targets) {
      const path = options.hint[target.colorId];
      if (path && hintPathFits(grid, frozen, target, path, minLength)) {
        kept[target.colorId] = path.map((coord) => ({row: coord.row, col: coord.col}));
        for (const coord of path) frozen[coord.row * grid.size + coord.col] = BLOCKED;
      } else {
        rest.push(target);
      }
    }
    if (rest.length === 0) {
      return {status: 'solvable', paths: kept, nodes};
    }
    // Failing here proves nothing (the kept paths may be in the way), so fall through after.
    for (let attempt = 0; attempt < config.hintAttempts; attempt += 1) {
      const search = new ProofSearch(
        {...grid, baseCells: frozen},
        rest,
        minLength,
        quickBudget,
        attempt === 0 ? null : createSeededRandom(seed + attempt),
        now,
        deadline,
        config.deadlineCheckInterval,
      );
      const found = search.run();
      nodes += search.nodes;
      if (found) {
        return {status: 'solvable', paths: {...kept, ...search.toPaths()}, nodes};
      }
      if (!search.aborted) break;
    }
  }

  const passes: {readonly limit: number; readonly rng: (() => number) | null}[] = [];
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    passes.push({limit: quickBudget, rng: createSeededRandom(seed + attempt)});
  }
  passes.push({limit: options.nodeBudget ?? config.nodeBudget, rng: null});

  for (const pass of passes) {
    const search = new ProofSearch(
      grid,
      targets,
      minLength,
      pass.limit,
      pass.rng,
      now,
      deadline,
      config.deadlineCheckInterval,
    );
    const found = search.run();
    nodes += search.nodes;
    if (found) {
      return {status: 'solvable', paths: search.toPaths(), nodes};
    }
    // Randomised ordering does not skip branches, so any finished pass is a full proof.
    if (!search.aborted) {
      return {status: 'unsolvable', nodes};
    }
    if (now() > deadline) break;
  }
  return {status: 'unknown', nodes};
}
