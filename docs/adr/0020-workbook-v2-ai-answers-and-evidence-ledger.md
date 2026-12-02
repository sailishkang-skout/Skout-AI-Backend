# ADR 0020: Where Workbooks V2 AI answers are recorded

## Status
**Proposed — needs an architecture reviewer. No sign-off has been given.** This is an open blocker for WB2-060. Author: open (raised by PR #336, §1 architecture gate).

Reviewer: ____________  Decision (A / B / C): ____  Date: ________

## Context
The §1 architecture gate asks whether a feature forks state the canonical entities already model.

- Workbooks V2 stores an AI answer in the workbook cell: `workbook_cells.value`, `verification` (`web_research` or `model_only`), `details` (`sources`, `citations`), and server-only `internal_provenance` (model, researched, time, prompt).
- Nothing is written to `evidence_ledger`.
- The earlier workbooks' `ai_research` column did pin each answer as a claim (`pinAiClaim`, source `workbook_ai_research`) against a **prospect**.
- A V2 row need not be a prospect: CSV and pasted rows have no `prospect_id`, so there is no canonical entity to pin most answers to.
- An answer is free text a user asked for with their own prompt; it is not validated as a fact about an entity.

## Options
- **A. Cells only (what is built).** No change. Cost: AI claims made in workbooks are invisible to anything that reads the ledger, and have its history only through the cell change log.
- **B. Also pin claims for rows that are prospects**, researched answers only, with `source_url` from the citations. Needs the reviewer to fix: entity and attribute naming for a user-named column, authority and validation values, what a re-run or cell edit does to the earlier claim, and erasure.
- **C. Pin on explicit promotion**: a person marks an answer as a fact about a record, and only then is it written.

## Decision
Not made. The data model and write path are unchanged until a reviewer picks one. If B or C is chosen, implement it only after the points listed under it are agreed.

## Consequences while open
- WB2-060 cannot be recorded as passing the architecture gate.
- Research sources live with the cell and are removed with it.
