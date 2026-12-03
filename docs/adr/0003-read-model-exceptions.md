# ADR 0003: Documented read-model exceptions (§5, §7.1)

## Status
Accepted — Wave 1 of the Enterprise Completion Plan's "next 10" batch.

## Context
§7.1 (Recommended domain boundaries) prohibits shared-database access across domain ownership
except for "documented transitional read models," and requires cross-domain changes to travel
through versioned events/APIs otherwise. §5 (Canonical operating model) restates the same
requirement specifically for apps/api reading apps/crm-owned tables, and offers the same two
completion paths: (a) a documented, versioned read-model exception, or (b) a real internal API
call through apps/crm.

The vision doc names one confirmed instance: `apps/api/src/services/cro-summary.service.ts`
directly querying `companies`/`contacts`/`deals`/`activities`/`tasks`, with its own code comment
already acknowledging this as a deliberate Phase-1 shortcut. Both §5 and §7.1 also ask for an
audit of the rest of the codebase for the same pattern.

## Decision
Option (a) — documented exception — for all confirmed instances in this pass, not option (b).
Rewriting nine call sites to go through a real internal HTTP API into apps/crm is a materially
larger, higher-risk change (added latency on synchronous paths, new failure modes, a new internal
auth story between services) than is appropriate to take on inside this batch, and several of
these call sites (BullMQ workers, the CRO Copilot chat tool) are latency- or transaction-sensitive
in ways an HTTP round-trip would directly hurt. Formalizing the exception is the honest, low-risk
completion path the doc itself allows, and satisfies its own stated criterion: "One known,
self-documented violation; formalizing or fixing it closes this section's gap almost entirely."

`cro-summary.service.ts` received the full formal exception comment block (owning service, tables
named, reason, review trigger) since the vision doc names it explicitly.

## Audit: confirmed instances (beyond the one the vision doc names)
Found via `grep` for direct `.from()`/`.insert()`/`.update()` calls against apps/crm-owned tables
(`companies`, `contacts`, `deals`, `activities`, `tasks`, `pipelines`, `pipelineStages`,
`meetings`) inside `apps/api/src`, filtered to real query-level usage (not incidental word
matches). All read AND write directly against these tables from apps/api — a wider blast radius
than the read-only `cro-summary.service.ts` case.

| File | Tables touched | Read/write |
|---|---|---|
| `apps/api/src/services/cro-summary.service.ts` | companies, contacts, deals, activities, tasks | read |
| `apps/api/src/workers/sequence-enrollment.worker.ts` | tasks, contacts | read + write |
| `apps/api/src/workers/reminder-sweep.worker.ts` | tasks | read |
| `apps/api/src/routes/ai.routes.ts` | tasks, contacts | read + write |
| `apps/api/src/routes/call.routes.ts` | contacts, companies, activities, tasks | read + write |
| `apps/api/src/services/tam.service.ts` | deals | read |
| `apps/api/src/services/next-best-action.service.ts` | contacts, deals, companies, activities, tasks | read |
| `apps/api/src/services/reply-tag-actions.service.ts` | tasks | write |
| `apps/api/src/services/enrichment-autofill.service.ts` | contacts, companies | read + write (contact read may use `/internal/v1`) |

## Wave 2 additions (2026-08-26)

| File | Tables touched | Read/write |
|---|---|---|
| `apps/api/src/services/identity-merge-apply.service.ts` | companies, contacts, deals | read + write |
| `apps/api/src/services/crm-hubspot-native-sync.service.ts` | contacts, companies | read + write |
| `apps/api/src/workers/identity-merge-discovery.worker.ts` | companies, contacts | read |

Internal CRM HTTP surface shipped (`docs/api-crm-internal-contract.md`). Enrichment autofill is the proof read path; remaining rows stay documented exceptions until migrated.

## Update (Task 17 — Enterprise Completion Plan "close everything" pass)
All 9 confirmed instances now carry the formal exception comment block at their top (matching
the shape `cro-summary.service.ts` already had), stating tables touched, owning service, reason,
and review trigger.

