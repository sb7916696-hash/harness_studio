/**
 * Reliability as a tie-breaker ONLY. The deterministic policy (tier fit, benchmark priors, windows,
 * rests, spread) decides the order by its own score; this only reorders candidates whose policy
 * scores are equal, and never moves one across a differently-scored neighbour.
 */
export function tieBreakByReliability<T>(sorted: T[], scoreOf: (t: T) => number, reliabilityOf: (t: T) => number | undefined, epsilon = 1e-9): T[] {
  const out: T[] = [];
  let i = 0;
  while (i < sorted.length) {
    let j = i + 1;
    while (j < sorted.length && Math.abs(scoreOf(sorted[j]!) - scoreOf(sorted[i]!)) <= epsilon) j++;
    const group = sorted.slice(i, j);
    // Array.prototype.sort is stable: equal or missing reliability keeps the policy's order.
    if (group.length > 1) group.sort((a, b) => (reliabilityOf(b) ?? 0.5) - (reliabilityOf(a) ?? 0.5));
    out.push(...group);
    i = j;
  }
  return out;
}
