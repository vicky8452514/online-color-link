import {GAME_CONFIG} from '../config/game.config';
import type {
  BoardPiece,
  CellContent,
  ColorPair,
  Coord,
  GameState,
  PiecePlacement,
  ProofTarget,
} from './types';

export function coordKey(coord: Coord): string {
  return `${coord.row},${coord.col}`;
}

export function coordsEqual(a: Coord, b: Coord): boolean {
  return a.row === b.row && a.col === b.col;
}

export function isOrthogonallyAdjacent(a: Coord, b: Coord): boolean {
  const dr = Math.abs(a.row - b.row);
  const dc = Math.abs(a.col - b.col);
  return dr + dc === 1;
}

export function isWithinBounds(coord: Coord, gridSize: number): boolean {
  return (
    Number.isInteger(coord.row) &&
    Number.isInteger(coord.col) &&
    coord.row >= 0 &&
    coord.row < gridSize &&
    coord.col >= 0 &&
    coord.col < gridSize
  );
}

export function buildGrid(
  gridSize: number,
  walls: readonly Coord[],
  pieces: readonly BoardPiece[],
): CellContent[][] {
  const grid: CellContent[][] = Array.from({length: gridSize}, () =>
    Array.from({length: gridSize}, (): CellContent => ({kind: 'empty'})),
  );

  for (const wall of walls) {
    if (isWithinBounds(wall, gridSize)) {
      grid[wall.row][wall.col] = {kind: 'wall'};
    }
  }

  for (const piece of pieces) {
    if (isWithinBounds(piece.coord, gridSize)) {
      grid[piece.coord.row][piece.coord.col] = {
        kind: 'endpoint',
        colorId: piece.colorId,
        isFixed: piece.isFixed,
      };
    }
  }

  return grid;
}

export function getCellContent(state: GameState, coord: Coord): CellContent | null {
  if (!isWithinBounds(coord, state.gridSize)) {
    return null;
  }
  for (const wall of state.walls) {
    if (coordsEqual(wall, coord)) {
      return {kind: 'wall'};
    }
  }
  for (const piece of state.pieces) {
    if (coordsEqual(piece.coord, coord)) {
      return {kind: 'endpoint', colorId: piece.colorId, isFixed: piece.isFixed};
    }
  }
  return {kind: 'empty'};
}

export function canPlaceEndpoint(state: GameState, coord: Coord): boolean {
  const cell = getCellContent(state, coord);
  return cell !== null && cell.kind === 'empty';
}

export function getProofTargets(state: Pick<GameState, 'pieces'>): ProofTarget[] {
  const grouped = new Map<string, BoardPiece[]>();
  for (const piece of state.pieces) {
    const list = grouped.get(piece.colorId) ?? [];
    list.push(piece);
    grouped.set(piece.colorId, list);
  }

  const targets: ProofTarget[] = [];
  for (const [colorId, list] of grouped.entries()) {
    targets.push({
      colorId,
      endpoints: list.map((item) => item.coord),
      isFixed: list[0].isFixed,
      isCompletePair: list.length === GAME_CONFIG.piecesPerColor,
    });
  }
  return targets;
}

export function getCompletePairs(state: GameState): ColorPair[] {
  return getProofTargets(state)
    .filter((target) => target.isCompletePair && target.endpoints.length >= 2)
    .map((target) => ({
      colorId: target.colorId,
      a: target.endpoints[0],
      b: target.endpoints[1],
      isFixed: target.isFixed,
    }));
}

export function getColorRemainingCount(
  state: GameState,
  colorId: string,
  stagedPlacements: readonly PiecePlacement[] = [],
): number {
  const isPlayerColor = GAME_CONFIG.colorSlots.some((slot) => slot.id === colorId);
  if (!isPlayerColor) {
    return 0;
  }
  const onBoard = state.pieces.filter((piece) => piece.colorId === colorId).length;
  const staged = stagedPlacements.filter((item) => item.colorId === colorId).length;
  return Math.max(0, GAME_CONFIG.piecesPerColor - onBoard - staged);
}

export function getAvailablePlayerColors(
  state: GameState,
  stagedPlacements: readonly PiecePlacement[] = [],
): string[] {
  return GAME_CONFIG.colorSlots
    .map((slot) => slot.id)
    .filter((id) => getColorRemainingCount(state, id, stagedPlacements) > 0);
}

export function getTotalRemainingPlayerPieces(state: GameState): number {
  return GAME_CONFIG.colorSlots.reduce(
    (sum, slot) => sum + getColorRemainingCount(state, slot.id),
    0,
  );
}

export function countEmptyCells(state: GameState): number {
  const occupied = new Set<string>();
  for (const wall of state.walls) {
    occupied.add(coordKey(wall));
  }
  for (const piece of state.pieces) {
    occupied.add(coordKey(piece.coord));
  }
  return state.gridSize * state.gridSize - occupied.size;
}

export function getRequiredPlacementsForTurn(state: GameState): number {
  const baseCount =
    state.turnCount === 0
      ? GAME_CONFIG.firstTurnPlacements
      : GAME_CONFIG.standardTurnPlacements;
  return Math.min(baseCount, getTotalRemainingPlayerPieces(state), countEmptyCells(state));
}

export function hasAnyLegalPlacement(state: GameState): boolean {
  return getRequiredPlacementsForTurn(state) > 0;
}

export function canPlaceTurnPieces(
  state: GameState,
  placements: readonly PiecePlacement[],
): {readonly valid: boolean; readonly reason?: string} {
  const expectedCount = getRequiredPlacementsForTurn(state);
  if (expectedCount === 0 || placements.length !== expectedCount) {
    return {valid: false, reason: 'invalid_placement_count'};
  }

  const usedCells = new Set<string>();
  const colorAdditions = new Map<string, number>();

  for (const item of placements) {
    if (!isWithinBounds(item.coord, state.gridSize)) {
      return {valid: false, reason: 'out_of_bounds'};
    }
    const key = coordKey(item.coord);
    if (usedCells.has(key)) {
      return {valid: false, reason: 'same_cell'};
    }
    usedCells.add(key);

    if (!canPlaceEndpoint(state, item.coord)) {
      return {valid: false, reason: 'cell_occupied'};
    }

    const isAllowedColor = GAME_CONFIG.colorSlots.some((slot) => slot.id === item.colorId);
    if (!isAllowedColor) {
      return {valid: false, reason: 'invalid_color'};
    }

    const nextAddition = (colorAdditions.get(item.colorId) ?? 0) + 1;
    if (nextAddition > getColorRemainingCount(state, item.colorId)) {
      return {valid: false, reason: 'color_limit_exceeded'};
    }
    colorAdditions.set(item.colorId, nextAddition);
  }

  return {valid: true};
}