## Wave 2 status (2026-08-26)
Internal API + one proof read path shipped. Full migration of BullMQ/transactional writers to HTTP
remains deferred (latency/tx risk). Remaining rows keep exception comments.

## Wave 3 additions (2026-09-04)

| File | Tables touched | Read/write |
|---|---|---|
| `apps/api/src/workers/retention-signals-sweep.worker.ts` | companies, deals, contacts, activities, meetings | read |

Same rationale as `reminder-sweep.worker.ts`/`risk-decay-sweep.worker.ts`: a periodic BullMQ sweep
(§8.12 CRM Intelligence retention signals, SS-02) — HTTP round trips per workspace per sweep tick
would add latency/failure modes for a read-only scan. Carries the formal exception comment block
at its top, matching this ADR's template.

## COPS-02 additions (2026-10-07)

| File | Tables touched | Read/write |
|---|---|---|
| `apps/api/src/routes/account-360.routes.ts` | companies, contacts, deals, tasks, activities, pipeline_stages | read + write |
| `apps/api/src/routes/cops-crm-objects.routes.ts` | companies, contacts, deals, tasks | read |
| `apps/api/src/services/cops-account-relationships.service.ts` | companies | read |
| `apps/api/src/services/cops-timeline.service.ts` | deals | read |

Customer 360 needs one-request loading with an asserted query count, and stage moves, bulk
reassignment and merges must write the CRM row, lifecycle state, audit row and outbox event in one
transaction. The other three are workspace-ownership checks and an account lookup inside the event
consumer. Each file carries the formal exception comment block.


## COPS-03 additions (2026-10-07)

| File | Tables touched | Read/write |
|---|---|---|
| `apps/api/src/services/cops-commercial.service.ts` | deals | read; write of `deals.deal_type` only |
| `apps/api/src/services/cops-gate.service.ts` | deals | write of `deals.deal_type` only (gate policy change) |
| `apps/api/src/routes/cops-commercial.routes.ts` | deals, companies | read (Commercial Desk lists, payment webhook account) |

Proposals, contracts, payment requests and the provisioning gate are written in one transaction
with the opportunity ownership check, the audit row and the outbox event. Each file carries the
formal exception comment block. The COPS-03 tables themselves (proposals, contracts,
payment_requests, commercial gate tables) are owned by apps/api.

## COPS-04 additions (2026-10-07)

| File | Tables touched | Read/write |
|---|---|---|
| `apps/api/src/services/cops-provisioning.service.ts` | companies, deals | read (account lock, opportunity ownership) |
| `apps/api/src/services/cops-credits.service.ts` | deals | read (account of a paid payment request) |
| `apps/api/src/routes/account-360.routes.ts` | cops_provisionings | read (header plan / trial) |

Each provisioning step writes the new workspace, invite, entitlements or ledger row in the same
transaction as its saga status, audit row and outbox event, so a step is all-or-nothing. An HTTP call
into apps/crm cannot take part in that transaction. The saga, wallet and ledger tables are owned by
apps/api and packages/db.

## COPS-05 additions (2026-10-08)

| File | Tables touched | Read/write |
|---|---|---|
| `apps/api/src/services/cops-onboarding.service.ts` | contacts, companies | read (recipient); row lock on the account |
| `apps/api/src/services/cops-follow-up.service.ts` | contacts, companies, tasks | read (prospect link, owner); write of the enrollment task |
| `apps/api/src/services/cops-onboarding-signals.service.ts` | companies, deals, meetings, tasks | read (owner, lost opportunities, booked meetings); write of playbook and handoff tasks |
| `apps/api/src/services/cops-follow-up-timeline.ts` | activities | write (follow-up step and stop entries with ActivityRecorded) |
| `apps/api/src/services/cops-follow-up-queue.service.ts` | companies, contacts, deals, tasks, activities | read (rep queue rows, owner, last touch) |
| `apps/api/src/services/cops-follow-up-actions.service.ts` | companies, contacts, activities, tasks, meetings | read; write of the one-click action and its activity |
| `apps/api/src/services/cops-activation.service.ts` | companies | read (employee_count for the segment) |

