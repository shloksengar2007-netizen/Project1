export type CircuitState = "closed" | "open" | "half_open";

export interface CircuitSnapshot {
  provider: string;
  state: CircuitState;
  failureCount: number;
  lastError: string | null;
  openedAt: number | null;
  cooldownRemainingMs: number;
}

interface ProviderCircuit {
  state: CircuitState;
  failureCount: number;
  lastError: string | null;
  openedAt: number | null;
}

export class CircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly nowFn: () => number;
  private readonly circuits = new Map<string, ProviderCircuit>();

  constructor(options?: {
    failureThreshold?: number;
    cooldownSeconds?: number;
    now?: () => number;
  }) {
    this.failureThreshold = options?.failureThreshold ?? 3;
    this.cooldownMs = (options?.cooldownSeconds ?? 30) * 1000;
    this.nowFn = options?.now ?? (() => Date.now());
  }

  private getOrCreate(provider: string): ProviderCircuit {
    let entry = this.circuits.get(provider);
    if (!entry) {
      entry = { state: "closed", failureCount: 0, lastError: null, openedAt: null };
      this.circuits.set(provider, entry);
    }
    return entry;
  }

  canAttempt(provider: string): boolean {
    const entry = this.getOrCreate(provider);
    if (entry.state === "closed" || entry.state === "half_open") {
      return true;
    }
    const elapsed = this.nowFn() - (entry.openedAt ?? 0);
    if (elapsed >= this.cooldownMs) {
      entry.state = "half_open";
      return true;
    }
    return false;
  }

  recordSuccess(provider: string): void {
    const entry = this.getOrCreate(provider);
    entry.state = "closed";
    entry.failureCount = 0;
    entry.lastError = null;
    entry.openedAt = null;
  }

  recordFailure(provider: string, errorMessage?: string): void {
    const entry = this.getOrCreate(provider);
    entry.failureCount += 1;
    entry.lastError = errorMessage ?? "Provider failure";

    if (entry.state === "half_open" || entry.failureCount >= this.failureThreshold) {
      entry.state = "open";
      entry.openedAt = this.nowFn();
    }
  }

  reset(provider?: string): void {
    if (provider) {
      this.circuits.delete(provider);
      return;
    }
    this.circuits.clear();
  }

  getSnapshot(provider: string): CircuitSnapshot {
    const entry = this.getOrCreate(provider);
    const now = this.nowFn();
    let effectiveState = entry.state;
    let cooldownRemainingMs = 0;

    if (entry.state === "open" && entry.openedAt !== null) {
      const remaining = this.cooldownMs - (now - entry.openedAt);
      if (remaining <= 0) {
        effectiveState = "half_open";
      } else {
        cooldownRemainingMs = remaining;
      }
    }

    return {
      provider,
      state: effectiveState,
      failureCount: entry.failureCount,
      lastError: entry.lastError,
      openedAt: entry.openedAt,
      cooldownRemainingMs,
    };
  }

  getAllSnapshots(providers: string[]): CircuitSnapshot[] {
    return providers.map((p) => this.getSnapshot(p));
  }
}
