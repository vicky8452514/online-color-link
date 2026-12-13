import type {BotDifficulty} from './ai/ai.interface';

export type PlayerRole = 'host' | 'guest';

export type GamePhase = 'waiting' | 'placement' | 'proof' | 'finished';

export type WinReason =
  | 'proof_success'
  | 'proof_failed'
  | 'proof_timeout'
  | 'turn_timeout'
  | 'disconnect_timeout'
  | 'concede';

export type RematchVote = 'pending' | 'rematch' | 'exit';

export interface Coord {
  readonly row: number;
  readonly col: number;
}

export interface BoardPiece {
  readonly colorId: string;
  readonly coord: Coord;
  readonly isFixed: boolean;
  readonly placedBy: PlayerRole | null;
}

export interface PiecePlacement {
  readonly colorId: string;
  readonly coord: Coord;
}

export interface ColorPair {
  readonly colorId: string;
  readonly a: Coord;
  readonly b: Coord;
  readonly isFixed: boolean;
}

export interface ProofTarget {
  readonly colorId: string;
  readonly endpoints: readonly Coord[];
  readonly isFixed: boolean;
  readonly isCompletePair: boolean;
}

export type ProofPaths = Record<string, Coord[]>;

export type CellContent =
  | {readonly kind: 'empty'}
  | {readonly kind: 'wall'}
  | {readonly kind: 'endpoint'; readonly colorId: string; readonly isFixed: boolean};

export interface PlayerSlotState {
  readonly id: string;
  readonly role: PlayerRole;
  readonly name: string;
  readonly connected: boolean;
  readonly lastSeenAt: number;
  readonly disconnectedAt: number | null;
  readonly left?: boolean;
}

export interface GameState {
  readonly boardId: string;
  readonly gridSize: number;
  readonly walls: readonly Coord[];
  readonly pieces: readonly BoardPiece[];
  readonly phase: GamePhase;
  readonly startingPlayer: PlayerRole;
  readonly currentTurn: PlayerRole;
  readonly lastPlacer: PlayerRole | null;
  readonly challenger: PlayerRole | null;
  readonly defender: PlayerRole | null;
  readonly proofPaths: ProofPaths;
  readonly phaseStartedAt: number;
  readonly phaseDurationSeconds: number;
  readonly winner: PlayerRole | null;
  readonly winReason: WinReason | null;
  readonly turnCount: number;
}

export interface RoomPlayersState {
  readonly host: PlayerSlotState | null;
  readonly guest: PlayerSlotState | null;
}

export interface RematchVotesState {
  readonly host: RematchVote;
  readonly guest: RematchVote;
}

/** The seat the computer plays in a single-player room, and how strongly it plays. */
export interface BotSeat {
  readonly role: PlayerRole;
  readonly difficulty: BotDifficulty;
}

export interface RoomState {
  readonly roomCode: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly boardSelection: string;
  readonly players: RoomPlayersState;
  readonly game: GameState;
  readonly rematchVotes: RematchVotesState;
  /** Present only in single-player rooms, which live on this device and never go online. */
  readonly bot?: BotSeat;
  /** Opened by random matchmaking: no code to share, shown as a search while waiting. */
  readonly matchmaking?: boolean;
}

export type ProofIssueCode =
  | 'missing_path'
  | 'disconnected'
  | 'too_short'
  | 'diagonal_step'
  | 'out_of_bounds'
  | 'wall_collision'
  | 'cell_overlap'
  | 'foreign_endpoint';

export interface ProofValidationIssue {
  readonly code: ProofIssueCode;
  readonly colorId: string;
  readonly coord?: Coord;
  readonly length?: number;
}

export interface ProofValidationResult {
  readonly valid: boolean;
  readonly validColorIds: readonly string[];
  readonly issues: readonly ProofValidationIssue[];
}
