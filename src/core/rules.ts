import type {BoardPreset} from '../config/boards.config';
import {GAME_CONFIG} from '../config/game.config';
import {canPlaceTurnPieces, getProofTargets} from './board';
import {validateProofSolution} from './proof';
import type {
  BoardPiece,
  GameState,
  PiecePlacement,
  PlayerRole,
  ProofPaths,
  ProofValidationResult,
  RematchVote,
  RematchVotesState,
} from './types';

export function getOpponent(role: PlayerRole): PlayerRole {
  return role === 'host' ? 'guest' : 'host';
}

export function selectRandomStartingPlayer(rng: () => number = Math.random): PlayerRole {
  return rng() < 0.5 ? 'host' : 'guest';
}

export function createInitialGameState(
  preset: BoardPreset,
  startingPlayer: PlayerRole = 'host',
  now: number = Date.now(),
  startImmediately: boolean = false,
): GameState {
  const fixedPieces: BoardPiece[] = [];
  for (const pair of preset.fixedPairs) {
    fixedPieces.push(
      {
        colorId: pair.colorId,
        coord: {row: pair.a.row, col: pair.a.col},
        isFixed: true,
        placedBy: null,
      },
      {
        colorId: pair.colorId,
        coord: {row: pair.b.row, col: pair.b.col},
        isFixed: true,
        placedBy: null,
      },
    );
  }

  return {
    boardId: preset.id,
    gridSize: preset.gridSize,
    walls: preset.walls.map((w) => ({row: w.row, col: w.col})),
    pieces: fixedPieces,
    phase: startImmediately ? 'placement' : 'waiting',
    startingPlayer,
    currentTurn: startingPlayer,
    lastPlacer: null,
    challenger: null,
    defender: null,
    proofPaths: {},
    phaseStartedAt: now,
    phaseDurationSeconds: GAME_CONFIG.turnDurationSeconds,
    winner: null,
    winReason: null,
    turnCount: 0,
  };
}

export function startMatch(state: GameState, now: number = Date.now()): GameState {
  if (state.phase !== 'waiting') {
    return state;
  }
  return {
    ...state,
    phase: 'placement',
    currentTurn: state.startingPlayer,
    phaseStartedAt: now,
    phaseDurationSeconds: GAME_CONFIG.turnDurationSeconds,
  };
}

export function placeTurnPieces(
  state: GameState,
  actor: PlayerRole,
  placements: readonly PiecePlacement[],
  now: number = Date.now(),
): {readonly ok: true; readonly state: GameState} | {readonly ok: false; readonly error: string} {
  if (state.phase !== 'placement') {
    return {ok: false, error: 'not_in_placement_phase'};
  }
  if (state.currentTurn !== actor) {
    return {ok: false, error: 'not_your_turn'};
  }

  const check = canPlaceTurnPieces(state, placements);
  if (!check.valid) {
    return {ok: false, error: check.reason ?? 'invalid_placement'};
  }

  const addedPieces: BoardPiece[] = placements.map((item) => ({
    colorId: item.colorId,
    coord: {row: item.coord.row, col: item.coord.col},
    isFixed: false,
    placedBy: actor,
  }));

  return {
    ok: true,
    state: {
      ...state,
      pieces: [...state.pieces, ...addedPieces],
      lastPlacer: actor,
      currentTurn: getOpponent(actor),
      phaseStartedAt: now,
      phaseDurationSeconds: GAME_CONFIG.turnDurationSeconds,
      turnCount: state.turnCount + 1,
    },
  };
}

export function canCallImpossible(state: GameState, actor: PlayerRole): boolean {
  return (
    state.phase === 'placement' &&
    state.currentTurn === actor &&
    getProofTargets(state).length > 0
  );
}

export function callImpossible(
  state: GameState,
  actor: PlayerRole,
  now: number = Date.now(),
): {readonly ok: true; readonly state: GameState} | {readonly ok: false; readonly error: string} {
  if (!canCallImpossible(state, actor)) {
    return {ok: false, error: 'cannot_call_impossible'};
  }

  const defender = state.lastPlacer ?? getOpponent(actor);
  return {
    ok: true,
    state: {
      ...state,
      phase: 'proof',
      challenger: actor,
      defender,
      currentTurn: defender,
      proofPaths: {},
      phaseStartedAt: now,
      phaseDurationSeconds: GAME_CONFIG.proofDurationSeconds,
    },
  };
}

export function updateProofPaths(
  state: GameState,
  actor: PlayerRole,
  proofPaths: ProofPaths,
): {readonly ok: true; readonly state: GameState} | {readonly ok: false; readonly error: string} {
  if (state.phase !== 'proof') {
    return {ok: false, error: 'not_in_proof_phase'};
  }
  if (state.defender !== actor) {
    return {ok: false, error: 'not_defender'};
  }

  const sanitized: ProofPaths = {};
  for (const target of getProofTargets(state)) {
    const coords = proofPaths[target.colorId];
    if (Array.isArray(coords) && coords.length > 0) {
      sanitized[target.colorId] = coords.map((c) => ({row: c.row, col: c.col}));
    }
  }

  return {
    ok: true,
    state: {
      ...state,
      proofPaths: sanitized,
    },
  };
}

