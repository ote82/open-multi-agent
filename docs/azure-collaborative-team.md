# Azure Collaborative Team

Setup and local fixture details live in [`docs/azure-e2e-setup.md`](./azure-e2e-setup.md).

This workflow is a separate example from `azure-export-team`.

Its goal is not just to query the export corpus, but to exercise the framework's multi-agent features more aggressively:

- explicit dependency-based task orchestration via `runTasks()`
- shared memory for cross-task evidence handoff
- inter-agent messaging through the team message bus
- source-aware custom Azure tools for export search, file reading, and image description
- preloaded retrieval artifacts in shared memory to steer specialists toward likely evidence snippets and give the final author raw source excerpts

## High-Level Flow

The pipeline is:

1. `workflow-planner`
2. `confluence-investigator`, `jira-investigator`, `calc-logic-investigator` in parallel
3. `evidence-curator` and `challenge-reviewer`
4. source-specific follow-up tasks for the three investigators
5. `answer-author`

This is intentionally multi-phase. In this framework, shared memory summaries and team messages become most useful when a later task can read what an earlier task wrote. A single fan-out plus single synthesis pass does not exploit that very well.

Before the task graph starts, the runner also preloads retrieval notes into shared memory. The `retrieval-engine/question-dossier` note contains:

- answer-style guidance inferred from the user question
- suggested literal search queries
- a small set of pre-fetched context snippets from the preferred sources

The runner also writes `retrieval-engine/final-raw-evidence-pack`. This is a compact pack of direct export snippets from the strongest candidate files. It uses a per-source quota when multiple sources are in scope, so Confluence, Jira, and calc-logic evidence do not crowd each other out. Candidate snippets are anchored on diverse high-scoring lines instead of only the closest repeated hit, which helps long exported files surface separate formulas, lists, and priority rules. It is injected directly into the `answer-author` task prompt, so the final writer can use raw evidence even if intermediate shared-memory summaries are incomplete or overly cautious.

## Agent Roles

### `workflow-planner`

- turns the user question into a concrete investigation plan
- writes the plan into shared memory
- broadcasts the plan to the whole team

### `confluence-investigator`

- researches Confluence pages and related attachments
- writes a detailed Confluence memo into shared memory
- sends targeted questions to other specialists when needed

### `jira-investigator`

- researches Jira issues, comments, and attachments
- writes a Jira memo into shared memory
- raises follow-up questions for teammates when Jira evidence is incomplete

### `calc-logic-investigator`

- researches the `calc_logic` export
- focuses on rules, transformations, and forecast logic
- writes a calc-logic memo into shared memory

### `evidence-curator`

- reads the specialist notes
- normalizes terminology and groups findings
- writes a cross-source evidence map into shared memory

### `challenge-reviewer`

- looks for contradictions, unsupported claims, and missing citations
- writes a challenge memo into shared memory
- sends direct messages to the specialists for targeted follow-up

### `answer-author`

- reads the directly injected raw evidence pack first
- then reads the evidence map, challenge memo, and follow-up notes
- optionally spot-checks source files
- writes the final user-facing answer with exact file paths

## Shared Memory Usage

The workflow uses two layers of memory:

- automatic task-result persistence from the framework
- explicit note writing via the `write_shared_note` custom tool

Typical shared-memory keys:

- `retrieval-engine/question-dossier`
- `retrieval-engine/final-raw-evidence-pack`
- `workflow-planner/research-plan`
- `confluence-investigator/phase1-confluence`
- `jira-investigator/phase1-jira`
- `calc-logic-investigator/phase1-calc-logic`
- `evidence-curator/evidence-map`
- `challenge-reviewer/challenge-memo`
- `*/resolution-*`

The framework also injects a summary of shared memory into downstream task prompts. The custom `list_shared_notes` and `read_shared_note` tools exist so agents can inspect the full note bodies, not just the summary.

For final-answer accuracy, raw export snippets have higher authority than shared-memory conclusions. If a note says evidence is missing but the raw evidence pack contains a direct source excerpt, the final author is instructed to use the raw excerpt or run a focused spot-check before rejecting the claim.

## Team Messaging

The workflow uses the team message bus through custom tools:

- `send_team_message`
- `broadcast_team_message`
- `read_team_messages`

Messages are useful for follow-up rounds. For example:

- a reviewer can ask the Jira specialist to verify a claim
- the planner can broadcast a search strategy
- a source specialist can ask another source specialist to confirm a term mapping

These messages are also injected into later task prompts by the framework.

## Export Tools

All source specialists use Azure-backed custom tools:

- `find_export_files`
- `search_export_text`
- `search_export_context`
- `read_export_file`
- `describe_export_image`

`search_export_context` is the high-signal retrieval tool for benchmark-like questions. Instead of only returning matched lines, it returns surrounding numbered line context so the agents can lift exact table names, formulas, module names, or process steps.

Image handling prefers sidecar markdown summaries when available, and only falls back to Azure vision analysis when needed.

## Why This Is Different From `azure-export-team`

`azure-export-team` is essentially:

- parallel source research
- one synthesis step

The collaborative workflow adds:

- a planning phase
- a curation phase
- an explicit challenge phase
- follow-up resolution rounds
- deliberate use of shared memory and team messaging

## Reliability Notes

The workflow is intentionally defensive because long agentic pipelines are non-deterministic:

- each task has retry settings so transient model failures do not immediately collapse the pipeline
- the follow-up resolution phase depends on the evidence map, not strictly on the reviewer succeeding
- if the main `answer-author` task still fails or produces no output, a fallback synthesis agent runs outside the task graph using the shared memory summary plus the available agent outputs
- the preloaded dossier reduces early retrieval drift by giving the team literal query suggestions and ready-to-read snippets before any agent starts searching
- the final raw evidence pack reduces information loss between specialists, curator, reviewer, and final answer author

This means the team can still return a grounded answer even when one intermediate task fails.

That makes it a better example when the goal is to showcase the framework itself, not only the export-search tools.