The onboarding email's recipient check, first-send check and send row are written in one transaction
with the account lock. The file carries the formal exception comment block. The COPS-05 tables
(onboarding email sends, follow-ups, activation templates, instances, milestones, signals) are owned by apps/api.

## COPS-06 additions (2026-10-09)

`apps/api/src/services/cops-tickets.service.ts` reads `companies`, `contacts` and `deals` (owned by apps/crm).
A ticket, its links, its CRM summary and its event commit in one transaction with the account lock. The
customer context reads names only, never commercial values. The file carries the formal exception comment
block. The COPS-06 tables (engineering tickets, comments, status history, account summaries) are owned by apps/api.

## COPS-08 additions (2026-10-13)

| File | Tables | Access |
|---|---|---|
| `apps/api/src/services/cops-renewals.service.ts` | deals, pipeline_stages | read of the original opportunity and the first stage of its pipeline; **insert** of one renewal opportunity per subscription term |
| `apps/api/src/services/cops-account-fields.service.ts` | companies | read only: the account belongs to the workspace before its region, segment and legal entity (custom field values) are written |

This is the first COPS exception that inserts into an apps/crm-owned table. The ticket requires
exactly one renewal opportunity per term. That holds only when the opportunity, the mark on the
subscription and the `RenewalOpened` event are written in one transaction under the subscription's
row lock; an HTTP call into apps/crm cannot join that transaction, and a retry after a lost response
would create a second opportunity. The inserted row uses the same columns apps/crm's own create
uses. It does not write apps/crm's audit row or `OpportunityQualified`; it writes a COPS audit row
and `RenewalOpened` instead. Revisit when apps/crm's internal API offers an idempotent create.

## COPS-09 additions (2026-10-16)

| File | Tables | Access |
|---|---|---|
| `apps/api/src/services/crm-conflict.service.ts` | contacts, deals | **update** of one field of one record when an admin resolves a CRM sync conflict with the provider's or a custom value |
| `apps/api/src/services/crm-hubspot-native-sync.service.ts` | contacts, companies, deals, pipelines, pipeline_stages | the ADI-10 inbound sync (read + write of pulled records); now also reads pipelines and stages for the stage a new deal starts in |
| `apps/api/src/services/crm-stage-map.service.ts` | pipelines, pipeline_stages | read only: the HubSpot to Skout stage map is validated against, and picks from, the workspace's stages |

A resolution writes the chosen value, closes the conflict (only if it is still pending) and writes the
audit row in one transaction, so a second resolve cannot apply a second value. The field must be a
column the CRM sync owns (`CRM_SYNC_OWNED_FIELDS`) and the value must fit the column's type, or the
resolution is refused with 422 and nothing changes. The inbound HubSpot sync in
`crm-hubspot-native-sync.service.ts` (listed above) now also reads `deals.company_id` and
`contacts.company_id` to apply the ADR 0014 account scope. The COPS-09 table (`crm_conflicts`) is owned
by apps/api.

## COPS-10 additions (2026-10-19)

| File | Tables | Access |
|---|---|---|
| `apps/api/src/routes/automation.routes.ts` | companies, contacts, deals | read only, by id: a workflow run's subject (account, contact or deal) must belong to the caller's workspace |
| `apps/api/src/routes/automation.routes.permissions.test.ts` | companies, workspaces | test fixtures: an account in the workspace and one in another |
| `apps/api/src/services/automation-nodes/action-create-task.node.ts` | tasks, companies | **insert** of one task for the run's account (the workflow "create task" action, the same insert COPS-05 playbooks make); reads the account owner |
| `apps/api/src/services/automation-nodes/action-update-fields.node.ts` | contacts, deals | **update** of CRM-sync-owned fields of one record (the workflow "update allowed fields" action), with the COPS-09 conflict-resolution allowlist and type checks |

