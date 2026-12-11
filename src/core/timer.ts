export interface TimerTick {
  readonly remainingMs: number;
  readonly remainingSeconds: number;
  readonly expired: boolean;
}

export interface TimerScheduler {
  setInterval: (callback: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (handle: ReturnType<typeof setInterval>) => void;
}

const DEFAULT_SCHEDULER: TimerScheduler = {
  setInterval: (cb, ms) => setInterval(cb, ms),
  clearInterval: (handle) => clearInterval(handle),
};

export function computeRemainingMs(
  phaseStartedAtMs: number,
  durationSeconds: number,
  nowMs: number,
): number {
  const deadline = phaseStartedAtMs + durationSeconds * 1000;
  return Math.max(0, deadline - nowMs);
}

export function computeRemainingSeconds(
  phaseStartedAtMs: number,
  durationSeconds: number,
  nowMs: number,
): number {
  const remainingMs = computeRemainingMs(phaseStartedAtMs, durationSeconds, nowMs);
  return Math.ceil(remainingMs / 1000);
}

export function formatCountdown(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export class DeterministicTimer {
  private handle: ReturnType<typeof setInterval> | null = null;
  private startedAtMs = 0;
  private durationSeconds = 0;
  private active = false;
  private hasEmittedExpiry = false;

  constructor(
    private readonly nowProvider: () => number = () => Date.now(),
    private readonly scheduler: TimerScheduler = DEFAULT_SCHEDULER,
    private readonly intervalMs: number = 250,
  ) {}

  public sync(
    startedAtMs: number,
    durationSeconds: number,
    onTick: (tick: TimerTick) => void,
    onExpire?: () => void,
  ): void {
    this.stop();
    this.startedAtMs = startedAtMs;
    this.durationSeconds = durationSeconds;
    this.active = true;
    this.hasEmittedExpiry = false;

    const evaluate = (): void => {
      if (!this.active) {
        return;
      }
      const now = this.nowProvider();
      const remainingMs = computeRemainingMs(this.startedAtMs, this.durationSeconds, now);
      const remainingSeconds = Math.ceil(remainingMs / 1000);
      const expired = remainingMs <= 0;

      onTick({remainingMs, remainingSeconds, expired});

      if (expired && !this.hasEmittedExpiry) {
        this.hasEmittedExpiry = true;
        this.stop();
        onExpire?.();
      }
    };

    evaluate();
    if (this.active) {
      this.handle = this.scheduler.setInterval(evaluate, this.intervalMs);
    }
  }

  public stop(): void {
    this.active = false;
    if (this.handle !== null) {
      this.scheduler.clearInterval(this.handle);
      this.handle = null;
    }
  }
}
