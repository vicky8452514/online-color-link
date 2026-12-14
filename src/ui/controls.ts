import {
  BOARD_CATEGORIES,
  BOARD_PRESETS,
  getBoardCategoryForSelection,
  getBoardDisplayName,
  getCategoryOptions,
  getBoardPresetById,
  RANDOM_BOARD_ID,
  type BoardCategory,
  type BoardPreset,
} from '../config/boards.config';
import {GAME_CONFIG, getColorSlotConfig} from '../config/game.config';
import {BOT_DIFFICULTIES, type BotDifficulty} from '../core/ai/ai.interface';
import {AI_CONFIG} from '../config/ai.config';
import {NETWORK_CONFIG} from '../config/network.config';
import {
  getAvailablePlayerColors,
  getColorRemainingCount,
  getProofTargets,
  getRequiredPlacementsForTurn,
  hasAnyLegalPlacement,
} from '../core/board';
import {evaluateSinglePath, validateProofSolution} from '../core/proof';
import {
  canCallImpossible,
  firstProofPaths,
  getOpponent,
  hasProofBy,
} from '../core/rules';
import {
  computeRemainingSeconds,
  DeterministicTimer,
  formatCountdown,
} from '../core/timer';
import type {
  PiecePlacement,
  PlayerSlotState,
  ProofPaths,
  ProofValidationIssue,
  RoomState,
} from '../core/types';
import {onLocaleChange, t, toggleLocale} from '../i18n';
import type {MatchmakingService} from '../network/matchmaking.service';
import type {RoomContext, RoomService} from '../network/room.service';
import type {PresenceCounts} from '../network/transport.interface';
import {BoardRenderer} from './renderer';

class TabletopAudio {
  private ctx: AudioContext | null = null;
  public enabled = true;

  private ensureContext(): AudioContext | null {
    if (!this.enabled || typeof window === 'undefined') {
      return null;
    }
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as {webkitAudioContext?: typeof AudioContext}).webkitAudioContext;
    if (!AudioCtx) {
      return null;
    }
    if (!this.ctx) {
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  public play(kind: 'place' | 'step' | 'reject' | 'challenge' | 'victory'): void {
    const ctx = this.ensureContext();
    if (!ctx) {
      return;
    }
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);

    if (kind === 'place') {
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(520, now);
      osc.frequency.exponentialRampToValueAtTime(340, now + 0.08);
      gain.gain.setValueAtTime(0.08, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.09);
      osc.start(now);
      osc.stop(now + 0.09);
    } else if (kind === 'step') {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(640, now);
      gain.gain.setValueAtTime(0.04, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.05);
      osc.start(now);
      osc.stop(now + 0.05);
    } else if (kind === 'reject') {
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(180, now);
      gain.gain.setValueAtTime(0.05, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.11);
      osc.start(now);
      osc.stop(now + 0.11);
    } else if (kind === 'challenge') {
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(440, now);
      osc.frequency.setValueAtTime(660, now + 0.09);
      gain.gain.setValueAtTime(0.09, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.24);
      osc.start(now);
      osc.stop(now + 0.24);
    } else {
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(523.25, now);
      osc.frequency.setValueAtTime(659.25, now + 0.1);
      osc.frequency.setValueAtTime(783.99, now + 0.2);
      gain.gain.setValueAtTime(0.09, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.36);
      osc.start(now);
      osc.stop(now + 0.36);
    }
  }
}

export class AppController {
  private readonly shellEl: HTMLDivElement;
  private readonly topbarEl: HTMLElement;
  private readonly mainEl: HTMLElement;
  private readonly modalRootEl: HTMLDivElement;
  private readonly audio = new TabletopAudio();
  private readonly phaseTimer = new DeterministicTimer();
  private readonly disconnectTimer = new DeterministicTimer();

  private context: RoomContext | null = null;
  private selectedBoardId: string = BOARD_PRESETS[0].id;
  private selectedDifficulty: BotDifficulty = 'normal';
  private rematchBoardSelection: string = RANDOM_BOARD_ID;
  private playerNameInput = '';
  private joinCodeInput = '';
  private lobbyError = '';
  private matchError = '';
  private copyStatus: '' | 'code' | 'link' = '';
  private rulesModalOpen = false;