## COPS-11 additions (2026-10-20)

| File | Tables | Access |
|---|---|---|
| `apps/api/src/services/cops-health.service.ts` | companies, contacts, activities | reads the account's contacts and activity for the relationship factors; **update** of the account's health fields (health_score, health_state, renewal_risk, health_computed_at), the Bible's Success fields |
| `apps/api/src/services/cops-playbooks.service.ts` | activities | **insert** of one activity when a success playbook run starts, completes or is cancelled, so it shows on the account timeline (COPS-02 contract) |
| `apps/api/src/services/cops-success-overview.service.ts` | companies, tasks | read only: the Customer Success screen lists accounts by health with each one's next open task |
| `apps/api/src/routes/cops-success.routes.ts` | companies | read; **update** of `csm_id` when an admin sets the account's CSM (audited) |
| `apps/api/src/routes/cops-success.routes.test.ts` | companies, users, workspace_members | test fixtures |

## COPS-12 additions (2026-10-21)

| File | Tables | Access |
|---|---|---|
| `apps/api/src/services/cops-incidents.service.ts` | companies | read only: the names of the accounts whose tickets are linked to an incident (affected customers) |

## COPS-13 additions (2026-10-21)

| File | Tables | Access |
|---|---|---|
| `apps/api/src/services/cops-dashboards.service.ts` | companies, deals, tasks, contacts | read only: each KPI and its drill-through are one query over the account filters (segment, owner, geography), so the headline and the drill-through cannot disagree |
| `apps/api/src/services/cops-funnel.service.ts` | companies, deals | read only: maps outbox events to accounts for the funnel cohorts and applies the account filters |
| `apps/api/src/services/cops-dashboards.db.test.ts` | companies, deals, pipelines, pipeline_stages, users | test fixtures |
| `apps/api/src/services/cops-recommendations.service.ts` | companies, tasks, activities | reads the account for the recommendation context; **insert** of one task when a recommendation is approved, and one activity per decision for the timeline |
| `apps/api/src/services/cops-recommendations.db.test.ts`, `apps/api/src/routes/cops-recommendations.routes.test.ts` | companies, deals, pipelines, pipeline_stages, users | test fixtures |

## COPS-14 additions (2026-10-22)

| File | Tables | Access |
|---|---|---|
| `apps/api/src/services/cops-data-scope.service.ts` | companies | read only: `owner_id` and `csm_id`, to check before every account route whether a member limited to their own accounts may see it |
| `apps/api/src/services/cops-roles.db.test.ts`, `apps/api/src/routes/cops-data-scope.routes.test.ts` | companies | test fixtures |
| `apps/api/src/services/prospect-resolver.service.ts` | contacts, companies | read only: resolve a workspace-scoped CRM contact to sequence recipient and merge fields; revisit when apps/crm's internal API exposes contact lookup for sequence resolution |

## COPS-14 additions (2026-11-03)

| File | Tables | Access |
| --- | --- | --- |
| `apps/api/src/services/cops-churn.service.ts` | companies | read only: lists the accounts the health sweep scored, to rank churn risk |
| `apps/api/src/services/cops-benchmarks.service.ts` | companies | read only: compares an account's health with its workspace peers (hidden below 5 peers) |

## COPS commercial email additions (2026-11-05)

| File | Tables | Access |
| --- | --- | --- |
| `apps/api/src/services/cops-commercial-email.service.ts` | contacts, deals | read only: name, email and account of the contacts a proposal or payment link is emailed to; the deal's account, so a payment link only goes to that account's contacts |

## Billing ticket additions (2026-11-12)

| File | Tables | Access |
| --- | --- | --- |
| `apps/api/src/services/cops-billing-tickets.service.ts` | companies, deals, activities | read: the customer's name, and that a payment's deal belongs to the customer the refund ticket is raised on; insert: one `activities` timeline row per ticket step (raised, done, declined) |

