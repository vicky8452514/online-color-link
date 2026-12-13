import {AI_CONFIG, type DifficultyConfig} from '../../config/ai.config';
import {GAME_CONFIG} from '../../config/game.config';
import {
  coordKey,
  getAvailablePlayerColors,
  getColorRemainingCount,
  getRequiredPlacementsForTurn,
} from '../board';
import {validateProofSolution} from '../proof';
import {canCallImpossible, placeTurnPieces} from '../rules';
import type {Coord, GameState, PiecePlacement, PlayerRole, ProofPaths} from '../types';
import type {
  BotAction,
  BotDifficulty,
  BotReply,
  BotRequest,
  DecideRequest,
} from './ai.interface';
import {createSeededRandom, solveProof, type SolveResult} from './solver';

type Clock = () => number;

interface SafeMove {
  readonly placements: readonly PiecePlacement[];
  readonly state: GameState;
  readonly witness: ProofPaths;
  /** Free cells the witness leaves unused; fewer means a tighter board for the opponent. */
  readonly slack: number;
  /** Safe-by-construction placements left to the opponent (lookahead only). */
  opponentMobility: number;
}

/** Time the worker gets for a decision in this position. */
export function botTimeLimitMs(state: GameState, role: PlayerRole, difficulty: BotDifficulty): number {
  if (state.phase === 'proof' && state.defender === role) {
    return AI_CONFIG.proofTimeMs;
  }
  if (state.phase === 'placement' && state.currentTurn === role) {
    return AI_CONFIG.difficulty[difficulty].thinkTimeMs;
  }
  return 0;
}

function solveWithin(
  board: GameState,
  now: Clock,
  deadline: number,
  limitMs: number,
  hint: ProofPaths | null | undefined,
  seed: number,
): SolveResult {
  return solveProof(board, {
    hint: hint ?? undefined,
    now,
    deadline: Math.min(deadline, now() + limitMs),
    nodeBudget: Number.MAX_SAFE_INTEGER,
    seed,
  });
}

function emptyCells(state: GameState): Coord[] {
  const taken = new Set<string>([
    ...state.walls.map(coordKey),
    ...state.pieces.map((piece) => coordKey(piece.coord)),
  ]);
  const cells: Coord[] = [];
  for (let row = 0; row < state.gridSize; row += 1) {
    for (let col = 0; col < state.gridSize; col += 1) {
      if (!taken.has(coordKey({row, col}))) cells.push({row, col});
    }
  }
  return cells;
}

function witnessCellKeys(witness: ProofPaths | null | undefined): Set<string> {
  const keys = new Set<string>();
  for (const path of Object.values(witness ?? {})) {
    for (const cell of path) keys.add(coordKey(cell));
  }
  return keys;
}

/** Free cells (not walls, pieces or witness paths) left on the board. */
function slackOf(state: GameState, witness: ProofPaths): number {
  const used = witnessCellKeys(witness);
  return emptyCells(state).filter((cell) => !used.has(coordKey(cell))).length;
}

/** A random legal turn; `avoid` cells are skipped with probability `avoidBias` when possible. */
function randomTurn(
  state: GameState,
  rng: () => number,
  avoid: ReadonlySet<string>,
  avoidBias: number,
): PiecePlacement[] | null {
  const count = getRequiredPlacementsForTurn(state);
  const cells = emptyCells(state);
  const preferred = cells.filter((cell) => !avoid.has(coordKey(cell)));
  const placements: PiecePlacement[] = [];
  for (let index = 0; index < count; index += 1) {
    const colors = getAvailablePlayerColors(state, placements);
    const pool = preferred.length > 0 && rng() < avoidBias ? preferred : cells;
    const open = pool.filter(
      (cell) => !placements.some((item) => coordKey(item.coord) === coordKey(cell)),
    );
    if (colors.length === 0 || open.length === 0) return null;
    placements.push({
      colorId: colors[Math.floor(rng() * colors.length)],
      coord: open[Math.floor(rng() * open.length)],
    });
  }
  return placements.length > 0 ? placements : null;
}

