
- source_plan: `_bmad-output/initiative-taleart/tickets/epic-scale-ready-app/tickets/story-postgresql-limiter-adapter-plan.md`
  summary: A fleet with TALEART_JOBS=off on every instance never purges ended limiter_counters rows, so the table grows with distinct keys.
  evidence: The expiry job runs only under the job runner; docs say so, nothing logs it at start. Settle by measuring growth or logging a warning when LIMITER_STORE=postgres and jobs are off.

- source_plan: `_bmad-output/initiative-taleart/tickets/epic-scale-ready-app/tickets/story-refactor-sweep-plan.md`
  summary: Proposed story "Docs search finds the generated variable and profile-fact rows"; verify: searching a variable name such as LIMITER_STORE opens the Variables page.
  evidence: Story 14.13 review: the generated env table and profile facts are bound text, which the search index builder drops (same limit as the performance page); it is new search behaviour, so not part of the sweep.
- source_plan: `_bmad-output/initiative-taleart/tickets/epic-scale-ready-app/tickets/story-refactor-sweep-plan.md`
  summary: Proposed story "Docs gate checks a published figure against its bench result"; verify: a profile fact whose value or profile differs from the bench result it cites fails the docs build.
  evidence: Story 14.13 review: the gate requires only that the bench run id exists; a stricter rule changes the gate's behaviour.
- source_plan: `_bmad-output/initiative-taleart/tickets/epic-scale-ready-app/tickets/story-refactor-sweep-plan.md`
  summary: Proposed story "Measure limiter_counters growth, then purge on the write path if it matters"; verify: a run with N distinct keys and no job leaves a bounded limiter_counters table.
  evidence: Same gap as the first entry of this file (story 14.9, marked unverified): the sweep only logs a warning on a jobs-off process; growth was never measured and a purge on write is new behaviour.
- source_plan: `_bmad-output/initiative-taleart/plan-docs-geo-aeo.md`
  summary: Check the home page's SoftwareApplication JSON-LD in the Rich Results Test after deploy and add `offers` (free, open source) only if it is required and true.
  evidence: Google may require offers or a rating for SoftwareApplication; review marked this unverified.
- source_plan: `_bmad-output/initiative-taleart/plan-docs-geo-aeo.md`
  summary: Make the AI-files specs check the shipped twins (prerendered path, headings, content) and tighten the dynamic-text threshold.
  evidence: Specs exercise only the template fallback; the built-output block checks file existence only.
