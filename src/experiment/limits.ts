import type { ExperimentManifest } from './manifest.js';

export interface UsageObservation {
  readonly value: number;
  readonly source: string;
  readonly observedAt: string;
  readonly enforcement: 'hard' | 'between-calls' | 'manual';
}

export interface UsageBudgetStatus {
  readonly limit: number;
  readonly observed: number;
  readonly remaining: number;
  readonly exhausted: boolean;
  readonly overshoot: number;
  readonly hardEnforced: boolean;
  readonly source: string;
  readonly observedAt: string;
}

/** Interpret measured usage without claiming an enforcement level the provider lacks. */
export function assessUsage(
  manifest: ExperimentManifest,
  observation: UsageObservation,
): UsageBudgetStatus {
  if (
    !Number.isFinite(observation.value) ||
    observation.value < 0 ||
    observation.source.trim().length === 0 ||
    !Number.isFinite(Date.parse(observation.observedAt))
  ) {
    throw new Error('Invalid usage observation');
  }
  const limit = manifest.limits.usage.maximum;
  return Object.freeze({
    limit,
    observed: observation.value,
    remaining: Math.max(0, limit - observation.value),
    exhausted: observation.value >= limit,
    overshoot: Math.max(0, observation.value - limit),
    hardEnforced: observation.enforcement === 'hard',
    source: observation.source,
    observedAt: observation.observedAt,
  });
}

/** Use a monotonic clock for elapsed-time checks; wall-clock jumps are irrelevant. */
export function elapsedLimitReached(
  startedAtMonotonicMs: number,
  nowMonotonicMs: number,
  manifest: ExperimentManifest,
): boolean {
  if (
    !Number.isFinite(startedAtMonotonicMs) ||
    !Number.isFinite(nowMonotonicMs) ||
    nowMonotonicMs < startedAtMonotonicMs
  ) {
    throw new Error('Invalid monotonic clock reading');
  }
  return nowMonotonicMs - startedAtMonotonicMs >= manifest.limits.wallClockMs;
}