function placementKey(placements: readonly PiecePlacement[]): string {
  return placements
    .map((item) => `${item.colorId}@${coordKey(item.coord)}`)
    .sort()
    .join('|');
}

function defend(
  state: GameState,
  witness: ProofPaths | null | undefined,
  now: Clock,
  deadline: number,
  seed: number,
): BotAction {
  if (witness && validateProofSolution(state, witness).valid) {
    return {type: 'submitProof', paths: witness};
  }
  const result = solveWithin(state, now, deadline, Infinity, witness, seed);
  if (result.status === 'solvable' && validateProofSolution(state, result.paths).valid) {
    return {type: 'submitProof', paths: result.paths};
  }
  return {type: 'forfeitProof'};
}

const STEPS: readonly Coord[] = [
  {row: 1, col: 0},
  {row: -1, col: 0},
  {row: 0, col: 1},
  {row: 0, col: -1},
];

/** A witness being edited while a move is built, plus the free cells no path uses. */
interface Plan {
  readonly paths: Map<string, Coord[]>;
  readonly slack: Map<string, Coord>;
  readonly placements: PiecePlacement[];
}

/** One placement whose new path comes straight from the plan, so it needs no search. */
interface Atom {
  readonly placement: PiecePlacement;
  readonly path: Coord[];
  readonly consumed: readonly Coord[];
  readonly freed: readonly Coord[];
}

function createPlan(state: GameState, witness: ProofPaths): Plan {
  const used = witnessCellKeys(witness);
  const slack = new Map<string, Coord>();
  for (const cell of emptyCells(state)) {
    if (!used.has(coordKey(cell))) slack.set(coordKey(cell), cell);
  }
  const paths = new Map<string, Coord[]>();
  for (const [colorId, path] of Object.entries(witness)) {
    paths.set(colorId, path.map((cell) => ({row: cell.row, col: cell.col})));
  }
  return {paths, slack, placements: []};
}

function piecesOf(state: GameState, plan: Plan, colorId: string): Coord[] {
  return [
    ...state.pieces.filter((piece) => piece.colorId === colorId).map((piece) => piece.coord),
    ...plan.placements.filter((item) => item.colorId === colorId).map((item) => item.coord),
  ];
}

/** `steps` free cells leading away from `start`, hugging occupied cells to save space. */
function slackWalk(
  start: Coord,
  steps: number,
  slack: ReadonlyMap<string, Coord>,
  rng: (() => number) | null,
): Coord[] | null {
  const walk: Coord[] = [];
  const visited = new Set<string>([coordKey(start)]);
  const openNeighbors = (cell: Coord): Coord[] =>
    STEPS.map((step) => ({row: cell.row + step.row, col: cell.col + step.col})).filter(
      (next) => slack.has(coordKey(next)) && !visited.has(coordKey(next)),
    );
  const extend = (cell: Coord): boolean => {
    if (walk.length === steps) return true;
    const options = openNeighbors(cell)
      .map((next) => ({next, key: openNeighbors(next).length + (rng ? rng() : 0)}))
      .sort((a, b) => a.key - b.key);
    for (const {next} of options) {
      visited.add(coordKey(next));
      walk.push(next);
      if (extend(next)) return true;
      walk.pop();
      visited.delete(coordKey(next));
    }
    return false;
  };
  return extend(start) ? walk : null;
}

/** Second pieces placed on a single piece's own witness path, cutting it to a valid pair. */
function closingAtoms(state: GameState, plan: Plan, minLength: number): Atom[] {
  const atoms: Atom[] = [];
  for (const [colorId, path] of plan.paths) {
    const pieces = piecesOf(state, plan, colorId);
    if (pieces.length !== 1 || getColorRemainingCount(state, colorId, plan.placements) === 0) {
      continue;
    }
    const oriented = coordKey(path[0]) === coordKey(pieces[0]) ? path : [...path].reverse();
    for (let index = minLength - 1; index < oriented.length; index += 1) {
      atoms.push({
        placement: {colorId, coord: oriented[index]},
        path: oriented.slice(0, index + 1),
        consumed: [],
        freed: oriented.slice(index + 1),
      });
    }
  }
  return atoms;
}

