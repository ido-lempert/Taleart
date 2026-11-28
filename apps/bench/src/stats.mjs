// The numbers of a step: percentiles from every response time (autocannon's own histogram has no p95).

/** The nearest-rank percentile of a list of numbers (0 for an empty list). */
export function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1];
}

/** One decimal. */
export const round1 = (value) => Math.round(value * 10) / 10;

/**
 * A step passes when its p95 is at or under the target, no request failed, and the rate was kept (within 10% of
 * the target: a server that cannot keep up serves less than it is asked for).
 */
export function stepPassed({ p95Ms, failures, requestsPerSecond, targetRequestsPerSecond }, targetP95Ms) {
  return p95Ms <= targetP95Ms && failures === 0 && requestsPerSecond >= 0.9 * targetRequestsPerSecond;
}

/** The result of a list of steps in rising rate order: the best passing step and why the run stopped. */
export function summarize(steps, floorRequestsPerSecond) {
  const passing = steps.filter((step) => step.passed);
  const best = passing.at(-1);
  const last = steps.at(-1);
  const stoppedBy = last.passed ? 'ceiling' : last.failures > 0 ? 'failures' : 'p95';
  return {
    requestsPerSecondAtP95: best ? best.requestsPerSecond : 0,
    p95Ms: best ? best.p95Ms : last.p95Ms,
    meetsFloor: best ? best.requestsPerSecond >= floorRequestsPerSecond : false,
    stoppedBy,
  };
}
