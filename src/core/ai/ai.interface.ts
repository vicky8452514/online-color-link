import type {GameState, PiecePlacement, PlayerRole, ProofPaths} from '../types';
import type {SolveResult, SolverBoard} from './solver';

export type BotDifficulty = 'easy' | 'normal' | 'hard';

export const BOT_DIFFICULTIES: readonly BotDifficulty[] = ['easy', 'normal', 'hard'];

/** What the computer does next. `witness` proves the board after its own placement. */
export type BotAction =
  | {
      readonly type: 'place';
      readonly placements: readonly PiecePlacement[];
      readonly witness: ProofPaths | null;
    }
  | {readonly type: 'callImpossible'}
  | {readonly type: 'submitProof'; readonly paths: ProofPaths}
  | {readonly type: 'forfeitProof'}
  | {readonly type: 'wait'};

/** Work the computer opponent can run. Every request carries its own time limit. */
export interface SolveRequest {
  readonly kind: 'solve';
  readonly timeLimitMs: number;
  readonly board: SolverBoard;
  readonly hint?: ProofPaths;
}

export interface DecideRequest {
  readonly kind: 'decide';
  readonly timeLimitMs: number;
  readonly state: GameState;
  readonly role: PlayerRole;
  readonly difficulty: BotDifficulty;
  /** The witness the computer kept for its last placement, if any. */
  readonly witness?: ProofPaths | null;
  readonly seed: number;
}

export type BotRequest = SolveRequest | DecideRequest;

export interface SolveReply {
  readonly kind: 'solve';
  readonly result: SolveResult;
}

export interface DecideReply {
  readonly kind: 'decide';
  readonly action: BotAction;
}

export type BotReply = SolveReply | DecideReply;

/** Messages between the page and the bot worker. */
export interface BotRequestEnvelope {
  readonly id: number;
  readonly request: BotRequest;
}

export type BotResponseEnvelope =
  | {readonly id: number; readonly reply: BotReply}
  | {readonly id: number; readonly error: string};

/** Runs computer-opponent work, off the main thread when the browser allows it. */
export interface BotEngine {
  run(request: BotRequest): Promise<BotReply>;
  solve(board: SolverBoard, timeLimitMs: number, hint?: ProofPaths): Promise<SolveResult>;
  decide(request: Omit<DecideRequest, 'kind' | 'timeLimitMs'>): Promise<BotAction>;
  dispose(): void;
}
