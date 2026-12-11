export interface ColorSlotConfig {
  readonly id: string;
  readonly label: string;
  readonly cssVar: string;
  readonly inkCssVar: string;
  readonly isFixed?: boolean;
}

export interface GameConfig {
  readonly gridSize: number;
  readonly turnDurationSeconds: number;
  readonly proofDurationSeconds: number;
  readonly warningThresholdSeconds: number;
  readonly minProofPathLength: number;
  readonly playerColorCount: number;
  readonly piecesPerColor: number;
  readonly firstTurnPlacements: number;
  readonly standardTurnPlacements: number;
  readonly roomCodeLength: number;
  readonly roomCodeAlphabet: string;
  readonly colorSlots: readonly ColorSlotConfig[];
  readonly fixedPairSlots: Readonly<Record<'X' | 'Y', ColorSlotConfig>>;
}

const PLAYER_COLOR_COUNT = 14;

const colorSlots: readonly ColorSlotConfig[] = Array.from(
  {length: PLAYER_COLOR_COUNT},
  (_, index) => {
    const number = index + 1;
    return {
      id: `c${number}`,
      label: String(number),
      cssVar: `--color-pair-${number}`,
      inkCssVar: `--color-pair-${number}-ink`,
    };
  },
);

const fixedPairSlots: Readonly<Record<'X' | 'Y', ColorSlotConfig>> = {
  X: {
    id: 'X',
    label: 'X',
    cssVar: '--color-fixed-x',
    inkCssVar: '--color-fixed-x-ink',
    isFixed: true,
  },
  Y: {
    id: 'Y',
    label: 'Y',
    cssVar: '--color-fixed-y',
    inkCssVar: '--color-fixed-y-ink',
    isFixed: true,
  },
};

export const GAME_CONFIG: GameConfig = {
  gridSize: 10,
  turnDurationSeconds: 80,
  proofDurationSeconds: 120,
  warningThresholdSeconds: 15,
  minProofPathLength: 6,
  playerColorCount: PLAYER_COLOR_COUNT,
  piecesPerColor: 2,
  firstTurnPlacements: 1,
  standardTurnPlacements: 2,
  roomCodeLength: 6,
  roomCodeAlphabet: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789',
  colorSlots,
  fixedPairSlots,
};

export function getColorSlotConfig(colorId: string): ColorSlotConfig | undefined {
  if (colorId === 'X' || colorId === 'Y') {
    return GAME_CONFIG.fixedPairSlots[colorId];
  }
  return GAME_CONFIG.colorSlots.find((slot) => slot.id === colorId);
}
