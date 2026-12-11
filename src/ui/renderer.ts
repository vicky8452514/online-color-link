import {getColorSlotConfig} from '../config/game.config';
import {buildGrid, coordKey, coordsEqual, getProofTargets} from '../core/board';
import {evaluateSinglePath, stepProofPath} from '../core/proof';
import type {Coord, GameState, PiecePlacement, ProofPaths} from '../core/types';

export interface BoardRendererCallbacks {
  readonly onStagedPlacementsChange: (staged: readonly PiecePlacement[]) => void;
  readonly onCommitPlacements: (placements: readonly PiecePlacement[]) => void;
  readonly onProofPathsChange: (paths: ProofPaths, activeColorId: string | null) => void;
  readonly onStepFeedback: (kind: 'place' | 'step' | 'reject') => void;
}

export interface BoardRenderViewState {
  readonly game: GameState;
  readonly canInteractPlacement: boolean;
  readonly canInteractProof: boolean;
  readonly requiredPlacements: number;
  readonly selectedPlacementColor: string | null;
  readonly stagedPlacements: readonly PiecePlacement[];
  readonly activeProofColor: string | null;
  readonly draftProofPaths: ProofPaths;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

export class BoardRenderer {
  private readonly frameEl: HTMLDivElement;
  private readonly stageEl: HTMLDivElement;
  private readonly gridEl: HTMLDivElement;
  private readonly svgEl: SVGSVGElement;
  private cellElements: HTMLButtonElement[][] = [];
  private isDraggingProof = false;
  private lastView: BoardRenderViewState | null = null;
  private activeProofColor: string | null = null;
  private draftPaths: ProofPaths = {};

  constructor(
    container: HTMLElement,
    private readonly callbacks: BoardRendererCallbacks,
  ) {
    this.frameEl = document.createElement('div');
    this.frameEl.className = 'board-frame';

    this.stageEl = document.createElement('div');
    this.stageEl.className = 'board-stage';

    this.gridEl = document.createElement('div');
    this.gridEl.className = 'board-grid';
    this.gridEl.setAttribute('role', 'grid');

    this.svgEl = document.createElementNS(SVG_NS, 'svg');
    this.svgEl.setAttribute('class', 'board-paths-svg');
    this.svgEl.setAttribute('viewBox', '0 0 1000 1000');
    this.svgEl.setAttribute('preserveAspectRatio', 'none');

    this.stageEl.appendChild(this.gridEl);
    this.stageEl.appendChild(this.svgEl);
    this.frameEl.appendChild(this.stageEl);
    container.appendChild(this.frameEl);

    this.bindPointerEvents();
  }

  private ensureGridCells(gridSize: number): void {
    if (this.cellElements.length === gridSize) {
      return;
    }
    this.gridEl.innerHTML = '';
    this.gridEl.style.gridTemplateColumns = `repeat(${gridSize}, 1fr)`;
    this.gridEl.style.gridTemplateRows = `repeat(${gridSize}, 1fr)`;
    this.cellElements = [];

    for (let row = 0; row < gridSize; row += 1) {
      const rowButtons: HTMLButtonElement[] = [];
      for (let col = 0; col < gridSize; col += 1) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'board-cell';
        btn.dataset.row = String(row);
        btn.dataset.col = String(col);
        btn.setAttribute('aria-label', `R${row + 1} C${col + 1}`);
        this.gridEl.appendChild(btn);
        rowButtons.push(btn);
      }
      this.cellElements.push(rowButtons);
    }
  }