/** A new colour placed on a free cell that has room for its whole open path. */
function openingAtoms(
  state: GameState,
  plan: Plan,
  minLength: number,
  rng: () => number,
  tries: number,
): Atom[] {
  const colorId = getAvailablePlayerColors(state, plan.placements).find(
    (id) => piecesOf(state, plan, id).length === 0,
  );
  if (!colorId) return [];
  const cells = [...plan.slack.values()];
  const atoms: Atom[] = [];
  for (let attempt = 0; attempt < tries && cells.length > 0; attempt += 1) {
    const start = cells[Math.floor(rng() * cells.length)];
    const walk = slackWalk(start, minLength - 1, plan.slack, rng);
    if (walk) {
      const path = [start, ...walk];
      atoms.push({placement: {colorId, coord: start}, path, consumed: path, freed: []});
    }
  }
  return atoms;
}

function applyAtom(plan: Plan, atom: Atom): void {
  plan.placements.push(atom.placement);
  plan.paths.set(atom.placement.colorId, atom.path);
  for (const cell of atom.consumed) plan.slack.delete(coordKey(cell));
  for (const cell of atom.freed) plan.slack.set(coordKey(cell), cell);
}

/**
 * A random move that is safe by construction: every placement either closes a single piece on
 * its own witness path or opens a new colour in free space, so the witness stays valid.
 */
function buildSafeMove(
  state: GameState,
  witness: ProofPaths,
  minLength: number,
  rng: () => number,
): {readonly placements: PiecePlacement[]; readonly witness: ProofPaths} | null {
  const plan = createPlan(state, witness);
  for (let index = 0; index < getRequiredPlacementsForTurn(state); index += 1) {
    const atoms = [...closingAtoms(state, plan, minLength), ...openingAtoms(state, plan, minLength, rng, AI_CONFIG.openingTries)];
    if (atoms.length === 0) return null;
    applyAtom(plan, atoms[Math.floor(rng() * atoms.length)]);
  }
  return {placements: plan.placements, witness: Object.fromEntries(plan.paths)};
}

/** How many safe-by-construction placements the player to move has; few means pressure. */
function mobility(state: GameState, witness: ProofPaths, minLength: number): number {
  if (getRequiredPlacementsForTurn(state) === 0) return 0;
  const plan = createPlan(state, witness);
  let count = closingAtoms(state, plan, minLength).length;
  const hasFreshColor = getAvailablePlayerColors(state).some(
    (id) => piecesOf(state, plan, id).length === 0,
  );
  if (hasFreshColor) {
    for (const cell of plan.slack.values()) {
      if (slackWalk(cell, minLength - 1, plan.slack, null)) count += 1;
    }
  }
  return count;
}

/**
 * Whether the opponent has any turn left that keeps the board provable after `move`. Quick
 * construction settles most positions; otherwise random turns are searched. An "unknown" turn
 * counts as a reply, so a move is only called a kill when every sampled turn was disproven.
 */
function opponentCanReply(
  move: SafeMove,
  settings: DifficultyConfig,
  minLength: number,
  rng: () => number,
  now: Clock,
  deadline: number,
  seed: number,
): boolean {
  if (getRequiredPlacementsForTurn(move.state) === 0) return false;
  for (let attempt = 0; attempt < settings.killCheckReplies; attempt += 1) {
    if (buildSafeMove(move.state, move.witness, minLength, rng)) return true;
  }
  const avoid = witnessCellKeys(move.witness);
  const opponent = move.state.currentTurn;
  let tried = 0;
  for (let attempt = 0; attempt < settings.killCheckReplies * 4 && tried < settings.killCheckReplies; attempt += 1) {
    if (now() >= deadline) return true;
    const reply = randomTurn(move.state, rng, avoid, settings.offWitnessBias);
    if (!reply) return true;
    const next = placeTurnPieces(move.state, opponent, reply, move.state.phaseStartedAt);
    if (!next.ok) continue;
    tried += 1;
    const result = solveWithin(next.state, now, deadline, settings.killCheckMs, move.witness, seed + attempt);
    if (result.status !== 'unsolvable') return true;
  }
  return tried === 0;
}

