# WB2-112 completion report: security findings (3 December 2026)

Written for: reviewers and the release owner.

**Is the task complete? No.** One medium finding awaits a decision, part of another is open, the dependency audit does not pass, deployed infrastructure was not inspected and there has been no external penetration test.

| Item | |
|---|---|
| 1. Acceptance criteria | Review against PRD §8 (SEC-1 to SEC-11) with an automated route scan; fix all high and critical findings |
| 2. Already implemented (#343) | 3 high, 3 medium, 3 low fixed; scan; 3 medium open |
| 3. New changes | M5: old runs need `enrichment.run`. M6: in-flight imports leave out erased people. M4: decision paper. Dependency audit and configuration review |
| 4. Files | `routes/legacy-workbook-read-only.ts`, `services/ai-workspace-tools.service.ts`, `workbook-import-erasure.ts` (new), `workbook-import-runner.ts`, `workbook-crm-runner.ts`, `workbook-imports.service.ts`, `workbook-import-plan.ts`, two test files, `docs/security/*` |
| 5. Tests run | The four new tests fail on unchanged `develop` and pass here; imports, CRM, Sheets, archive, security, permission and tenant-isolation suites (1,250 tests); full suite in the commit hook, which includes the route scan |
| 7. External dependencies | Product owner (M4, M5 approval); an external tester and authorisation; cloud access for a deployed review; owners for dependency upgrades |
| 8. Blockers | M4; "Delete person" during an import; dependency advisories; penetration test; deployed infrastructure |
| 9. Complete? | **No** |

## 6. Findings, remediation, evidence
| Id | Severity | Remediation | Evidence | State |
|---|---|---|---|---|
| F1–F3 | High | #343 | findings suite | fixed |
| M1–M3 | Medium | #343 (M2's object versions: WB2-090 follow-up) | findings, exports suites | fixed; M2 depends on that follow-up |
| M4 | Medium | decision needed | scope paper | open |
| M5 | Medium | `enrichment.run` on credit-spending old actions | new test; fails before | fixed, needs approval |
| M6 | Medium | screen each chunk against erasures since confirmation; erased lines are reported without their content | three new tests incl. failure and retry | fixed for erasure requests; "Delete person" open |
| L1–L3 | Low | #343 | findings suite | fixed |

**M5 effect:** members can still read and edit old workbooks and pause a run, but can no longer start, resume or re-run one, directly or through the assistant. The old screen still shows those buttons to them and will answer with a permission error.

Old workbook data, run records and exports under erasure are covered by #343 and the separate WB2-090 and WB2-100 follow-ups, not by this change.