  private bindPointerEvents(): void {
    this.gridEl.addEventListener('pointerdown', (event: PointerEvent) => {
      const coord = this.resolveCoordFromTarget(event.target);
      if (!coord || !this.lastView) {
        return;
      }

      if (this.lastView.canInteractPlacement) {
        this.handlePlacementTap(coord);
        return;
      }

      if (this.lastView.canInteractProof) {
        event.preventDefault();
        this.isDraggingProof = true;
        this.handleProofPointerDown(coord);
      }
    });

    this.gridEl.addEventListener('pointermove', (event: PointerEvent) => {
      if (!this.isDraggingProof || !this.lastView?.canInteractProof) {
        return;
      }
      const element = document.elementFromPoint(event.clientX, event.clientY);
      const coord = this.resolveCoordFromTarget(element);
      if (coord) {
        this.handleProofStep(coord);
      }
    });

    const endDrag = (): void => {
      this.isDraggingProof = false;
    };
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);
  }

  private resolveCoordFromTarget(target: EventTarget | null): Coord | null {
    if (!(target instanceof Element)) {
      return null;
    }
    const cell = target.closest<HTMLButtonElement>('.board-cell');
    if (!cell || cell.dataset.row === undefined || cell.dataset.col === undefined) {
      return null;
    }
    return {
      row: Number(cell.dataset.row),
      col: Number(cell.dataset.col),
    };
  }

  private flashReject(coord: Coord): void {
    const btn = this.cellElements[coord.row]?.[coord.col];
    if (!btn) {
      return;
    }
    btn.classList.remove('is-rejected');
    void btn.offsetWidth;
    btn.classList.add('is-rejected');
    this.callbacks.onStepFeedback('reject');
  }

  private handlePlacementTap(coord: Coord): void {
    if (!this.lastView) {
      return;
    }
    const {game, selectedPlacementColor, stagedPlacements, requiredPlacements} = this.lastView;
    const grid = buildGrid(game.gridSize, game.walls, game.pieces);
    const cell = grid[coord.row]?.[coord.col];
    if (!cell || cell.kind !== 'empty') {
      this.flashReject(coord);
      return;
    }

    // Clicking an already staged cell unstages it cleanly.
    const existingIndex = stagedPlacements.findIndex((item) => coordsEqual(item.coord, coord));
    if (existingIndex >= 0) {
      const nextStaged = stagedPlacements.filter((_, idx) => idx !== existingIndex);
      this.callbacks.onStagedPlacementsChange(nextStaged);
      return;
    }

    if (!selectedPlacementColor) {
      this.flashReject(coord);
      return;
    }

    const nextStaged: PiecePlacement[] = [
      ...stagedPlacements,
      {colorId: selectedPlacementColor, coord},
    ];
    this.callbacks.onStepFeedback('place');

    if (nextStaged.length >= requiredPlacements) {
      this.callbacks.onCommitPlacements(nextStaged);
      return;
    }

    this.callbacks.onStagedPlacementsChange(nextStaged);
  }

  private handleProofPointerDown(coord: Coord): void {
    if (!this.lastView) {
      return;
    }
    const {game} = this.lastView;
    const targets = getProofTargets(game);

    const tappedTarget = targets.find((target) =>
      target.endpoints.some((ep) => coordsEqual(ep, coord)),
    );

    if (tappedTarget) {
      if (this.activeProofColor === tappedTarget.colorId) {
        const current = this.draftPaths[tappedTarget.colorId] ?? [];
        if (current.length > 0) {
          const step = stepProofPath(game, tappedTarget.colorId, current, coord, this.draftPaths);
          if (step.allowed) {
            this.draftPaths = {...this.draftPaths, [tappedTarget.colorId]: step.nextPath};
            this.callbacks.onStepFeedback('step');
            this.callbacks.onProofPathsChange(this.draftPaths, this.activeProofColor);
            return;
          }
        }
      }

      this.activeProofColor = tappedTarget.colorId;
      this.draftPaths = {
        ...this.draftPaths,
        [tappedTarget.colorId]: [coord],
      };
      this.callbacks.onStepFeedback('step');
      this.callbacks.onProofPathsChange(this.draftPaths, this.activeProofColor);
      return;
    }

    if (this.activeProofColor) {
      this.handleProofStep(coord);
    }
  }

  private handleProofStep(coord: Coord): void {
    if (!this.lastView || !this.activeProofColor) {
      return;
    }
    const {game} = this.lastView;
    const current = this.draftPaths[this.activeProofColor] ?? [];
    if (current.length > 0 && coordsEqual(current[current.length - 1], coord)) {
      return;
    }

    const step = stepProofPath(game, this.activeProofColor, current, coord, this.draftPaths);
    if (!step.allowed) {
      return;
    }
    this.draftPaths = {
      ...this.draftPaths,
      [this.activeProofColor]: step.nextPath,
    };
    this.callbacks.onStepFeedback('step');
    this.callbacks.onProofPathsChange(this.draftPaths, this.activeProofColor);
  }

  public render(view: BoardRenderViewState): void {
    this.lastView = view;
    this.activeProofColor = view.activeProofColor;
    this.draftPaths = view.draftProofPaths;

    const {game, stagedPlacements} = view;
    this.ensureGridCells(game.gridSize);

    const grid = buildGrid(game.gridSize, game.walls, game.pieces);
    const stagedMap = new Map<string, PiecePlacement>();
    for (const item of stagedPlacements) {
      stagedMap.set(coordKey(item.coord), item);
    }

    const activeHeadKey =
      view.canInteractProof && view.activeProofColor
        ? (() => {
            const p = view.draftProofPaths[view.activeProofColor];
            return p && p.length > 0 ? coordKey(p[p.length - 1]) : null;
          })()
        : null;

    for (let row = 0; row < game.gridSize; row += 1) {
      for (let col = 0; col < game.gridSize; col += 1) {
        const btn = this.cellElements[row][col];
        const cell = grid[row][col];
        const key = `${row},${col}`;
        const staged = view.canInteractPlacement ? stagedMap.get(key) : undefined;

        btn.className = 'board-cell';
        btn.innerHTML = '';
        btn.dataset.cellKind = cell.kind;
        delete btn.dataset.colorId;

        if (!view.canInteractPlacement && !view.canInteractProof) {
          btn.classList.add('is-disabled');
        }

        if (cell.kind === 'wall') {
          btn.classList.add('is-wall');
        } else if (cell.kind === 'endpoint') {
          btn.dataset.colorId = cell.colorId;
          const slot = getColorSlotConfig(cell.colorId);
          const token = document.createElement('span');
          token.className = `endpoint-token${cell.isFixed ? ' is-fixed' : ''}`;
          if (slot) {
            token.style.backgroundColor = `var(${slot.cssVar})`;
            token.style.color = `var(${slot.inkCssVar})`;
            token.textContent = slot.label;
          }
          btn.appendChild(token);
        } else if (staged) {
          btn.classList.add('is-pending-first');
          btn.dataset.stagedColorId = staged.colorId;
          const slot = getColorSlotConfig(staged.colorId);
          const token = document.createElement('span');
          token.className = 'endpoint-token is-pending';
          if (slot) {
            token.style.backgroundColor = `var(${slot.cssVar})`;
            token.style.color = `var(${slot.inkCssVar})`;
            token.textContent = slot.label;
          }
          btn.appendChild(token);
        }

        if (activeHeadKey === key) {
          btn.classList.add('is-path-head');
        }
      }
    }

    this.renderSvgPaths(game, view.draftProofPaths, view.activeProofColor);
  }

  private renderSvgPaths(
    game: GameState,
    paths: ProofPaths,
    activeColorId: string | null,
  ): void {
    this.svgEl.innerHTML = '';
    const cellSize = 1000 / game.gridSize;
    const targetMap = new Map(getProofTargets(game).map((item) => [item.colorId, item]));

    for (const [colorId, coords] of Object.entries(paths)) {
      if (!coords || coords.length < 2) {
        continue;
      }
      const slot = getColorSlotConfig(colorId);
      if (!slot) {
        continue;
      }
      const points = coords
        .map((c) => `${(c.col + 0.5) * cellSize},${(c.row + 0.5) * cellSize}`)
        .join(' ');

      const evaluation = evaluateSinglePath(game, colorId, coords);
      const polyline = document.createElementNS(SVG_NS, 'polyline');
      polyline.setAttribute('points', points);
      polyline.setAttribute(
        'class',
        `proof-polyline${evaluation.valid ? ' is-valid' : ''}${
          activeColorId === colorId ? ' is-active' : ''
        }`,
      );
      polyline.style.stroke = `var(${slot.cssVar})`;
      this.svgEl.appendChild(polyline);

      // Show a crisp open ring at the virtual tail of an unpaired single-piece proof path.
      const target = targetMap.get(colorId);
      if (target && !target.isCompletePair) {
        const tail = coords[coords.length - 1];
        const ring = document.createElementNS(SVG_NS, 'circle');
        ring.setAttribute('cx', String((tail.col + 0.5) * cellSize));
        ring.setAttribute('cy', String((tail.row + 0.5) * cellSize));
        ring.setAttribute('r', String(cellSize * 0.28));
        ring.setAttribute('fill', 'var(--bg-board)');
        ring.setAttribute('stroke-width', '10');
        ring.style.stroke = `var(${slot.cssVar})`;
        this.svgEl.appendChild(ring);
      }
    }
  }
}
