import {afterEach, describe, expect, it, vi} from 'vitest';
import {AI_CONFIG, type DifficultyConfig} from '../../src/config/ai.config';
import {getBoardPresetById} from '../../src/config/boards.config';
import type {
  BotAction,
  BotRequestEnvelope,
  BotResponseEnvelope,
} from '../../src/core/ai/ai.interface';
import {decideBotAction, handleBotRequest, timeoutReply} from '../../src/core/ai/bot';
import {solveProof} from '../../src/core/ai/solver';
import {validateProofSolution} from '../../src/core/proof';
import {
  callImpossible,
  createInitialGameState,
  forfeitProof,
  placeTurnPieces,
  submitProof,
} from '../../src/core/rules';
import type {GameState, ProofPaths} from '../../src/core/types';
import {type BotWorkerLike, WorkerBotEngine} from '../../src/network/bot.transport';

type Piece = readonly [string, number, number];

function withPieces(base: GameState, pieces: readonly Piece[]): GameState {
  return {
    ...base,
    pieces: [
      ...base.pieces,
      ...pieces.map(([colorId, row, col]) => ({
        colorId,
        coord: {row, col},
        isFixed: false,
        placedBy: null,
      })),
    ],
  };
}

const twinAnchors = createInitialGameState(getBoardPresetById('twin-anchors-xy')!, 'host', 0, true);
const easyBoard = withPieces(twinAnchors, [['c1', 4, 4], ['c1', 4, 6]]);
/** A position the solver cannot settle quickly (found by simulated play). */
const slowBoard = withPieces(twinAnchors, [
  ['c10', 0, 9],
  ['c10', 8, 5],
  ['c5', 3, 1],
  ['c5', 9, 8],
  ['c4', 4, 2],
  ['c4', 8, 4],
  ['c13', 7, 2],
]);

/** In-memory stand-in for a Worker; `respond` decides whether and how it answers. */
class FakeWorker implements BotWorkerLike {
  public onmessage: ((event: {readonly data: BotResponseEnvelope}) => void) | null = null;
  public onerror: ((event: unknown) => void) | null = null;
  public terminated = false;
  public readonly received: BotRequestEnvelope[] = [];

  constructor(private readonly respond: 'answer' | 'hang' | 'fail-to-load') {}

  public postMessage(message: BotRequestEnvelope): void {
    this.received.push(message);
    if (this.respond === 'answer') {
      setTimeout(() => {
        this.onmessage?.({data: {id: message.id, reply: handleBotRequest(message.request)}});
      }, 0);
    } else if (this.respond === 'fail-to-load') {
      setTimeout(() => this.onerror?.(new Error('script failed to load')), 0);
    }
  }

  public terminate(): void {
    this.terminated = true;
  }
}

function solveReply(request: Parameters<typeof handleBotRequest>[0], clock?: () => number) {
  const reply = handleBotRequest(request, clock);
  if (reply.kind !== 'solve') throw new Error('expected a solve reply');
  return reply.result;
}

describe('Bot request handler', () => {
  it('solves within the time limit and returns a valid witness', () => {
    const result = solveReply({kind: 'solve', board: easyBoard, timeLimitMs: 2_000});
    expect(result.status).toBe('solvable');
    if (result.status === 'solvable') {
      expect(validateProofSolution(easyBoard, result.paths).valid).toBe(true);
    }
  });

  it('stops at the deadline and claims nothing', () => {
    let calls = 0;
    // The first reading sets the deadline; every later reading is far past it.
    const clock = () => (calls++ === 0 ? 0 : 1_000_000);
    expect(solveReply({kind: 'solve', board: slowBoard, timeLimitMs: 50}, clock).status).toBe(
      'unknown',
    );
  });
});

/** Same position, with the turn handed to `role` after the opponent's placement. */
function turnOf(state: GameState, role: 'host' | 'guest'): GameState {
  return {...state, currentTurn: role, lastPlacer: role === 'host' ? 'guest' : 'host', turnCount: 3};
}

