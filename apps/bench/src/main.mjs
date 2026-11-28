// `nx run bench:bench`: runs the fixed scenario against its own `_bench` database, or (BENCH_TARGET_URL) against a running
// API, and writes the result file
// (default dist/bench/result.json; BENCH_RESULT_FILE changes it). See deploy/contract/env-contract.json for BENCH_*.
import { readConfig } from './config.mjs';
import { runBench, runTarget } from './run.mjs';

try {
  const config = readConfig();
  const result = await (config.mode === 'target' ? runTarget(config) : runBench(config));
  console.error(
    `Run ${result.runId}: ${result.result.requestsPerSecondAtP95} requests/s at p95 <= ${result.target.p95Ms} ms ` +
      `(${result.result.meetsFloor ? 'meets' : 'below'} the ${result.target.floorRequestsPerSecond}/s floor). Result: ${config.resultFile}`,
  );
  process.exit(0);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