## Work tracker additions (2026-11-15)

| File | Tables | Access |
| --- | --- | --- |
| `apps/api/src/routes/cops-task-tracker.routes.ts` | companies | read only: the name of the customer an issue is linked to, shown on boards and lists |

### Subscription auto-start additions (2026-11-17)

- `apps/api/src/services/cops-subscriptions.service.ts`: reads `deals` and `pipeline_stages`, and sets a deal to won, when a paid proposal starts its subscription (`startSubscriptionOnProposalPayment` / `markDealWonOnPayment`). Done in the payment webhook's transaction so payment, subscription and deal stay consistent. Review when apps/crm exposes a "mark deal won" API.

## WB2-027 additions (2026-11-27)

| File | Tables | Access |
| --- | --- | --- |
| `apps/api/src/services/cops-can-contact.ts` | contacts | read only: `findOptedOut` follows a workbook row's prospect, address or LinkedIn identity to the CRM contact, to know whether that person opted out |
| `apps/api/src/services/workbook-erasure.service.ts` | contacts | read only: the addresses, prospect ids and profile a person to be erased is known by |
| `apps/api/src/routes/workbook-v2-suppression.routes.test.ts` | contacts | test fixtures |

Workbook rows are marked in the transaction that writes them, the same lookup runs before every operation a column makes
for a row, and an erasure removes rows in one transaction with its request's status. An HTTP call into apps/crm cannot
take part in those transactions, and one call per row would be far too slow. Both service files carry the formal
exception comment block.

## Ember redesign additions (2026-12-02)

| File | Tables | Access |
| --- | --- | --- |
| `apps/api/src/services/decision-workflow.service.ts` | contacts, deals | read only: the names of the contacts and deals decisions are about, one batched lookup per page |
| `apps/api/src/services/regional-tam-gate.service.ts` | deals | read only: the count of closed (won or lost) CRM deals for the regional TAM gate |
| `apps/api/src/services/regional-tam-gate.service.test.ts` | deals | test fixtures |

Both are small, workspace-scoped reads. Each file carries the formal exception comment block; both should move to the
internal CRM API once it offers a batch name lookup and the win/loss endpoint.

## AI-native Phase D additions (2026-12-03)

| File | Tables | Access |
| --- | --- | --- |
| `apps/api/src/services/conversation-pipeline.service.ts` | contacts, activities, tasks | read: the CRM contact linked to a replying prospect; insert: one `activities` email_reply timeline row per classified reply, and the follow-up `tasks` row for a meeting request (after the Policy Gateway or a person's approval) |
| `apps/api/src/services/attention-producers.service.ts` | contacts | read only: the contact and owner linked to a prospect, to assign attention items |
| `apps/api/src/services/context.service.ts` | companies, contacts, deals, activities, tasks, meetings | read only: one tenant-scoped context read for AI features (next-best-action, Copilot, account briefs) |
| `apps/api/src/services/proactive.integration.test.ts` | contacts, activities, tasks | test fixtures |
| `apps/api/src/routes/proactive.routes.integration.test.ts` | companies, contacts, tasks | test fixtures |

## AI-native Phase E additions (2026-12-03)

| File | Tables | Access |
| --- | --- | --- |
| `apps/api/src/services/deal-risk.service.ts` | deals, activities, contacts, companies | read only: open deals, their latest activity, and the contacts and account behind them, for the daily deal-risk sweep |
| `apps/api/src/services/deal-risk.integration.test.ts` | deals, contacts, companies, pipelines, pipeline_stages | test fixtures |

## AI-native Phase F additions (2026-12-03)

| File | Tables | Access |
| --- | --- | --- |
| `apps/api/src/services/ai-data-governance.service.ts` | contacts | read only: the CRM contacts and accounts linked to an erased person's prospect ids, so their AI records are erased in the same transaction |
| `apps/api/src/services/ai-data-governance.integration.test.ts` | contacts, companies | test fixtures |