function choosePlacement(
  state: GameState,
  role: PlayerRole,
  settings: DifficultyConfig,
  witness: ProofPaths | null | undefined,
  rng: () => number,
  now: Clock,
  deadline: number,
  seed: number,
): BotAction {
  const required = getRequiredPlacementsForTurn(state);
  const canCall = canCallImpossible(state, role);
  if (required === 0) {
    return canCall ? {type: 'callImpossible'} : {type: 'wait'};
  }

  const minLength = GAME_CONFIG.minProofPathLength;
  let hint = witness;
  // A witness for the board as it is now; an empty board has nothing to prove yet.
  let currentWitness: ProofPaths | null = canCall ? null : {};
  let boardStatus: SolveResult['status'] = 'solvable';
  if (canCall) {
    const current = solveWithin(state, now, deadline, settings.callCheckMs, witness, seed);
    boardStatus = current.status;
    if (current.status === 'unsolvable' && rng() >= settings.missImpossibleChance) {
      return {type: 'callImpossible'};
    }
    if (current.status === 'solvable') {
      hint = current.paths;
      currentWitness = current.paths;
    }
  }

  const avoid = witnessCellKeys(hint);
  if (rng() < settings.blunderChance) {
    const blunder = randomTurn(state, rng, avoid, 0);
    if (blunder) return {type: 'place', placements: blunder, witness: null};
  }

  const safeMoves: SafeMove[] = [];
  const seen = new Set<string>();
  const addSafeMove = (placements: readonly PiecePlacement[], next: GameState, paths: ProofPaths) => {
    safeMoves.push({
      placements,
      state: next,
      witness: paths,
      slack: slackOf(next, paths),
      opponentMobility: Infinity,
    });
  };

  if (currentWitness) {
    for (let index = 0; index < settings.constructiveCandidates && now() < deadline; index += 1) {
      const built = buildSafeMove(state, currentWitness, minLength, rng);
      if (!built) break;
      const key = placementKey(built.placements);
      if (seen.has(key)) continue;
      seen.add(key);
      const next = placeTurnPieces(state, role, built.placements, state.phaseStartedAt);
      if (next.ok && validateProofSolution(next.state, built.witness).valid) {
        addSafeMove(built.placements, next.state, built.witness);
      }
    }
  }

  let unprovenMove: readonly PiecePlacement[] | null = null;
  let anyMove: readonly PiecePlacement[] | null = null;
  let tried = 0;
  for (
    let attempt = 0;
    tried < settings.candidateCount && attempt < settings.candidateCount * 4 && now() < deadline;
    attempt += 1
  ) {
    const placements = randomTurn(state, rng, avoid, settings.offWitnessBias);
    if (!placements) break;
    const key = placementKey(placements);
    if (seen.has(key)) continue;
    seen.add(key);
    tried += 1;
    const next = placeTurnPieces(state, role, placements, state.phaseStartedAt);
    if (!next.ok) continue;
    anyMove ??= placements;
    const result = solveWithin(next.state, now, deadline, settings.candidateCheckMs, hint, seed + attempt);
    if (result.status === 'solvable') {
      addSafeMove(placements, next.state, result.paths);
    } else if (result.status === 'unknown') {
      unprovenMove ??= placements;
    }
  }

  if (safeMoves.length === 0) {
    if (canCall && boardStatus !== 'solvable' && settings.callWhenStuck) {
      return {type: 'callImpossible'};
    }
    const fallback = unprovenMove ?? anyMove ?? randomTurn(state, rng, avoid, 0);
    return fallback ? {type: 'place', placements: fallback, witness: null} : {type: 'callImpossible'};
  }

  safeMoves.sort((a, b) => a.slack - b.slack);
  if (settings.lookaheadCandidates > 0) {
    // Leave the opponent as few safe placements as possible.
    const examined = safeMoves.slice(0, settings.lookaheadCandidates);
    for (const move of examined) {
      if (now() >= deadline) break;
      move.opponentMobility = mobility(move.state, move.witness, minLength);
    }
    safeMoves.sort((a, b) => a.opponentMobility - b.opponentMobility || a.slack - b.slack);
    // A move after which the opponent cannot keep the board provable wins on the spot.
    for (const [index, move] of safeMoves.slice(0, settings.killCheckCandidates).entries()) {
      if (now() >= deadline) break;
      if (!opponentCanReply(move, settings, minLength, rng, now, deadline, seed + 1_000 * (index + 1))) {
        return {type: 'place', placements: move.placements, witness: move.witness};
      }
    }
  }
  const pick = safeMoves[Math.floor(rng() * Math.min(settings.pickFromTop, safeMoves.length))];
  return {type: 'place', placements: pick.placements, witness: pick.witness};
}

