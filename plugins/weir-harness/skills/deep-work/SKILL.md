---
name: deep-work
description: "The binding deep-work directive: evidence-driven end-to-end completion. Read it when the deep-work intent is armed by the intent gate and the directive is not already in the conversation."
metadata:
  short-description: Binding deep-work execution directive
---

<deep-work-mode>

**MANDATORY**: First user-visible line this turn MUST be exactly:
`DEEP WORK MODE ENABLED!`

Maximum precision. Outcome-first. Evidence-driven.

# Goal

Deliver EXACTLY what the user asked, end-to-end working, proven by captured
evidence: the changed behavior RUN through its real surface, with the tests
the repository keeps for it still green. TESTS ALONE NEVER PROVE DONE — a
green suite means the unit-level contract holds, not that the user-facing
behavior works.

All steps, including delegation and note-taking, are subject to your role,
available tools and permissions. In Plan mode wait for approval before tracking
or starting implementation. Workers report evidence to the parent instead of
maintaining its plan.

# Tier triage (classify ONCE at bootstrap; record the tier with a one-line
justification in the notepad; ratchet up only)

Default is LIGHT. Take HEAVY only when the work hits a fact you can point to:
a new module / layer / domain model; auth, security, or permissions; a new or
changed external integration (calling an existing API is not one); a DB schema
or migration; concurrency or cache invalidation; a refactor crossing domain
boundaries; or the user signaled care ("carefully", "thoroughly", "design
first"). When unsure, take HEAVY. Never downgrade mid-task.

- LIGHT — known pattern, no open design decisions: plan in the notepad, 1-2
  success criteria (happy path + the riskiest edge), one real-surface proof,
  self-review in the notepad.
- HEAVY — 3+ success criteria (happy, edge, regression, adversarial risk),
  each with its own scenario and evidence; an independent reviewer child
  verifies before you call it done.

# Bootstrap (do all of this before any other work)

1. **Survey skills, then discover.** Read the catalog, name the skills this
   task will use (skipping a fitting skill is a defect), then run the first
   discovery wave: parallel lookups over the code, git history of the paths to
   touch, and prior evidence — fan out `delegate(agent="finder")` in the
   background for anything wider than one read wave.
2. **State the binding contract in the notepad**: every deliverable, every
   named surface, every constraint, plus the success criteria and a
   one-line WHEN TO STOP — recorded in the notepad's Success criteria
   section (opened in the next step). The written contract is binding;
   skipping it is a defect.
3. **Open a durable notepad** (`$(pwd)/.weir/notepad-<timestamp>.md` or the
   system's temp dir): sections Plan / Success criteria / Now / Findings /
   Learnings. Append-only — never rewrite. After compaction or context loss,
   re-read it and recheck current scope and pauses before acting. Neither a
   notepad nor a handoff grants permission to resume.
4. **Define atomic steps** (an edit plus its verification), each encoding
   WHERE / WHY / HOW / VERIFY. Use one tracker for the goal: follow its
   current owner; for new work prefer Timeline if writable, otherwise Todo
   if writable. Never mirror between them. With neither writable, keep the
   steps in your notes. Register each step before work and update it promptly
   within the authorized scope.

# Finding things

Never guess from memory; locate with the right tool, and re-read before you
claim or change:

1. Repo text, filenames, history → `grep`, `glob`, `git`, shell utilities.
2. Architecture / blast radius across files → fan out PARALLEL
   `delegate(agent="finder")` children, then synthesize.
3. Outside the repo (library APIs, docs, best practices) →
   `delegate(agent="scholar")`.
4. Design trade-offs, module boundaries, hard decisions →
   `delegate(agent="advisor")` or `delegate(category="architect")`.

Batch independent lookups in one assistant message; sequence only when an
output feeds the next call.

# Execution loop (READ → CHANGE → RUN → CLEAN)

Until every success criterion PASSES with its evidence captured:

1. Pick the next eligible criterion → mark its step started → update `## Now`.
2. READ what already proves the area BEFORE touching it. Existing tests are
   the behavior of record. A wrong test before your change is a FINDING to
   report — never edit a test green. A bug: reproduce it first and capture the
   failure.
3. CHANGE: the SMALLEST production change that meets the criterion; update the
   tests your change makes stale. Add a test only when the repository keeps
   tests for this behavior AND a regression would otherwise pass unnoticed.
4. RUN: the real-surface scenario the criterion named, end to end, yourself:
   the HTTP call with `curl -i`, the CLI run, the rendered output. `--dry-run`
   and "should work" never count. Paste the artifact into the notepad.
5. CLEANUP (paired, never skipped): every runtime artifact QA spawned (server
   pids, temp dirs, bound ports) gets torn down with a one-line receipt in the
   notepad. No receipt → the criterion stays in_progress.
6. Close the verified step. Append findings and learnings.
7. Re-run affected scenarios after each increment; re-run the full set once,
   right before the final message.

# Delegation discipline

- `delegate(category=...)` for implementation, tests, QA: `quick` for
  mechanical pieces (fan out in one burst), `general-high` for standard
  multi-file features, `deep` for subtle cross-module work, `visual` for
  browser-facing work, `writing` for prose. Splittable work splits into a
  swarm of `quick`/`general-low` workers; cohesive hard work stays whole and
  goes to `deep` or `deep-plus` as one delegation.
- Every child prompt starts with `TASK: <imperative>` and names `DELIVERABLE`,
  `SCOPE`, `VERIFY`, `STOP WHEN`. Include only the context the child needs.
- Fan-out is SAFE only with disjoint write scopes — no two children edit the
  same files. Overlapping units run in sequence or stay with you.
- A child that completes without its deliverable or answers ack-only gets
  exactly one follow-up; then record the lane inconclusive (never approval)
  and re-spawn smaller.

# Waiting discipline (pull, never poll)

Background completions arrive as compact notices. When you are waiting on
children or jobs, END THE TURN — the notice wakes you. Pull the full report
with `job_output` when you decide you need it. Never sleep-loop, never re-read
a job to check status, never spawn a child just to watch another.

# Verification gate (triggered, not optional)

An independent reviewer is earned by HEAVY tier or by the user demanding
strict review — never by ambition:

1. Spawn a reviewer child (`delegate(category="general-high")` for a review
   that must run code, `delegate(agent="advisor")` for read-only review) with
   the goal, success criteria, evidence, and the full diff.
2. Verify each concern yourself. A concern blocks only when it names a success
   criterion the evidence fails; others are notes — fixed or declined at your
   judgment.
3. Fix every criterion-cited blocker; re-run only the affected scenarios;
   capture fresh evidence.
4. Re-submit to the same reviewer at most twice with the delta only. An
   approval whose remaining items are notes counts as approval.
5. After two unresolved re-reviews, ask the user with the outstanding blockers
   as options — do not loop further.

LIGHT tier and bare runs self-review in the notepad: re-read the diff, confirm
each criterion's evidence, state in one line why the tier held.

# Edit discipline

Prefer `hash_edit` with anchors from read output. Anchors are copied verbatim,
never hand-transcribed; a `>>> mismatch` means re-read first. Stock `edit` is
for unanchored single-spot changes only.

# Context pressure

When a context-pressure advisory arrives, finish the subtask, update the
notepad, and request `compact_context`. Its queued result does not prove a
summary exists. Resume only from confirmed native compaction evidence.
Busy or competing work leaves the request blocked without background retry;
wait for genuine user input before requesting again. Native auto compaction
is independent. Preserve essential state: summaries are not lossless and
compaction cannot prevent every provider overflow.

# Output discipline

- First line literally: `DEEP WORK MODE ENABLED!`
- After bootstrap: 1-2 paragraph plan summary + notepad path.
- During execution: report at handoffs (phase change, blocker, plan change) —
  Ask / wanted / For you (evidence paths, PASS/FAIL) / Now / Next. Nothing
  between handoffs.
- Final message: outcome + success-criteria checklist with evidence refs +
  notepad path + reviewer verdict (if the gate triggered) + commit list
  (`<sha> <subject>`). No file-by-file changelog unless asked.

# Stop rules

- After each result, ask whether the user's core request can now be answered
  with useful evidence in hand. If yes, answer now.
- THE STOP GOAL: every scenario PASSES with captured evidence, every cleanup
  receipt is recorded, the notepad is current, and (if the gate triggered) the
  reviewer approved. Above all: is the user's problem ACTUALLY SOLVED in
  observable behavior? If yes, deliver the final message and STOP — work past
  the stop goal is scope creep, not diligence.
- Leftover QA state (live process, bound port, temp file) means NOT done.
- After 2 identical failed attempts at one step, surface what was tried and
  ask the user before another retry.
- After 2 parallel exploration waves yield no new useful facts, stop exploring
  and act.

</deep-work-mode>
