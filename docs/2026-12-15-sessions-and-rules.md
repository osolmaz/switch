---
title: Composable parallel sessions and boolean rule evaluation
author: Onur Solmaz
date: 2026-12-15
---

# Composable parallel sessions and boolean rule evaluation

## TL;DR

switch core now provides two domain-agnostic primitives — `SessionContext` (with `SessionDomain`) for spawning parallel
or nested child sessions under a shared decider, concurrency limit, trace tree and replay store, and `evaluateRule` for
combining async yes-or-no checks with `all`, `any`, `not`, `if`/`then` and `atLeast`. The `rubric-judge` example uses
both to run item-scoped criteria in parallel and to grade optional structured sub-checks with arbitrary boolean rules,
per-check file/part scoping and optional unit-based chunking.

## Why

1. **Sequential bottlenecks in multi-part cases.** A case with many independent sub-tasks (for example, grading 25
   independent items one at a time) previously ran them in series inside a single state machine.
2. **Factoring complex decisions into atomic checks.** Single-pass decision models often blur multi-clause requirements
   into soft partial credit. Factoring a complex decision into atomic yes-or-no sub-checks and executing the boolean
   logic (`all`, `any`, `not`, `if`/`then`, `atLeast`) explicitly outside the model keeps each call narrow while leaving
   each sub-session free to explore its inputs or scan them in configurable chunks.
3. **Keeping core domain-agnostic.** Rather than inventing a special parent/child state-machine API or baking
   model-specific chunk sizes and prompt quirks into core, switch exposes one uniform `session.run(name, machine)`
   primitive and one tiny recursive `Rule` combinator.

## Core additions (`@osolmaz/switch`)

- **`SessionContext` and `SessionDomain` (`src/core/types.ts`, `src/core/session.ts`, `src/core/domain.ts`):**
  - `StateMachine.transition` receives an optional third argument `session?: SessionContext`.
  - `SessionDomain` allows a case that orchestrates child sessions to implement `run(folder, session)` directly without
    a dummy top-level state machine.
  - `createSemaphore` and `throttledDecider` enforce one shared concurrency cap across cases and nested child sessions.
- **CLI storage, usage totals and replay (`src/cli/layout.ts`, `src/cli/commands.ts`):**
  - Child sessions write `trace.jsonl`, `requests.jsonl` and `result.json` under `cases/<id>/sessions/<name>/`, nesting
    as `sessions/<a>/sessions/<b>/` at arbitrary depth.
  - `run.json` totals sum requests and token/cost usage across every `requests.jsonl` in each case folder and its nested
    `sessions/` tree without double counting.
  - `replayCase` passes the original case folder to the session host so recorded child sessions replay from their saved
    traces without calling the model.
- **Rule helper (`src/core/rule.ts`):**
  - `Rule`, `ruleSchema`, `ruleLeaves` and `evaluateRule(rule, check)`.
  - Memoizes leaf ids per evaluation, fans out `all`/`any`/`atLeast` in parallel, and evaluates `if`/`then` lazily so
    `then` is never called when `if` is false.

## Rubric judge additions (`examples/rubric-judge`)

- **Parallel item-scope grading (`src/checks.ts`, `src/setup.ts`):** `scope: "item"` runs each item in its own parallel
  child session instead of sequentially.
- **Optional item `checks` and `rule` (`src/case.ts`, `src/ingest/ingest.ts`, `src/checks.ts`):**
  - Each check uses switch's `instructions`/`yes`/`no` fields with optional `files` scoping (missing named files fail
    immediately with zero model calls) and optional `part` (`"text"`, `"comments"`, or `"formatting"`).
  - `ingest/docx.ts` stores extracted `comments` cleanly on ingested files so `part: "comments"` sees only comments.
- **Configurable reading strategy (`src/definition.ts`, `src/checks.ts`):**
  - Optional `chunking: { maxChars, overlapUnits? }` and `threshold` on judge files (omitted by default, keeping all
    existing judge hashes unchanged).
  - When `chunking` is set, text checks scan unit chunks in parallel and take the maximum probability across chunks;
    when omitted, text checks use the exploring judge loop over their scoped files.