const fastSettings: DifficultyConfig = {
  ...AI_CONFIG.difficulty.hard,
  thinkTimeMs: 1_500,
  callCheckMs: 300,
  candidateCount: 16,
  candidateCheckMs: 30,
  constructiveCandidates: 20,
  lookaheadCandidates: 10,
  killCheckCandidates: 3,
  killCheckReplies: 6,
  killCheckMs: 20,
};

function decide(
  state: GameState,
  role: 'host' | 'guest',
  settings: DifficultyConfig = fastSettings,
  witness: ProofPaths | null = null,
  seed = 7,
): BotAction {
  return decideBotAction(
    {kind: 'decide', timeLimitMs: settings.thinkTimeMs, state, role, difficulty: 'hard', witness, seed},
    () => Date.now(),
    settings,
  );
}

describe('Bot decisions', () => {
  const standard = createInitialGameState(getBoardPresetById('standard')!, 'host', 0, true);

  it('calls impossible on a board it has proven unsolvable', () => {
    const boxedIn = turnOf(withPieces(standard, [['c1', 0, 0], ['c2', 0, 1], ['c2', 1, 0]]), 'guest');
    expect(decide(boxedIn, 'guest').type).toBe('callImpossible');
    // An easy bot that always overlooks it keeps placing instead.
    const careless = {...AI_CONFIG.difficulty.easy, missImpossibleChance: 1, blunderChance: 0};
    expect(decide(boxedIn, 'guest', careless).type).toBe('place');
  });

  it('places a safe move and keeps a witness for the new board', () => {
    const midGame = turnOf(
      withPieces(standard, [['c1', 2, 2], ['c1', 7, 7], ['c2', 2, 7], ['c3', 5, 5]]),
      'guest',
    );
    const action = decide(midGame, 'guest');
    expect(action.type).toBe('place');
    if (action.type !== 'place') return;
    const next = placeTurnPieces(midGame, 'guest', action.placements, 0);
    expect(next.ok).toBe(true);
    if (!next.ok) return;
    expect(action.witness).not.toBeNull();
    expect(validateProofSolution(next.state, action.witness!).valid).toBe(true);
  });

  it('defends with the kept witness, and concedes when the board cannot be proven', () => {
    const board = turnOf(withPieces(standard, [['c1', 2, 2], ['c1', 7, 7]]), 'host');
    const solved = solveReply({kind: 'solve', board, timeLimitMs: 2_000});
    if (solved.status !== 'solvable') throw new Error('setup board must be solvable');
    const called = callImpossible(board, 'host', 0);
    if (!called.ok) throw new Error('call must be legal');
    expect(decide(called.state, 'guest', fastSettings, solved.paths)).toEqual({
      type: 'submitProof',
      paths: solved.paths,
    });

    const boxedIn = turnOf(withPieces(standard, [['c1', 0, 0], ['c2', 0, 1], ['c2', 1, 0]]), 'host');
    const calledOnDead = callImpossible(boxedIn, 'host', 0);
    if (!calledOnDead.ok) throw new Error('call must be legal');
    expect(decide(calledOnDead.state, 'guest').type).toBe('forfeitProof');
    expect(decide(calledOnDead.state, 'host').type).toBe('wait');
  });

  it('falls back to checked, legal answers when the worker times out', () => {
    const board = turnOf(withPieces(standard, [['c1', 2, 2], ['c1', 7, 7]]), 'guest');
    const placement = timeoutReply({
      kind: 'decide',
      timeLimitMs: 10,
      state: board,
      role: 'guest',
      difficulty: 'normal',
      seed: 3,
    });
    if (placement.kind !== 'decide' || placement.action.type !== 'place') {
      throw new Error('expected a placement');
    }
    expect(placeTurnPieces(board, 'guest', placement.action.placements, 0).ok).toBe(true);
  });
});

