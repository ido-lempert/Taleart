
- source_plan: `_bmad-output/initiative-taleart/tickets/epic-scale-ready-app/tickets/story-postgresql-limiter-adapter-plan.md`
  summary: A fleet with TALEART_JOBS=off on every instance never purges ended limiter_counters rows, so the table grows with distinct keys.
  evidence: The expiry job runs only under the job runner; docs say so, nothing logs it at start. Settle by measuring growth or logging a warning when LIMITER_STORE=postgres and jobs are off.