  private selectedPlacementColor: string | null = null;
  private stagedPlacements: PiecePlacement[] = [];
  private activeProofColor: string | null = null;
  private draftProofPaths: ProofPaths = {};
  private lastSyncedPhaseKey = '';
  private lastDrawKey = '';
  /** Set while the computer's proof is on show instead of the result dialog. */
  private review: {key: string; shownPaths: number; dialogOpen: boolean} | null = null;
  private reviewTimer: ReturnType<typeof setInterval> | null = null;
  private drawTimer: ReturnType<typeof setTimeout> | null = null;
  private boardRenderer: BoardRenderer | null = null;
  private timerValueEl: HTMLElement | null = null;
  private timerCriticalEl: HTMLElement | null = null;
  private disconnectBannerEl: HTMLElement | null = null;
  private searchStartedAt = 0;
  private searchTicker: ReturnType<typeof setInterval> | null = null;
  private stopCounts: (() => void) | null = null;
  private onlineCounts: PresenceCounts | null = null;
  private searchElapsedEl: HTMLElement | null = null;
  private searchCountsEl: HTMLElement | null = null;
  private categoryPickerShown = false;
  private syncDebounceHandle: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly root: HTMLElement,
    private readonly roomService: RoomService,
    private readonly matchmaking: MatchmakingService,
  ) {
    this.shellEl = document.createElement('div');
    this.shellEl.className = 'app-shell';

    this.topbarEl = document.createElement('header');
    this.topbarEl.className = 'topbar';

    this.mainEl = document.createElement('main');
    this.mainEl.className = 'main-content';

    this.modalRootEl = document.createElement('div');

    this.shellEl.appendChild(this.topbarEl);
    this.shellEl.appendChild(this.mainEl);
    this.shellEl.appendChild(this.modalRootEl);
    this.root.innerHTML = '';
    this.root.appendChild(this.shellEl);

    onLocaleChange(() => {
      this.renderAll();
    });

    this.roomService.subscribe((nextContext) => {
      this.handleRoomUpdate(nextContext);
    });

    this.matchmaking.subscribe((state) => {
      if (state === 'failed') {
        this.lobbyError = t('errors.matchmakingFailed');
      }
      this.renderAll();
    });

    void this.handleInitialUrlOrSession();
  }

  private async handleInitialUrlOrSession(): Promise<void> {
    const params = new URLSearchParams(window.location.search);
    const urlRoomCode = params.get(NETWORK_CONFIG.roomQueryParam)?.trim().toUpperCase() ?? '';
    const saved = this.roomService.getSavedSession();

    if (saved && (!urlRoomCode || saved.roomCode === urlRoomCode)) {
      const resumed = await this.roomService.tryResumeSavedSession();
      if (resumed) {
        return;
      }
    }

    if (urlRoomCode.length === GAME_CONFIG.roomCodeLength) {
      this.joinCodeInput = urlRoomCode;
      this.renderAll();
    }
  }

  private handleRoomUpdate(nextContext: RoomContext | null): void {
    const prevPhase = this.context?.room.game.phase ?? null;
    this.context = nextContext;
    this.matchError = '';

    if (!nextContext) {
      this.phaseTimer.stop();
      this.disconnectTimer.stop();
      this.boardRenderer = null;
      this.stagedPlacements = [];
      this.draftProofPaths = {};
      this.activeProofColor = null;
      this.lastSyncedPhaseKey = '';
      this.endReview();
      this.renderAll();
      return;
    }

    const {room, role} = nextContext;
    const {game} = room;
    this.rematchBoardSelection = room.boardSelection || RANDOM_BOARD_ID;

    if (prevPhase && prevPhase !== game.phase) {
      if (game.phase === 'proof') {
        this.audio.play('challenge');
      } else if (game.phase === 'finished') {
        this.audio.play('victory');
      }
    }

    const phaseKey = `${game.phase}:${game.turnCount}:${game.phaseStartedAt}`;
    if (phaseKey !== this.lastSyncedPhaseKey) {
      this.lastSyncedPhaseKey = phaseKey;
      this.stagedPlacements = [];
      const available = getAvailablePlayerColors(game);
      if (!this.selectedPlacementColor || !available.includes(this.selectedPlacementColor)) {
        this.selectedPlacementColor = available[0] ?? null;
      }

      const proofTargets = getProofTargets(game);
      if (game.phase === 'proof') {
        this.draftProofPaths = this.clonePaths(game.proofPaths);
        if (
          !this.activeProofColor ||
          !proofTargets.some((p) => p.colorId === this.activeProofColor)
        ) {
          this.activeProofColor = proofTargets[0]?.colorId ?? null;
        }
      } else {
        this.draftProofPaths = this.clonePaths(game.proofPaths);
      }
    } else if (game.phase === 'proof' && game.defender !== role) {
      this.draftProofPaths = this.clonePaths(game.proofPaths);
    } else if (game.phase === 'finished') {
      this.draftProofPaths = this.clonePaths(game.proofPaths);
    }

    this.syncReview(room, phaseKey);
    this.syncTimers(room, role);
    this.renderAll();
    this.maybePlayStarterDraw(room);
  }

  /** Starts drawing a computer proof once per finished game, and forgets it afterwards. */
  private syncReview(room: RoomState, key: string): void {
    if (!room.bot || !hasProofBy(room.game, room.bot.role)) {
      this.endReview();
      return;
    }
    if (this.review?.key === key) {
      return;
    }
    this.endReview();
    const review = {key, shownPaths: 1, dialogOpen: false};
    this.review = review;
    const total = getProofTargets(room.game).length;
    this.reviewTimer = setInterval(() => {
      if (review.shownPaths >= total) {
        this.stopReviewTimer();
        return;
      }
      review.shownPaths += 1;
      if (this.context) {
        this.renderBoardAndSide(this.context);
      }
    }, AI_CONFIG.proofRevealStepMs);
  }

  private stopReviewTimer(): void {
    if (this.reviewTimer) {
      clearInterval(this.reviewTimer);
      this.reviewTimer = null;
    }
  }

  private endReview(): void {
    this.stopReviewTimer();
    this.review = null;
  }

  private setResultDialogOpen(open: boolean): void {
    if (this.review) {
      this.review.dialogOpen = open;
      this.renderModals();
    }
  }

  private createResultBar(): HTMLElement {
    const bar = document.createElement('div');
    bar.className = 'result-bar';
    bar.dataset.testid = 'result-bar';

    const text = document.createElement('span');
    text.textContent = t('review.computerProved');

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'btn btn-primary';
    openBtn.dataset.testid = 'show-result-btn';
    openBtn.textContent = t('review.openResult');
    openBtn.addEventListener('click', () => this.setResultDialogOpen(true));

    bar.appendChild(text);
    bar.appendChild(openBtn);
    return bar;
  }

  /** Plays the first-move draw once per game start; both clients derive the result from state. */
  private maybePlayStarterDraw(room: RoomState): void {
    const {game} = room;
    if (game.phase !== 'placement' || game.turnCount !== 0) {
      return;
    }
    const drawKey = `${room.roomCode}:${game.phaseStartedAt}`;
    if (drawKey === this.lastDrawKey) {
      return;
    }
    this.lastDrawKey = drawKey;
    if (Math.abs(Date.now() - game.phaseStartedAt) > GAME_CONFIG.starterDraw.freshWindowMs) {
      return;
    }
    this.playStarterDraw(room);
  }

  private playStarterDraw(room: RoomState): void {
    if (this.drawTimer) {
      clearTimeout(this.drawTimer);
    }
    const draw = GAME_CONFIG.starterDraw;
    const roles: ('host' | 'guest')[] = ['host', 'guest'];
    const nameOf = (role: 'host' | 'guest') => this.resolvePlayerName(room, role);
    const starter = room.game.startingPlayer;

    const overlay = document.createElement('div');
    overlay.className = 'draw-overlay';
    overlay.dataset.testid = 'starter-draw';

    const card = document.createElement('div');
    card.className = 'draw-card';
    const title = document.createElement('div');
    title.className = 'draw-title';
    title.textContent = t('draw.title');
    const slot = document.createElement('div');
    slot.className = 'draw-slot';
    const status = document.createElement('div');
    status.className = 'draw-status';
    status.textContent = t('draw.drawing');
    card.append(title, slot, status);
    overlay.appendChild(card);
    this.shellEl.appendChild(overlay);

    // Flip between both names, decelerating, and land on the real starter on the last flip.
    const lastIndex = draw.flips - 1;
    const startOffset = roles.indexOf(starter) === (lastIndex % 2) ? 0 : 1;
    let flip = 0;
    let interval = draw.initialIntervalMs;
    const step = () => {
      const role = roles[(flip + startOffset) % roles.length];
      slot.textContent = nameOf(role);
      slot.classList.toggle('is-host', role === 'host');
      this.audio.play('step');
      if (flip >= lastIndex) {
        slot.classList.add('is-final');
        status.textContent = t('draw.result', {name: nameOf(starter)});
        this.drawTimer = setTimeout(() => {
          overlay.classList.add('is-leaving');
          this.drawTimer = setTimeout(() => overlay.remove(), 300);
        }, draw.resultHoldMs);
        return;
      }
      flip += 1;
      interval *= draw.slowdownFactor;
      this.drawTimer = setTimeout(step, interval);
    };
    step();
  }

  private clonePaths(paths: ProofPaths): ProofPaths {
    const copy: ProofPaths = {};
    for (const [key, coords] of Object.entries(paths)) {
      copy[key] = coords.map((c) => ({row: c.row, col: c.col}));
    }
    return copy;
  }

  private syncTimers(room: RoomState, role: 'host' | 'guest'): void {
    const {game} = room;
    if (game.phase === 'placement' || game.phase === 'proof') {
      this.phaseTimer.sync(
        game.phaseStartedAt,
        game.phaseDurationSeconds,
        (tick) => {
          this.updateTimerDisplay(tick.remainingSeconds);
        },
        () => {
          void this.roomService.checkAndApplyPhaseTimeout();
        },
      );
    } else {
      this.phaseTimer.stop();
    }

    const opponentRole = getOpponent(role);
    const opponent = room.players[opponentRole];
    if (
      opponent &&
      !opponent.connected &&
      opponent.disconnectedAt !== null &&
      (game.phase === 'placement' || game.phase === 'proof')
    ) {
      this.disconnectTimer.sync(
        opponent.disconnectedAt,
        NETWORK_CONFIG.reconnectGraceSeconds,
        (tick) => {
          if (this.disconnectBannerEl) {
            this.disconnectBannerEl.textContent = this.awayText(opponent, tick.remainingSeconds);
          }
        },
        () => {
          void this.roomService.applyOpponentDisconnectTimeout(opponentRole);
        },
      );
    } else {
      this.disconnectTimer.stop();
    }
  }

  /** A player who pressed leave is told apart from one whose connection dropped. */
  private awayText(opponent: PlayerSlotState, seconds: number): string {
    return t(opponent.left ? 'hud.leftBanner' : 'hud.disconnectedBanner', {seconds});
  }

  private updateTimerDisplay(remainingSeconds: number): void {
    if (!this.timerValueEl) {
      return;
    }
    this.timerValueEl.textContent = formatCountdown(remainingSeconds);
    const isCritical = remainingSeconds <= GAME_CONFIG.warningThresholdSeconds;
    this.timerValueEl.classList.toggle('is-critical', isCritical);
    if (this.timerCriticalEl) {
      this.timerCriticalEl.hidden = !isCritical;
    }
  }

  private renderAll(): void {
    this.renderTopBar();

    const searching = this.matchmaking.isSearching();
    this.syncSearchFeed(searching);
    const waiting = this.context?.room.game.phase === 'waiting';
    if (searching) {
      this.renderSearching();
    } else if (!this.context || (waiting && this.context.room.matchmaking)) {
      // A matchmaking room that is still being closed has nothing to show.
      this.renderLobby();
    } else if (waiting) {
      this.renderWaitingRoom(this.context);
    } else {
      this.renderMatch(this.context);
    }

    this.renderModals();
  }

  private renderTopBar(): void {
    this.topbarEl.innerHTML = '';

    const brand = document.createElement('div');
    brand.className = 'topbar-brand';
    brand.textContent = t('app.title');

    const nav = document.createElement('nav');
    nav.className = 'topbar-nav';

    const rulesBtn = document.createElement('button');
    rulesBtn.type = 'button';
    rulesBtn.className = 'topbar-link';
    rulesBtn.textContent = t('app.rulesTrigger');
    rulesBtn.dataset.testid = 'rules-button';
    rulesBtn.addEventListener('click', () => {
      this.rulesModalOpen = true;
      this.renderModals();
    });

    const soundBtn = document.createElement('button');
    soundBtn.type = 'button';
    soundBtn.className = 'topbar-link';
    soundBtn.textContent = this.audio.enabled ? t('app.soundOn') : t('app.soundOff');
    soundBtn.addEventListener('click', () => {
      this.audio.enabled = !this.audio.enabled;
      this.renderTopBar();
    });

    nav.appendChild(rulesBtn);
    nav.appendChild(soundBtn);

    const actionWrap = document.createElement('div');
    actionWrap.className = 'topbar-action';

    const langBtn = document.createElement('button');
    langBtn.type = 'button';
    langBtn.className = 'btn btn-ghost';
    langBtn.dataset.testid = 'lang-switch';
    langBtn.textContent = t('app.languageSwitch');
    langBtn.addEventListener('click', () => {
      toggleLocale();
    });

    actionWrap.appendChild(langBtn);

    this.topbarEl.appendChild(brand);
    this.topbarEl.appendChild(nav);
    this.topbarEl.appendChild(actionWrap);
  }

  private renderMiniBoardPreview(preset: BoardPreset): HTMLElement {
    const mini = document.createElement('div');
    mini.className = 'mini-board';
    const wallSet = new Set(preset.walls.map((w) => `${w.row},${w.col}`));
    const xSet = new Set<string>();
    const ySet = new Set<string>();
    for (const pair of preset.fixedPairs) {
      const target = pair.colorId === 'X' ? xSet : ySet;
      target.add(`${pair.a.row},${pair.a.col}`);
      target.add(`${pair.b.row},${pair.b.col}`);
    }

    for (let r = 0; r < preset.gridSize; r += 1) {
      for (let c = 0; c < preset.gridSize; c += 1) {
        const cell = document.createElement('span');
        const key = `${r},${c}`;
        cell.className = 'mini-cell';
        if (wallSet.has(key)) {
          cell.classList.add('is-wall');
        } else if (xSet.has(key)) {
          cell.classList.add('is-x');
        } else if (ySet.has(key)) {
          cell.classList.add('is-y');
        }
        mini.appendChild(cell);
      }
    }
    return mini;
  }

  /** First detail option of a category (a numbered board, or the random option). */
  private getDefaultOptionId(category: BoardCategory): string {
    return getCategoryOptions(category)[0]?.id ?? RANDOM_BOARD_ID;
  }

  /** Builds the detail dropdown listing a category's numbered boards and its random option. */
  private createDetailSelect(
    category: BoardCategory,
    selectedId: string,
    disabled: boolean,
  ): HTMLSelectElement {
    const select = document.createElement('select');
    select.className = 'input-field select-field';
    const options = getCategoryOptions(category);
    for (const option of options) {
      const el = document.createElement('option');
      el.value = option.id;
      el.textContent = t(option.labelKey, option.labelParams);
      select.appendChild(el);
    }
    select.value = options.some((o) => o.id === selectedId) ? selectedId : (options[0]?.id ?? '');
    select.disabled = disabled || options.length <= 1;
    return select;
  }

  /** Shows the chosen board in the preview slot, or a question mark for random options. */
  private renderBoardPreview(host: HTMLElement, selectionId: string): void {
    host.innerHTML = '';
    const preset = getBoardPresetById(selectionId);
    if (preset) {
      const mini = this.renderMiniBoardPreview(preset);
      mini.classList.add('is-large');
      host.appendChild(mini);
      return;
    }
    const thumb = document.createElement('div');
    thumb.className = 'mini-board-random is-large';
    thumb.textContent = '?';
    host.appendChild(thumb);
  }

  private renderLobby(): void {
    this.mainEl.innerHTML = '';

    const header = document.createElement('section');
    header.className = 'lobby-header';

    const title = document.createElement('h1');
    title.className = 'lobby-title';
    title.textContent = t('lobby.heading');

    const subtitle = document.createElement('p');
    subtitle.className = 'lobby-subtitle';
    subtitle.textContent = t('lobby.subheading');

    header.appendChild(title);
    header.appendChild(subtitle);
    this.mainEl.appendChild(header);

    const grid = document.createElement('div');
    grid.className = 'lobby-grid';

    const createPanel = document.createElement('section');
    createPanel.className = 'panel';

    const nameGroup = document.createElement('div');
    nameGroup.className = 'field-group';

    const nameLabel = document.createElement('label');
    nameLabel.className = 'field-label';
    nameLabel.htmlFor = 'player-name-input';
    nameLabel.textContent = t('lobby.playerNameLabel');

    const nameInput = document.createElement('input');
    nameInput.id = 'player-name-input';
    nameInput.type = 'text';
    nameInput.maxLength = 24;
    nameInput.className = 'input-field';
    nameInput.placeholder = t('lobby.playerNamePlaceholder');
    nameInput.value = this.playerNameInput;
    nameInput.addEventListener('input', () => {
      this.playerNameInput = nameInput.value;
    });

    nameGroup.appendChild(nameLabel);
    nameGroup.appendChild(nameInput);
    createPanel.appendChild(nameGroup);

    const boardGroup = document.createElement('div');
    boardGroup.className = 'field-group';

    const boardLabel = document.createElement('div');
    boardLabel.className = 'field-label';
    boardLabel.textContent = t('lobby.boardLabel');

    const optionsGrid = document.createElement('div');
    optionsGrid.className = 'board-options';

    const selectedCategory = getBoardCategoryForSelection(this.selectedBoardId);
    for (const category of BOARD_CATEGORIES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `board-option${category.id === selectedCategory.id ? ' is-selected' : ''}`;
      btn.dataset.categoryId = category.id;

      const title = document.createElement('span');
      title.className = 'board-option-title';
      title.textContent = t(category.nameKey);

      const desc = document.createElement('span');
      desc.className = 'board-option-desc';
      desc.textContent = t(category.descriptionKey);

      btn.appendChild(title);
      btn.appendChild(desc);
      btn.addEventListener('click', () => {
        if (category.id !== selectedCategory.id) {
          this.selectedBoardId = this.getDefaultOptionId(category);
          this.renderLobby();
        }
      });
      optionsGrid.appendChild(btn);
    }

    const previewHost = document.createElement('div');
    previewHost.className = 'board-preview';
    previewHost.dataset.testid = 'board-preview';

    const detailSelect = this.createDetailSelect(selectedCategory, this.selectedBoardId, false);
    detailSelect.id = 'lobby-board-select';
    detailSelect.dataset.testid = 'lobby-board-select';
    const renderPreview = () => this.renderBoardPreview(previewHost, detailSelect.value);
    detailSelect.addEventListener('change', () => {
      this.selectedBoardId = detailSelect.value;
      renderPreview();
    });
    renderPreview();

    boardGroup.appendChild(boardLabel);
    boardGroup.appendChild(optionsGrid);
    boardGroup.appendChild(previewHost);
    boardGroup.appendChild(detailSelect);
    createPanel.appendChild(boardGroup);

    const createBtn = document.createElement('button');
    createBtn.type = 'button';
    createBtn.className = 'btn btn-primary btn-block';
    createBtn.dataset.testid = 'create-room-btn';
    createBtn.textContent = t('lobby.createRoom');
    createBtn.addEventListener('click', () => {
      void this.handleCreateRoom();
    });
    createPanel.appendChild(createBtn);

    const joinPanel = document.createElement('section');
    joinPanel.className = 'panel';

    const joinHeading = document.createElement('h2');
    joinHeading.className = 'panel-heading';
    joinHeading.textContent = t('lobby.joinHeading');
    joinPanel.appendChild(joinHeading);

    const joinRow = document.createElement('div');
    joinRow.className = 'join-row';

    const codeInput = document.createElement('input');
    codeInput.type = 'text';
    codeInput.maxLength = GAME_CONFIG.roomCodeLength;
    codeInput.className = 'input-field input-code';
    codeInput.dataset.testid = 'join-code-input';
    codeInput.placeholder = t('lobby.roomCodePlaceholder');
    codeInput.value = this.joinCodeInput;
    codeInput.addEventListener('input', () => {
      this.joinCodeInput = codeInput.value.toUpperCase();
      codeInput.value = this.joinCodeInput;
    });
    codeInput.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key === 'Enter') {
        void this.handleJoinRoom();
      }
    });

    const joinBtn = document.createElement('button');
    joinBtn.type = 'button';
    joinBtn.className = 'btn btn-primary';
    joinBtn.dataset.testid = 'join-room-btn';
    joinBtn.textContent = t('lobby.joinRoom');
    joinBtn.addEventListener('click', () => {
      void this.handleJoinRoom();
    });

    joinRow.appendChild(codeInput);
    joinRow.appendChild(joinBtn);
    joinPanel.appendChild(joinRow);

    if (this.lobbyError) {
      const errorEl = document.createElement('p');
      errorEl.className = 'inline-error';
      errorEl.dataset.testid = 'lobby-error';
      errorEl.textContent = this.lobbyError;
      joinPanel.appendChild(errorEl);
    }

    const saved = this.roomService.getSavedSession();
    if (saved) {
      const resumeBox = document.createElement('div');
      resumeBox.className = 'resume-box';

      const resumeBtn = document.createElement('button');
      resumeBtn.type = 'button';
      resumeBtn.className = 'btn btn-block';
      resumeBtn.dataset.testid = 'resume-session-btn';
      resumeBtn.textContent = t('lobby.resumeSession', {code: saved.roomCode});
      resumeBtn.addEventListener('click', () => {
        void this.roomService.tryResumeSavedSession();
      });
      resumeBox.appendChild(resumeBtn);
      joinPanel.appendChild(resumeBox);
    }

    const matchPanel = document.createElement('section');
    matchPanel.className = 'panel';

    const matchHeading = document.createElement('h2');
    matchHeading.className = 'panel-heading';
    matchHeading.textContent = t('matchmaking.heading');

    const matchBtn = document.createElement('button');
    matchBtn.type = 'button';
    matchBtn.className = 'btn btn-primary btn-block';
    matchBtn.dataset.testid = 'random-match-btn';
    matchBtn.textContent = t('matchmaking.start');
    matchBtn.addEventListener('click', () => {
      this.lobbyError = '';
      void this.matchmaking.start(this.playerNameInput.trim());
    });
    matchPanel.append(matchHeading, matchBtn);

    const botPanel = document.createElement('section');
    botPanel.className = 'panel';
    botPanel.appendChild(this.renderBotPicker());

    const sideColumn = document.createElement('div');
    sideColumn.className = 'lobby-side';
    sideColumn.appendChild(joinPanel);
    if (this.matchmaking.isAvailable()) {
      sideColumn.appendChild(matchPanel);
    }
    sideColumn.appendChild(botPanel);

    grid.appendChild(createPanel);
    grid.appendChild(sideColumn);
    this.mainEl.appendChild(grid);
  }

  /** Runs the elapsed-time ticker and the online counts only while the search panel is up. */
  private syncSearchFeed(searching: boolean): void {
    if (searching === (this.searchTicker !== null)) {
      return;
    }
    if (searching) {
      this.searchStartedAt = Date.now();
      this.searchTicker = setInterval(() => this.updateSearchStatus(), 1000);
      this.stopCounts = this.matchmaking.subscribeCounts((counts) => {
        this.onlineCounts = counts;
        if (this.matchmaking.isCategoryChoiceOpen() !== this.categoryPickerShown) {
          this.renderAll();
        } else {
          this.updateSearchStatus();
        }
      });
    } else {
      clearInterval(this.searchTicker!);
      this.searchTicker = null;
      this.stopCounts?.();
      this.stopCounts = null;
      this.onlineCounts = null;
    }
  }

  private updateSearchStatus(): void {
    if (this.searchElapsedEl) {
      const seconds = Math.floor((Date.now() - this.searchStartedAt) / 1000);
      this.searchElapsedEl.textContent = t('matchmaking.elapsed', {seconds});
    }
    if (this.searchCountsEl) {
      this.searchCountsEl.hidden = !this.onlineCounts;
      this.searchCountsEl.textContent = this.onlineCounts
        ? t('matchmaking.online', {...this.onlineCounts})
        : '';
    }
  }

  private renderSearching(): void {
    this.mainEl.innerHTML = '';

    const card = document.createElement('section');
    card.className = 'panel waiting-view';
    card.dataset.testid = 'matchmaking-view';

    const title = document.createElement('h1');
    title.className = 'panel-heading';
    title.textContent = t('matchmaking.searching');

    this.searchElapsedEl = document.createElement('div');
    this.searchElapsedEl.className = 'search-elapsed';
    this.searchElapsedEl.dataset.testid = 'matchmaking-elapsed';

    this.searchCountsEl = document.createElement('div');
    this.searchCountsEl.className = 'waiting-meta';
    this.searchCountsEl.dataset.testid = 'matchmaking-counts';

    card.append(title, this.searchElapsedEl, this.searchCountsEl);

    this.categoryPickerShown = this.matchmaking.isCategoryChoiceOpen();
    if (this.categoryPickerShown) {
      card.appendChild(this.renderCategoryPicker());
    }

    if (this.matchmaking.getState() === 'prompt') {
      const question = document.createElement('p');
      question.className = 'search-prompt';
      question.textContent = t('matchmaking.promptQuestion');

      const actions = document.createElement('div');
      actions.className = 'waiting-actions';

      const playBtn = document.createElement('button');
      playBtn.type = 'button';
      playBtn.className = 'btn btn-primary';
      playBtn.dataset.testid = 'matchmaking-play-bot';
      playBtn.textContent = t('matchmaking.playComputer');
      playBtn.addEventListener('click', () => {
        void this.handlePlayComputerInstead();
      });

      const waitBtn = document.createElement('button');
      waitBtn.type = 'button';
      waitBtn.className = 'btn';
      waitBtn.dataset.testid = 'matchmaking-keep-waiting';
      waitBtn.textContent = t('matchmaking.keepWaiting');
      waitBtn.addEventListener('click', () => this.matchmaking.keepWaiting());

      actions.append(playBtn, waitBtn);
      card.append(question, actions);
    }

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-ghost';
    cancelBtn.dataset.testid = 'matchmaking-cancel';
    cancelBtn.textContent = t('matchmaking.cancel');
    cancelBtn.addEventListener('click', () => {
      void this.matchmaking.cancel();
    });

    card.appendChild(cancelBtn);
    this.mainEl.appendChild(card);
    this.updateSearchStatus();
  }

  /** Narrows the search to opponents who want the same board category. */
  private renderCategoryPicker(): HTMLElement {
    const group = document.createElement('div');
    group.className = 'field-group';

    const label = document.createElement('label');
    label.className = 'field-label';
    label.htmlFor = 'matchmaking-category';
    label.textContent = t('matchmaking.categoryLabel');

    const select = document.createElement('select');
    select.id = 'matchmaking-category';
    select.className = 'input-field select-field';
    select.dataset.testid = 'matchmaking-category';
    for (const category of BOARD_CATEGORIES) {
      const option = document.createElement('option');
      option.value = category.id;
      option.textContent = t(category.nameKey);
      select.appendChild(option);
    }
    select.value = this.matchmaking.getCategory();
    select.addEventListener('change', () => {
      void this.matchmaking.chooseCategory(select.value);
    });

    const hint = document.createElement('div');
    hint.className = 'waiting-meta';
    hint.textContent = t('matchmaking.categoryHint');

    group.append(label, select, hint);
    return group;
  }

  private async handlePlayComputerInstead(): Promise<void> {
    const started = await this.matchmaking
      .playComputer('', this.selectedDifficulty)
      .catch(() => false);
    if (!started) {
      this.lobbyError = t('errors.networkError');
      this.renderAll();
    }
  }

  /** Display name for a seat: the computer's level, the chosen nickname, or a default. */
  private resolvePlayerName(room: RoomState, role: 'host' | 'guest'): string {
    if (room.bot?.role === role) {
      return t('bot.name', {level: t(`bot.difficulty.${room.bot.difficulty}`)});
    }
    const trimmed = room.players[role]?.name?.trim() ?? '';
    if (!trimmed) {
      return role === 'host' ? t('lobby.defaultHostName') : t('lobby.defaultGuestName');
    }
    return trimmed;
  }

  private async handleCreateRoom(): Promise<void> {
    this.lobbyError = '';
    const name = this.playerNameInput.trim();
    try {
      await this.roomService.createRoom(name, this.selectedBoardId);
    } catch {
      this.lobbyError = t('errors.networkError');
      this.renderLobby();
    }
  }

  /** Difficulty choice and start button for a game against the computer. */
  private renderBotPicker(): HTMLElement {
    const group = document.createElement('div');
    group.className = 'field-group bot-picker';

    const label = document.createElement('h2');
    label.className = 'panel-heading';
    label.textContent = t('lobby.botHeading');
    group.appendChild(label);

    const options = document.createElement('div');
    options.className = 'difficulty-options';
    for (const level of BOT_DIFFICULTIES) {
      const isSelected = level === this.selectedDifficulty;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `board-option${isSelected ? ' is-selected' : ''}`;
      btn.dataset.testid = `bot-difficulty-${level}`;
      btn.setAttribute('aria-pressed', String(isSelected));

      const title = document.createElement('span');
      title.className = 'board-option-title';
      title.textContent = t(`bot.difficulty.${level}`);

      btn.appendChild(title);
      btn.addEventListener('click', () => {
        this.selectedDifficulty = level;
        this.renderLobby();
      });
      options.appendChild(btn);
    }
    group.appendChild(options);

    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'btn btn-primary btn-block';
    playBtn.dataset.testid = 'play-bot-btn';
    playBtn.textContent = t('lobby.playBot');
    playBtn.addEventListener('click', () => {
      void this.handlePlayBot();
    });
    group.appendChild(playBtn);
    return group;
  }

  private async handlePlayBot(): Promise<void> {
    this.lobbyError = '';
    try {
      const result = await this.roomService.createBotRoom(
        this.playerNameInput.trim(),
        '',
        this.selectedBoardId,
        this.selectedDifficulty,
      );
      if (!result.ok) {
        this.lobbyError = t('errors.networkError');
        this.renderLobby();
      }
    } catch {
      this.lobbyError = t('errors.networkError');
      this.renderLobby();
    }
  }

  private async handleJoinRoom(): Promise<void> {
    this.lobbyError = '';
    const name = this.playerNameInput.trim();
    try {
      const result = await this.roomService.joinRoom(this.joinCodeInput, name);
      if (!result.ok) {
        if (result.error === 'invalid_room_code') {
          this.lobbyError = t('errors.invalidRoomCode');
        } else if (result.error === 'room_not_found') {
          this.lobbyError = t('errors.roomNotFound');
        } else if (result.error === 'room_full') {
          this.lobbyError = t('errors.roomFull');
        } else {
          this.lobbyError = t('errors.networkError');
        }
        this.renderLobby();
      }
    } catch {
      this.lobbyError = t('errors.networkError');
      this.renderLobby();
    }
  }

  private renderWaitingRoom(ctx: RoomContext): void {
    this.mainEl.innerHTML = '';

    const card = document.createElement('section');
    card.className = 'panel waiting-view';

    const title = document.createElement('h1');
    title.className = 'panel-heading';
    title.textContent = t('waiting.title');

    const codeLabel = document.createElement('div');
    codeLabel.className = 'field-label';
    codeLabel.textContent = t('waiting.roomCodeLabel');

    const codeDisplay = document.createElement('div');
    codeDisplay.className = 'room-code-display';
    codeDisplay.dataset.testid = 'room-code-display';
    codeDisplay.textContent = ctx.room.roomCode;

    const boardName = getBoardDisplayName(ctx.room.game.boardId);
    const meta = document.createElement('div');
    meta.className = 'waiting-meta';
    meta.textContent = `${t('waiting.boardSelected', {
      board: boardName ? t(boardName.key, boardName.params) : ctx.room.game.boardId,
    })} · ${t('waiting.shareHint')}`;

    const actions = document.createElement('div');
    actions.className = 'waiting-actions';

    const copyCodeBtn = document.createElement('button');
    copyCodeBtn.type = 'button';
    copyCodeBtn.className = 'btn btn-primary';
    copyCodeBtn.textContent =
      this.copyStatus === 'code' ? t('waiting.copied') : t('waiting.copyCode');
    copyCodeBtn.addEventListener('click', () => {
      void this.copyText(ctx.room.roomCode, 'code');
    });

    const copyLinkBtn = document.createElement('button');
    copyLinkBtn.type = 'button';
    copyLinkBtn.className = 'btn';
    copyLinkBtn.textContent =
      this.copyStatus === 'link' ? t('waiting.copied') : t('waiting.copyLink');
    copyLinkBtn.addEventListener('click', () => {
      void this.copyText(this.roomService.buildInviteUrl(ctx.room.roomCode), 'link');
    });

    actions.appendChild(copyCodeBtn);
    actions.appendChild(copyLinkBtn);

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-ghost';
    cancelBtn.textContent = t('waiting.cancelRoom');
    cancelBtn.addEventListener('click', () => {
      void this.roomService.leaveRoom();
    });

    card.appendChild(title);
    card.appendChild(codeLabel);
    card.appendChild(codeDisplay);
    card.appendChild(meta);
    card.appendChild(actions);
    card.appendChild(cancelBtn);
    this.mainEl.appendChild(card);
  }

  private async copyText(text: string, kind: 'code' | 'link'): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Clipboard may be unavailable in insecure contexts.
    }
    this.copyStatus = kind;
    this.renderAll();
    setTimeout(() => {
      this.copyStatus = '';
      if (this.context?.room.game.phase === 'waiting') {
        this.renderWaitingRoom(this.context);
      }
    }, 1800);
  }

  private renderMatch(ctx: RoomContext): void {
    const {room, role} = ctx;
    const {game} = room;
    const opponentRole = getOpponent(role);
    const opponentPlayer = room.players[opponentRole];
    const opponentName = this.resolvePlayerName(room, opponentRole);

    const isMyPlacementTurn = game.phase === 'placement' && game.currentTurn === role;
    const isMyProofTurn = game.phase === 'proof' && game.defender === role;

    const needsFreshShell = !this.boardRenderer || !this.mainEl.querySelector('.match-layout');
    if (needsFreshShell) {
      this.mainEl.innerHTML = '';
      const layout = document.createElement('div');
      layout.className = 'match-layout';

      const boardColumn = document.createElement('div');
      boardColumn.className = 'board-column';
      boardColumn.dataset.testid = 'board-column';

      const statusHolder = document.createElement('div');
      statusHolder.dataset.slot = 'status-holder';

      const bannerHolder = document.createElement('div');
      bannerHolder.dataset.slot = 'banner-holder';

      const boardHost = document.createElement('div');
      boardHost.dataset.slot = 'board-host';

      const hudHolder = document.createElement('div');
      hudHolder.dataset.slot = 'hud-holder';

      boardColumn.appendChild(statusHolder);
      boardColumn.appendChild(hudHolder);
      boardColumn.appendChild(bannerHolder);
      boardColumn.appendChild(boardHost);

      const sidePanel = document.createElement('aside');
      sidePanel.className = 'panel side-panel';
      sidePanel.dataset.slot = 'side-panel';

      layout.appendChild(boardColumn);
      layout.appendChild(sidePanel);
      this.mainEl.appendChild(layout);

      this.boardRenderer = new BoardRenderer(boardHost, {
        onStagedPlacementsChange: (staged) => {
          this.stagedPlacements = [...staged];
          if (this.context) {
            // If the currently selected color now has 0 remaining, auto-select next available.
            const liveGame = this.context.room.game;
            const available = getAvailablePlayerColors(liveGame, this.stagedPlacements);
            if (
              !this.selectedPlacementColor ||
              !available.includes(this.selectedPlacementColor)
            ) {
              this.selectedPlacementColor = available[0] ?? null;
            }
            const oppRole = getOpponent(this.context.role);
            const oppName = this.resolvePlayerName(this.context.room, oppRole);
            this.renderStatusAndBanner(
              this.context,
              oppName,
              liveGame.phase === 'placement' && liveGame.currentTurn === this.context.role,
              liveGame.phase === 'proof' && liveGame.defender === this.context.role,
            );
            this.renderBoardAndSide(this.context);
          }
        },
        onCommitPlacements: (placements) => {
          this.stagedPlacements = [];
          void this.handleCommitPlacements(placements);
        },
        onProofPathsChange: (paths, activeColorId) => {
          this.draftProofPaths = paths;
          this.activeProofColor = activeColorId;
          this.matchError = '';
          if (this.context) {
            this.renderBoardAndSide(this.context);
          }
          this.scheduleProofSync(paths);
        },
        onStepFeedback: (kind) => {
          this.audio.play(kind);
        },
      });
    }

    this.renderStatusAndBanner(ctx, opponentName, isMyPlacementTurn, isMyProofTurn);
    this.renderBoardAndSide(ctx);

    if (
      opponentPlayer &&
      !opponentPlayer.connected &&
      opponentPlayer.disconnectedAt !== null &&
      this.disconnectBannerEl
    ) {
      const rem = computeRemainingSeconds(
        opponentPlayer.disconnectedAt,
        NETWORK_CONFIG.reconnectGraceSeconds,
        Date.now(),
      );
      this.disconnectBannerEl.textContent = this.awayText(opponentPlayer, rem);
    }
  }

  private renderStatusAndBanner(
    ctx: RoomContext,
    opponentName: string,
    isMyPlacementTurn: boolean,
    isMyProofTurn: boolean,
  ): void {
    const statusHolder = this.mainEl.querySelector<HTMLElement>('[data-slot="status-holder"]');
    const bannerHolder = this.mainEl.querySelector<HTMLElement>('[data-slot="banner-holder"]');
    if (!statusHolder || !bannerHolder) {
      return;
    }

    const {room, role} = ctx;
    const {game} = room;
    const required = getRequiredPlacementsForTurn(game);

    statusHolder.innerHTML = '';
    const strip = document.createElement('div');
    strip.className = 'status-strip';

    const turnText = document.createElement('div');
    turnText.className = 'status-turn-text';
    turnText.dataset.testid = 'turn-status';

    if (game.phase === 'placement') {
      if (isMyPlacementTurn) {
        if (!hasAnyLegalPlacement(game)) {
          turnText.textContent = t('hud.noMovesLeft');
        } else if (this.stagedPlacements.length > 0) {
          const firstColor = getColorSlotConfig(this.stagedPlacements[0].colorId);
          turnText.textContent = t('hud.selectSecondCell', {
            label: firstColor?.label ?? this.stagedPlacements[0].colorId,
          });
        } else if (required === 1) {
          turnText.textContent = t('hud.yourTurnPlaceOne');
        } else {
          turnText.textContent = t('hud.yourTurnPlaceTwo');
        }
      } else {
        turnText.textContent = t('hud.opponentTurnPlace', {name: opponentName});
      }
    } else if (game.phase === 'proof') {
      turnText.textContent = isMyProofTurn
        ? t('hud.yourTurnProof', {min: GAME_CONFIG.minProofPathLength})
        : t('hud.opponentTurnProof', {name: opponentName});
    } else {
      turnText.textContent = t('hud.phaseFinished');
    }

    const meta = document.createElement('div');
    meta.className = 'status-meta';
    const playerPiecesPlaced = game.pieces.filter((p) => !p.isFixed).length;
    const totalSupply = GAME_CONFIG.playerColorCount * GAME_CONFIG.piecesPerColor;
    const proofTargetCount = getProofTargets(game).length;
    meta.textContent = `${t('hud.piecesPlaced')} ${playerPiecesPlaced}/${totalSupply} · ${t('hud.requiredLinks')} ${proofTargetCount}`;

    strip.appendChild(turnText);
    strip.appendChild(meta);
    statusHolder.appendChild(strip);

    bannerHolder.innerHTML = '';
    this.disconnectBannerEl = null;
    if (this.review) {
      bannerHolder.appendChild(this.createResultBar());
    }

    const opponent = room.players[getOpponent(role)];
    if (
      opponent &&
      !opponent.connected &&
      opponent.disconnectedAt !== null &&
      (game.phase === 'placement' || game.phase === 'proof')
    ) {
      const banner = document.createElement('div');
      banner.className = 'banner-warning';
      banner.dataset.testid = 'disconnect-banner';
      const rem = computeRemainingSeconds(
        opponent.disconnectedAt,
        NETWORK_CONFIG.reconnectGraceSeconds,
        Date.now(),
      );
      banner.textContent = this.awayText(opponent, rem);
      bannerHolder.appendChild(banner);
      this.disconnectBannerEl = banner;
    }
  }

  private renderBoardAndSide(ctx: RoomContext): void {
    const {room, role} = ctx;
    const {game} = room;
    const required = getRequiredPlacementsForTurn(game);
    const isMyPlacementTurn =
      game.phase === 'placement' && game.currentTurn === role && required > 0;
    const isMyProofTurn = game.phase === 'proof' && game.defender === role;

    // Ensure selectedPlacementColor always points to a color with remaining stock.
    const availableColors = getAvailablePlayerColors(game, this.stagedPlacements);
    if (
      isMyPlacementTurn &&
      (!this.selectedPlacementColor || !availableColors.includes(this.selectedPlacementColor))
    ) {
      this.selectedPlacementColor = availableColors[0] ?? null;
    }

    if (this.boardRenderer) {
      this.boardRenderer.render({
        game,
        canInteractPlacement: isMyPlacementTurn,
        canInteractProof: isMyProofTurn,
        requiredPlacements: required,
        selectedPlacementColor: this.selectedPlacementColor,
        stagedPlacements: this.stagedPlacements,
        activeProofColor: isMyProofTurn ? this.activeProofColor : null,
        draftProofPaths: this.review
          ? firstProofPaths(game, this.review.shownPaths)
          : this.draftProofPaths,
      });
    }

    const sidePanel = this.mainEl.querySelector<HTMLElement>('[data-slot="side-panel"]');
    if (!sidePanel) {
      return;
    }
    sidePanel.innerHTML = '';

    // Timer and players sit under the turn status strip, above the board.
    const hudHolder = this.mainEl.querySelector<HTMLElement>('[data-slot="hud-holder"]');
    if (!hudHolder) {
      return;
    }
    hudHolder.innerHTML = '';
    const hudPanel = document.createElement('div');
    hudPanel.className = 'panel hud-panel';

    // 1. Timer Block
    const timerBlock = document.createElement('div');
    timerBlock.className = 'timer-block';

    const phaseMeta = document.createElement('div');
    const phaseLabel = document.createElement('div');
    phaseLabel.className = 'timer-phase-label';
    phaseLabel.dataset.testid = 'phase-label';
    phaseLabel.textContent =
      game.phase === 'proof'
        ? t('hud.phaseProof')
        : game.phase === 'finished'
          ? t('hud.phaseFinished')
          : t('hud.phasePlacement');

    const criticalLabel = document.createElement('div');
    criticalLabel.className = 'timer-critical-label';
    criticalLabel.textContent = t('hud.timeCritical');
    this.timerCriticalEl = criticalLabel;

    phaseMeta.appendChild(phaseLabel);
    phaseMeta.appendChild(criticalLabel);

    const timerVal = document.createElement('div');
    timerVal.className = 'timer-value';
    timerVal.dataset.testid = 'countdown-timer';
    const remSec =
      game.phase === 'placement' || game.phase === 'proof'
        ? computeRemainingSeconds(game.phaseStartedAt, game.phaseDurationSeconds, Date.now())
        : 0;
    timerVal.textContent = formatCountdown(remSec);
    const isCritical =
      (game.phase === 'placement' || game.phase === 'proof') &&
      remSec <= GAME_CONFIG.warningThresholdSeconds;
    timerVal.classList.toggle('is-critical', isCritical);
    criticalLabel.hidden = !isCritical;
    this.timerValueEl = timerVal;

    timerBlock.appendChild(phaseMeta);
    timerBlock.appendChild(timerVal);
    hudPanel.appendChild(timerBlock);

    // 2. Players Block
    const playersList = document.createElement('div');
    playersList.className = 'players-list';
    for (const slotRole of ['host', 'guest'] as const) {
      const row = document.createElement('div');
      const isTurn =
        (game.phase === 'placement' && game.currentTurn === slotRole) ||
        (game.phase === 'proof' && game.defender === slotRole);
      row.className = `player-row${isTurn ? ' is-active' : ''}`;

      const nameEl = document.createElement('span');
      nameEl.className = 'player-name';
      nameEl.dataset.testid = `player-name-${slotRole}`;
      nameEl.textContent = this.resolvePlayerName(room, slotRole);

      const roleMeta = document.createElement('span');
      roleMeta.className = 'player-role-meta';
      roleMeta.textContent = slotRole === role ? t('hud.you') : t('hud.opponent');

      row.appendChild(nameEl);
      row.appendChild(roleMeta);
      playersList.appendChild(row);
    }
    hudPanel.appendChild(playersList);
    hudHolder.appendChild(hudPanel);

    // 3. Context-Specific Controls
    if (game.phase === 'placement') {
      const paletteSection = document.createElement('div');
      paletteSection.className = 'palette-section';

      const paletteHeader = document.createElement('div');
      paletteHeader.className = 'palette-header';
      paletteHeader.textContent = t('hud.colorPalette');

      const paletteGrid = document.createElement('div');
      paletteGrid.className = 'palette-grid';

      for (const slot of GAME_CONFIG.colorSlots) {
        const remaining = getColorRemainingCount(game, slot.id, this.stagedPlacements);
        const swatch = document.createElement('button');
        swatch.type = 'button';
        swatch.className = `color-swatch${
          this.selectedPlacementColor === slot.id && remaining > 0 ? ' is-selected' : ''
        }`;
        swatch.disabled = remaining === 0 || !isMyPlacementTurn;
        swatch.dataset.colorId = slot.id;
        swatch.dataset.remaining = String(remaining);
        swatch.style.backgroundColor = `var(${slot.cssVar})`;
        swatch.style.color = `var(${slot.inkCssVar})`;
        swatch.textContent = slot.label;

        const countBadge = document.createElement('span');
        countBadge.className = 'swatch-count';
        countBadge.textContent = String(remaining);
        swatch.appendChild(countBadge);

        swatch.addEventListener('click', () => {
          this.selectedPlacementColor = slot.id;
          if (this.context) {
            this.renderBoardAndSide(this.context);
          }
        });
        paletteGrid.appendChild(swatch);
      }

      paletteSection.appendChild(paletteHeader);
      paletteSection.appendChild(paletteGrid);
      sidePanel.appendChild(paletteSection);

      const actions = document.createElement('div');
      actions.className = 'actions-stack';

      const impossibleBtn = document.createElement('button');
      impossibleBtn.type = 'button';
      impossibleBtn.className = 'btn btn-challenge btn-block';
      impossibleBtn.dataset.testid = 'call-impossible-btn';
      impossibleBtn.disabled = !canCallImpossible(game, role);
      impossibleBtn.textContent = t('hud.callImpossible');
      impossibleBtn.addEventListener('click', () => {
        void this.handleCallImpossible();
      });
      actions.appendChild(impossibleBtn);

      if (game.currentTurn === role && !hasAnyLegalPlacement(game)) {
        const concedeBtn = document.createElement('button');
        concedeBtn.type = 'button';
        concedeBtn.className = 'btn btn-danger btn-block';
        concedeBtn.textContent = t('hud.concedeTurn');
        concedeBtn.addEventListener('click', () => {
          void this.roomService.concedeMatch();
        });
        actions.appendChild(concedeBtn);
      }

      sidePanel.appendChild(actions);
    } else if (game.phase === 'proof') {
      const proofTargets = getProofTargets(game);
      const validation = validateProofSolution(game, this.draftProofPaths);

      const progressEl = document.createElement('div');
      progressEl.className = 'palette-header';
      progressEl.dataset.testid = 'proof-progress';
      progressEl.textContent = t('proof.progress', {
        valid: validation.validColorIds.length,
        total: proofTargets.length,
      });
      sidePanel.appendChild(progressEl);

      const hintEl = document.createElement('div');
      hintEl.className = 'board-option-desc';
      hintEl.textContent = t('proof.pathHint');
      sidePanel.appendChild(hintEl);

      const proofList = document.createElement('div');
      proofList.className = 'proof-list';

      for (const target of proofTargets) {
        const slot = getColorSlotConfig(target.colorId);
        const path = this.draftProofPaths[target.colorId] ?? [];
        const evalResult = evaluateSinglePath(game, target.colorId, path);
        const isGloballyValid = validation.validColorIds.includes(target.colorId);

        const row = document.createElement('button');
        row.type = 'button';
        row.className = `proof-pair-row${
          this.activeProofColor === target.colorId ? ' is-selected' : ''
        }${isGloballyValid ? ' is-valid' : ''}`;
        row.dataset.proofColor = target.colorId;
        row.disabled = !isMyProofTurn;

        const left = document.createElement('span');
        left.className = 'proof-pair-left';

        const chip = document.createElement('span');
        chip.className = `proof-chip${target.isFixed ? ' is-fixed' : ''}`;
        if (slot) {
          chip.style.backgroundColor = `var(${slot.cssVar})`;
          chip.style.color = `var(${slot.inkCssVar})`;
          chip.textContent = slot.label;
        }
        left.appendChild(chip);

        const status = document.createElement('span');
        status.className = 'proof-pair-status';
        if (isGloballyValid) {
          status.textContent = t('proof.statusValid', {length: evalResult.length});
        } else if (path.length === 0) {
          status.textContent = t('proof.statusEmpty');
        } else if (!evalResult.connected) {
          status.textContent = t('proof.statusIncomplete');
        } else {
          status.textContent = t('proof.statusShort', {
            length: evalResult.length,
            min: GAME_CONFIG.minProofPathLength,
          });
        }

        row.appendChild(left);
        row.appendChild(status);
        row.addEventListener('click', () => {
          this.activeProofColor = target.colorId;
          if (this.context) {
            this.renderBoardAndSide(this.context);
          }
        });
        proofList.appendChild(row);
      }
      sidePanel.appendChild(proofList);

      if (isMyProofTurn) {
        const actions = document.createElement('div');
        actions.className = 'actions-stack';

        const clearRow = document.createElement('div');
        clearRow.className = 'actions-row';

        const clearColorBtn = document.createElement('button');
        clearColorBtn.type = 'button';
        clearColorBtn.className = 'btn';
        clearColorBtn.disabled = !this.activeProofColor;
        clearColorBtn.textContent = t('proof.clearColor');
        clearColorBtn.addEventListener('click', () => {
          if (!this.activeProofColor) {
            return;
          }
          const next = {...this.draftProofPaths};
          delete next[this.activeProofColor];
          this.draftProofPaths = next;
          if (this.context) {
            this.renderBoardAndSide(this.context);
          }
          this.scheduleProofSync(next);
        });

        const clearAllBtn = document.createElement('button');
        clearAllBtn.type = 'button';
        clearAllBtn.className = 'btn';
        clearAllBtn.textContent = t('proof.clearAll');
        clearAllBtn.addEventListener('click', () => {
          this.draftProofPaths = {};
          if (this.context) {
            this.renderBoardAndSide(this.context);
          }
          this.scheduleProofSync({});
        });

        clearRow.appendChild(clearColorBtn);
        clearRow.appendChild(clearAllBtn);

        const submitBtn = document.createElement('button');
        submitBtn.type = 'button';
        submitBtn.className = 'btn btn-primary btn-block';
        submitBtn.dataset.testid = 'submit-proof-btn';
        submitBtn.disabled = !validation.valid;
        submitBtn.textContent = t('proof.submitProof');
        submitBtn.addEventListener('click', () => {
          void this.handleSubmitProof();
        });

        const giveUpBtn = document.createElement('button');
        giveUpBtn.type = 'button';
        giveUpBtn.className = 'btn btn-danger btn-block';
        giveUpBtn.dataset.testid = 'give-up-proof-btn';
        giveUpBtn.textContent = t('proof.giveUpProof');
        giveUpBtn.addEventListener('click', () => {
          void this.roomService.forfeitCurrentProof();
        });

        actions.appendChild(clearRow);
        actions.appendChild(submitBtn);
        actions.appendChild(giveUpBtn);
        sidePanel.appendChild(actions);
      }
    }

    if (this.matchError) {
      const err = document.createElement('p');
      err.className = 'inline-error';
      err.textContent = this.matchError;
      sidePanel.appendChild(err);
    }

    // 4. Footer Room Info & Leave
    const footer = document.createElement('div');
    footer.className = 'room-footer-meta';

    const roomMeta = document.createElement('span');
    if (room.bot) {
      roomMeta.textContent = `${t('hud.botLevel')} ${t(`bot.difficulty.${room.bot.difficulty}`)}`;
    } else {
      roomMeta.innerHTML = `${t('hud.roomCode')} <span class="room-code-inline">${room.roomCode}</span>`;
    }

    const leaveBtn = document.createElement('button');
    leaveBtn.type = 'button';
    leaveBtn.className = 'topbar-link';
    leaveBtn.dataset.testid = 'leave-room-btn';
    leaveBtn.textContent = t('hud.leaveRoom');
    leaveBtn.addEventListener('click', () => {
      void this.roomService.leaveRoom();
    });

    footer.appendChild(roomMeta);
    footer.appendChild(leaveBtn);
    sidePanel.appendChild(footer);
  }

  private scheduleProofSync(paths: ProofPaths): void {
    if (this.syncDebounceHandle) {
      clearTimeout(this.syncDebounceHandle);
    }
    this.syncDebounceHandle = setTimeout(() => {
      void this.roomService.syncProofPaths(paths);
    }, 180);
  }

  private async handleCommitPlacements(placements: readonly PiecePlacement[]): Promise<void> {
    this.matchError = '';
    const result = await this.roomService.placeTurn(placements);
    if (!result.ok) {
      this.matchError = t('errors.invalidPlacement');
      if (this.context) {
        this.renderBoardAndSide(this.context);
      }
    }
  }

  private async handleCallImpossible(): Promise<void> {
    this.matchError = '';
    const result = await this.roomService.triggerCallImpossible();
    if (!result.ok) {
      this.matchError = t('errors.cannotCallImpossible');
      if (this.context) {
        this.renderBoardAndSide(this.context);
      }
    }
  }

  private formatProofIssue(issue: ProofValidationIssue): string {
    const slot = getColorSlotConfig(issue.colorId);
    const label = slot?.label ?? issue.colorId;
    if (issue.code === 'too_short') {
      return t('errors.proofDetailShort', {label, min: GAME_CONFIG.minProofPathLength});
    }
    if (issue.code === 'disconnected' || issue.code === 'missing_path') {
      return t('errors.proofDetailDisconnected', {label});
    }
    if (issue.code === 'diagonal_step') {
      return t('errors.proofDetailDiagonal');
    }
    return t('errors.proofDetailOverlap');
  }

  private async handleSubmitProof(): Promise<void> {
    this.matchError = '';
    const result = await this.roomService.submitProofSolution(this.draftProofPaths);
    if (!result.ok) {
      const firstIssue = result.validation?.issues[0];
      this.matchError = firstIssue
        ? t('errors.proofInvalid', {detail: this.formatProofIssue(firstIssue)})
        : t('errors.proofInvalid', {detail: ''});
      if (this.context) {
        this.renderBoardAndSide(this.context);
      }
    }
  }

  private renderModals(): void {
    this.modalRootEl.innerHTML = '';

    if (this.rulesModalOpen) {
      this.renderRulesModal();
      return;
    }

    const resultHidden = this.review !== null && !this.review.dialogOpen;
    if (this.context && this.context.room.game.phase === 'finished' && !resultHidden) {
      this.renderGameOverModal(this.context);
    }
  }

  private renderRulesModal(): void {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.addEventListener('click', (event: MouseEvent) => {
      if (event.target === backdrop) {
        this.rulesModalOpen = false;
        this.renderModals();
      }
    });

    const card = document.createElement('div');
    card.className = 'modal-card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');

    const title = document.createElement('h2');
    title.className = 'modal-title';
    title.textContent = t('modal.rulesTitle');

    const list = document.createElement('ol');
    list.className = 'modal-rules-list';

    const lines = [
      t('modal.rulesLine1', {
        turnSec: GAME_CONFIG.turnDurationSeconds,
        colors: GAME_CONFIG.playerColorCount,
      }),
      t('modal.rulesLine2'),
      t('modal.rulesLine3', {min: GAME_CONFIG.minProofPathLength}),
      t('modal.rulesLine4', {proofSec: GAME_CONFIG.proofDurationSeconds}),
    ];

    for (const line of lines) {
      const li = document.createElement('li');
      li.textContent = line;
      list.appendChild(li);
    }

    const actions = document.createElement('div');
    actions.className = 'modal-actions';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'btn btn-primary';
    closeBtn.textContent = t('modal.close');
    closeBtn.addEventListener('click', () => {
      this.rulesModalOpen = false;
      this.renderModals();
    });

    actions.appendChild(closeBtn);
    card.appendChild(title);
    card.appendChild(list);
    card.appendChild(actions);
    backdrop.appendChild(card);
    this.modalRootEl.appendChild(backdrop);
  }

  private renderGameOverModal(ctx: RoomContext): void {
    const {room, role} = ctx;
    const {game, rematchVotes} = room;
    const opponentRole = getOpponent(role);
    const isWinner = game.winner === role;
    const winnerName = game.winner ? this.resolvePlayerName(room, game.winner) : '';

    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.dataset.testid = 'game-over-modal';

    const card = document.createElement('div');
    card.className = 'modal-card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');

    const title = document.createElement('h2');
    title.className = 'modal-title';
    title.dataset.testid = 'game-over-title';
    title.textContent = isWinner ? t('modal.victoryTitle') : t('modal.defeatTitle');

    const body = document.createElement('p');
    body.className = 'modal-body';
    const reasonKeyMap: Record<string, string> = {
      proof_success: 'modal.reasonProofSuccess',
      proof_failed: 'modal.reasonProofFailed',
      proof_timeout: 'modal.reasonProofTimeout',
      turn_timeout: 'modal.reasonTurnTimeout',
      disconnect_timeout: 'modal.reasonDisconnectTimeout',
      concede: 'modal.reasonConcede',
    };
    const reasonText = game.winReason ? t(reasonKeyMap[game.winReason] ?? '') : '';
    body.textContent = `${t('modal.winnerLabel', {name: winnerName})} · ${reasonText}`;

    card.appendChild(title);
    card.appendChild(body);

    const myVote = rematchVotes[role];
    const oppVote = rematchVotes[opponentRole];

    // Next-match board selection dropdown (Random or specific preset)
    const selectGroup = document.createElement('div');
    selectGroup.className = 'modal-select-group';

    const categorySelect = document.createElement('select');
    categorySelect.id = 'rematch-category-select';
    categorySelect.className = 'input-field select-field';
    categorySelect.dataset.testid = 'rematch-category-select';
    categorySelect.disabled = oppVote === 'exit';
    for (const category of BOARD_CATEGORIES) {
      const opt = document.createElement('option');
      opt.value = category.id;
      opt.textContent = t(category.nameKey);
      categorySelect.appendChild(opt);
    }
    const currentCategory = getBoardCategoryForSelection(this.rematchBoardSelection);
    categorySelect.value = currentCategory.id;

    const categoryLabel = document.createElement('label');
    categoryLabel.className = 'field-label';
    categoryLabel.htmlFor = categorySelect.id;
    categoryLabel.textContent = t('modal.rematchCategoryLabel');

    const selectLabel = document.createElement('label');
    selectLabel.className = 'field-label board-detail-label';
    selectLabel.htmlFor = 'rematch-board-select';
    selectLabel.textContent = t('modal.rematchBoardLabel');

    // Detail dropdown is rebuilt whenever the category changes.
    let boardSelect = this.createDetailSelect(
      currentCategory,
      this.rematchBoardSelection,
      oppVote === 'exit',
    );
    const wireDetail = (select: HTMLSelectElement) => {
      select.id = 'rematch-board-select';
      select.dataset.testid = 'rematch-board-select';
      select.addEventListener('change', () => {
        this.rematchBoardSelection = select.value;
        void this.roomService.setRematchBoardSelection(select.value);
      });
    };
    wireDetail(boardSelect);

    categorySelect.addEventListener('change', () => {
      const category = BOARD_CATEGORIES.find((c) => c.id === categorySelect.value);
      if (!category) {
        return;
      }
      const next = this.createDetailSelect(category, '', oppVote === 'exit');
      wireDetail(next);
      boardSelect.replaceWith(next);
      boardSelect = next;
      this.rematchBoardSelection = next.value;
      void this.roomService.setRematchBoardSelection(next.value);
    });

    selectGroup.appendChild(categoryLabel);
    selectGroup.appendChild(categorySelect);
    selectGroup.appendChild(selectLabel);
    selectGroup.appendChild(boardSelect);
    card.appendChild(selectGroup);

    if (oppVote === 'exit') {
      const note = document.createElement('p');
      note.className = 'modal-status-note';
      note.textContent = t('modal.opponentLeft');
      card.appendChild(note);
    } else if (myVote === 'rematch') {
      const note = document.createElement('p');
      note.className = 'modal-status-note';
      note.textContent = t('modal.rematchWaiting');
      card.appendChild(note);
    } else if (oppVote === 'rematch') {
      const note = document.createElement('p');
      note.className = 'modal-status-note';
      note.textContent = t('modal.opponentWantsRematch');
      card.appendChild(note);
    }

    const actions = document.createElement('div');
    actions.className = 'modal-actions';

    const exitBtn = document.createElement('button');
    exitBtn.type = 'button';
    exitBtn.className = 'btn btn-ghost';
    exitBtn.dataset.testid = 'exit-lobby-btn';
    exitBtn.textContent = t('modal.exitButton');
    exitBtn.addEventListener('click', () => {
      void this.roomService.submitRematchVote('exit');
    });

    const rematchBtn = document.createElement('button');
    rematchBtn.type = 'button';
    rematchBtn.className = 'btn btn-primary';
    rematchBtn.dataset.testid = 'rematch-btn';
    rematchBtn.disabled = myVote === 'rematch' || oppVote === 'exit';
    rematchBtn.textContent =
      myVote === 'rematch' ? t('modal.rematchWaiting') : t('modal.rematchButton');
    rematchBtn.addEventListener('click', () => {
      void this.roomService.submitRematchVote('rematch', this.rematchBoardSelection);
    });

    if (this.review) {
      const solutionBtn = document.createElement('button');
      solutionBtn.type = 'button';
      solutionBtn.className = 'btn btn-ghost';
      solutionBtn.dataset.testid = 'view-solution-btn';
      solutionBtn.textContent = t('review.viewSolution');
      solutionBtn.addEventListener('click', () => this.setResultDialogOpen(false));
      actions.appendChild(solutionBtn);
    }
    actions.appendChild(exitBtn);
    actions.appendChild(rematchBtn);
    card.appendChild(actions);
    backdrop.appendChild(card);
    this.modalRootEl.appendChild(backdrop);
  }
}