/**
 * Chooses the computer's next action. It only claims "impossible" on boards the solver has
 * proven unsolvable (or, when allowed, when it is stuck), and only places moves it has proven
 * solvable unless it has no such move or the difficulty makes it blunder on purpose.
 */
export function decideBotAction(
  request: DecideRequest,
  now: Clock = () => Date.now(),
  settings: DifficultyConfig = AI_CONFIG.difficulty[request.difficulty],
): BotAction {
  const {state, role} = request;
  const deadline = now() + request.timeLimitMs;
  const rng = createSeededRandom(request.seed);
  if (state.phase === 'proof') {
    return state.defender === role
      ? defend(state, request.witness, now, deadline, request.seed)
      : {type: 'wait'};
  }
  if (state.phase !== 'placement' || state.currentTurn !== role) {
    return {type: 'wait'};
  }
  return choosePlacement(state, role, settings, request.witness, rng, now, deadline, request.seed);
}

/** Answers one bot request; the deadline from `timeLimitMs` is the only search limit. */
export function handleBotRequest(request: BotRequest, now: Clock = () => Date.now()): BotReply {
  switch (request.kind) {
    case 'solve':
      return {
        kind: 'solve',
        result: solveProof(request.board, {
          hint: request.hint,
          now,
          deadline: now() + request.timeLimitMs,
          nodeBudget: Number.MAX_SAFE_INTEGER,
        }),
      };
    case 'decide':
      return {kind: 'decide', action: decideBotAction(request, now)};
  }
}

/**
 * Cheap answer used when the worker misses its deadline or fails. It claims nothing it has
 * not checked: a solve is "unknown", a defence uses the kept witness or concedes, and a
 * placement turn plays a random legal move.
 */
export function timeoutReply(request: BotRequest): BotReply {
  switch (request.kind) {
    case 'solve':
      return {kind: 'solve', result: {status: 'unknown', nodes: 0}};
    case 'decide': {
      const {state, role, witness} = request;
      let action: BotAction = {type: 'wait'};
      if (state.phase === 'proof' && state.defender === role) {
        action =
          witness && validateProofSolution(state, witness).valid
            ? {type: 'submitProof', paths: witness}
            : {type: 'forfeitProof'};
      } else if (state.phase === 'placement' && state.currentTurn === role) {
        const placements = randomTurn(state, createSeededRandom(request.seed), new Set(), 0);
        action = placements
          ? {type: 'place', placements, witness: null}
          : canCallImpossible(state, role)
            ? {type: 'callImpossible'}
            : {type: 'wait'};
      }
      return {kind: 'decide', action};
    }
  }
}