/** Plays a whole bot-vs-bot game through the real rules engine and checks every action. */
function selfPlay(
  presetId: string,
  settings: Record<'host' | 'guest', DifficultyConfig>,
  seed: number,
): {readonly state: GameState; readonly wrongCalls: number} {
  let state = createInitialGameState(getBoardPresetById(presetId)!, 'host', 0, true);
  const witness: Record<'host' | 'guest', ProofPaths | null> = {host: null, guest: null};
  let wrongCalls = 0;
  for (let step = 0; step < 120 && state.phase !== 'finished'; step += 1) {
    const role = state.phase === 'proof' ? state.defender! : state.currentTurn;
    const action = decide(state, role, settings[role], witness[role], seed * 1_000 + step);
    if (action.type === 'place') {
      const next = placeTurnPieces(state, role, action.placements, 0);
      expect(next.ok, `step ${step}`).toBe(true);
      if (!next.ok) break;
      if (action.witness) {
        expect(validateProofSolution(next.state, action.witness).valid, `step ${step}`).toBe(true);
      }
      witness[role] = action.witness;
      state = next.state;
    } else if (action.type === 'callImpossible') {
      if (solveProof(state, {nodeBudget: 3_000_000}).status === 'solvable') wrongCalls += 1;
      const next = callImpossible(state, role, 0);
      expect(next.ok, `step ${step}`).toBe(true);
      if (!next.ok) break;
      state = next.state;
    } else if (action.type === 'submitProof') {
      const next = submitProof(state, role, action.paths, 0);
      expect(next.ok, `step ${step}`).toBe(true);
      if (!next.ok) break;
      state = next.state;
    } else if (action.type === 'forfeitProof') {
      const next = forfeitProof(state, role, 0);
      expect(next.ok).toBe(true);
      if (!next.ok) break;
      state = next.state;
    } else {
      throw new Error(`bot waited on its own turn at step ${step}`);
    }
  }
  return {state, wrongCalls};
}

describe('Bot self-play', () => {
  it('plays complete legal games on every board type and only wins proofs it can show', () => {
    const easy = {...AI_CONFIG.difficulty.easy, thinkTimeMs: 600, callCheckMs: 100};
    const games: [string, Record<'host' | 'guest', DifficultyConfig>][] = [
      ['standard', {host: fastSettings, guest: fastSettings}],
      ['citadel-walls', {host: easy, guest: fastSettings}],
      ['twin-anchors-xy', {host: fastSettings, guest: easy}],
      ['fortress-xy', {host: easy, guest: easy}],
    ];
    games.forEach(([presetId, settings], index) => {
      const {state} = selfPlay(presetId, settings, index + 1);
      expect(state.phase, presetId).toBe('finished');
      expect(state.winner, presetId).not.toBeNull();
      if (state.winReason === 'proof_success') {
        expect(validateProofSolution(state, state.proofPaths).valid).toBe(true);
      }
    });
  }, 120_000);
});

describe('Worker bot engine', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs requests through the worker', async () => {
    const worker = new FakeWorker('answer');
    const engine = new WorkerBotEngine(() => worker);
    const result = await engine.solve(easyBoard, 2_000);
    expect(result.status).toBe('solvable');
    expect(worker.received).toHaveLength(1);
    engine.dispose();
    expect(worker.terminated).toBe(true);
  });

  it('replaces a worker that misses its time limit and answers unknown', async () => {
    vi.useFakeTimers();
    const workers: FakeWorker[] = [];
    const engine = new WorkerBotEngine(() => {
      const worker = new FakeWorker(workers.length === 0 ? 'hang' : 'answer');
      workers.push(worker);
      return worker;
    }, 500);

    const stuck = engine.solve(easyBoard, 1_000);
    await vi.advanceTimersByTimeAsync(1_499);
    expect(workers[0].terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await stuck).status).toBe('unknown');
    expect(workers[0].terminated).toBe(true);

    const next = engine.solve(easyBoard, 1_000);
    await vi.advanceTimersByTimeAsync(1);
    expect((await next).status).toBe('solvable');
    expect(workers).toHaveLength(2);
  });

  it('runs on the main thread when workers are unavailable or fail to load', async () => {
    const noWorker = new WorkerBotEngine(() => null);
    expect((await noWorker.solve(easyBoard, 2_000)).status).toBe('solvable');

    let created = 0;
    const broken = new WorkerBotEngine(() => {
      created += 1;
      return new FakeWorker('fail-to-load');
    });
    expect((await broken.solve(easyBoard, 2_000)).status).toBe('solvable');
    expect((await broken.solve(easyBoard, 2_000)).status).toBe('solvable');
    expect(created).toBe(1);
  });
});