export function submitProof(
  state: GameState,
  actor: PlayerRole,
  proofPaths: ProofPaths,
  now: number = Date.now(),
):
  | {readonly ok: true; readonly state: GameState; readonly validation: ProofValidationResult}
  | {readonly ok: false; readonly error: string; readonly validation?: ProofValidationResult} {
  if (state.phase !== 'proof') {
    return {ok: false, error: 'not_in_proof_phase'};
  }
  if (state.defender !== actor) {
    return {ok: false, error: 'not_defender'};
  }

  const validation = validateProofSolution(state, proofPaths, GAME_CONFIG.minProofPathLength);
  if (!validation.valid) {
    return {ok: false, error: 'proof_invalid', validation};
  }

  return {
    ok: true,
    validation,
    state: {
      ...state,
      proofPaths,
      phase: 'finished',
      winner: actor,
      winReason: 'proof_success',
      phaseStartedAt: now,
    },
  };
}

/** True when the game ended because the given seat proved its board, leaving paths to look at. */
export function hasProofBy(state: GameState, role: PlayerRole): boolean {
  return state.phase === 'finished' && state.winReason === 'proof_success' && state.winner === role;
}

/** The first `count` proof paths, in target order, for drawing a solution colour by colour. */
export function firstProofPaths(state: GameState, count: number): ProofPaths {
  const shown: Record<string, ProofPaths[string]> = {};
  for (const {colorId} of getProofTargets(state).slice(0, count)) {
    const path = state.proofPaths[colorId];
    if (path) {
      shown[colorId] = path;
    }
  }
  return shown;
}

export function forfeitProof(
  state: GameState,
  actor: PlayerRole,
  now: number = Date.now(),
): {readonly ok: true; readonly state: GameState} | {readonly ok: false; readonly error: string} {
  if (state.phase !== 'proof') {
    return {ok: false, error: 'not_in_proof_phase'};
  }
  if (state.defender !== actor) {
    return {ok: false, error: 'not_defender'};
  }

  return {
    ok: true,
    state: {
      ...state,
      phase: 'finished',
      winner: state.challenger ?? getOpponent(actor),
      winReason: 'proof_failed',
      phaseStartedAt: now,
    },
  };
}

export function concedeGame(
  state: GameState,
  actor: PlayerRole,
  now: number = Date.now(),
): {readonly ok: true; readonly state: GameState} | {readonly ok: false; readonly error: string} {
  if (state.phase === 'finished' || state.phase === 'waiting') {
    return {ok: false, error: 'game_not_active'};
  }

  return {
    ok: true,
    state: {
      ...state,
      phase: 'finished',
      winner: getOpponent(actor),
      winReason: 'concede',
      phaseStartedAt: now,
    },
  };
}

export function evaluatePhaseTimeout(
  state: GameState,
  now: number = Date.now(),
): {readonly timedOut: boolean; readonly state: GameState} {
  if (state.phase !== 'placement' && state.phase !== 'proof') {
    return {timedOut: false, state};
  }

  const deadlineMs = state.phaseStartedAt + state.phaseDurationSeconds * 1000;
  if (now < deadlineMs) {
    return {timedOut: false, state};
  }

  if (state.phase === 'placement') {
    return {
      timedOut: true,
      state: {
        ...state,
        phase: 'finished',
        winner: getOpponent(state.currentTurn),
        winReason: 'turn_timeout',
        phaseStartedAt: now,
      },
    };
  }

  return {
    timedOut: true,
    state: {
      ...state,
      phase: 'finished',
      winner: state.challenger ?? getOpponent(state.currentTurn),
      winReason: 'proof_timeout',
      phaseStartedAt: now,
    },
  };
}

export function applyDisconnectTimeout(
  state: GameState,
  disconnectedRole: PlayerRole,
  now: number = Date.now(),
): GameState {
  if (state.phase === 'finished' || state.phase === 'waiting') {
    return state;
  }
  return {
    ...state,
    phase: 'finished',
    winner: getOpponent(disconnectedRole),
    winReason: 'disconnect_timeout',
    phaseStartedAt: now,
  };
}

export function applyRematchVote(
  currentVotes: RematchVotesState,
  actor: PlayerRole,
  vote: Exclude<RematchVote, 'pending'>,
): {
  readonly votes: RematchVotesState;
  readonly shouldRestart: boolean;
  readonly hasExited: boolean;
} {
  const votes: RematchVotesState = {
    ...currentVotes,
    [actor]: vote,
  };
  return {
    votes,
    shouldRestart: votes.host === 'rematch' && votes.guest === 'rematch',
    hasExited: votes.host === 'exit' || votes.guest === 'exit',
  };
}

export function createRematchGameState(
  previousState: GameState,
  preset: BoardPreset,
  now: number = Date.now(),
): GameState {
  const nextStarter = getOpponent(previousState.startingPlayer);
  return createInitialGameState(preset, nextStarter, now, true);
}
