/**
 * Lightweight EWMA provider ranking and circuit-breaker state adapted from
 * Unknown2077/bitchord-flac-addon (GPL-3.0-only).
 * Local version is typed and intentionally in-memory; no paid bindings required.
 */
export type HealthKind = "search" | "stream";

interface SourceStat {
  ewmaMs: number;
  failures: number;
  streamFailures: number;
  samples: number;
  lastStatus: number;
  circuitUntil: number;
  lastUpdated: number;
}

export interface SourceHealthSnapshot extends SourceStat {
  source: string;
  circuitOpen: boolean;
  effectiveScoreMs: number;
}

const DEFAULT_EWMA_MS = 900;
const FAILURE_THRESHOLD = 3;
const CIRCUIT_COOLDOWN_MS = 60_000;
const RATE_LIMIT_COOLDOWN_MS = 20_000;

export class SourceHealthRegistry {
  private readonly stats = new Map<string, SourceStat>();

  private getOrCreate(source: string): SourceStat {
    let stat = this.stats.get(source);
    if (!stat) {
      stat = { ewmaMs: DEFAULT_EWMA_MS, failures: 0, streamFailures: 0, samples: 0, lastStatus: 0, circuitUntil: 0, lastUpdated: 0 };
      this.stats.set(source, stat);
    }
    return stat;
  }

  record(
    source: string,
    latencyMs: number,
    ok: boolean,
    status = 0,
    kind: HealthKind = "search",
    now = Date.now(),
  ): void {
    const stat = this.getOrCreate(source);
    const latency = Math.max(20, Math.min(15_000, Math.round(Number.isFinite(latencyMs) ? latencyMs : 0)));
    if (status) stat.lastStatus = status;

    if (ok) {
      stat.ewmaMs = stat.samples === 0
        ? Math.round(stat.ewmaMs * 0.4 + latency * 0.6)
        : Math.round(stat.ewmaMs * 0.65 + latency * 0.35);
      if (kind === "stream") {
        stat.failures = 0;
        stat.streamFailures = 0;
        stat.circuitUntil = 0;
      } else {
        stat.failures = Math.max(0, stat.failures - 1);
        if (stat.streamFailures < 2) stat.circuitUntil = 0;
      }
      stat.samples += 1;
    } else {
      stat.failures = Math.min(5, stat.failures + 1);
      if (kind === "stream") stat.streamFailures = Math.min(5, stat.streamFailures + 1);
      stat.ewmaMs = Math.min(15_000, Math.round(stat.ewmaMs * 0.7 + Math.max(latency, 4_000) * 0.3));
      if (stat.failures >= FAILURE_THRESHOLD || stat.streamFailures >= 2) {
        stat.circuitUntil = now + (status === 429 ? RATE_LIMIT_COOLDOWN_MS : CIRCUIT_COOLDOWN_MS);
      }
    }
    stat.lastUpdated = now;
  }

  isOpen(source: string, now = Date.now()): boolean {
    const stat = this.stats.get(source);
    if (!stat?.circuitUntil) return false;
    if (stat.circuitUntil <= now) {
      stat.circuitUntil = 0;
      stat.failures = Math.min(stat.failures, 1);
      stat.streamFailures = Math.min(stat.streamFailures, 1);
      return false;
    }
    return true;
  }

  snapshot(source?: string, now = Date.now()): SourceHealthSnapshot[] {
    const entries = source
      ? [[source, this.getOrCreate(source)] as const]
      : [...this.stats.entries()];
    return entries.map(([name, stat]) => {
      const circuitOpen = this.isOpen(name, now);
      const penalty = Math.min(12_000, stat.failures * 1_200 + stat.streamFailures * 2_400);
      return {
        source: name,
        ...stat,
        circuitOpen,
        effectiveScoreMs: stat.ewmaMs + penalty,
      };
    }).sort((a, b) => a.effectiveScoreMs - b.effectiveScoreMs);
  }
}
