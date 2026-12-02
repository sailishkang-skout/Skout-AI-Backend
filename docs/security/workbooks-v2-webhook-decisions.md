# Workbooks V2 webhook action: open security decisions (WB2-065)

For: the product owner and the security owner. **None of these is decided or signed off.** The behaviour in the "Today" column is what ships until someone records a decision here. Behaviour in full: `docs/api/workbooks-v2-columns-run.md`.

| # | Question | Today | If changed | Decision | Approved by | Date |
|---|---|---|---|---|---|---|
| 1 | Should saving or changing a webhook address also need `enrichment.run`? | Anyone who may edit the workbook can set it. Sending needs `enrichment.run`, and every preview (and the confirmation over 100 rows) shows the destination's origin | An editor without run rights could no longer prepare a webhook column. Existing columns would keep their address | | | |
| 2 | Should requests be signed? | **Not signed.** A receiver cannot prove a request came from Skout; the `Idempotency-Key` is not proof | Needs an agreed signature format, per-column secret creation, storage, rotation and removal, and receiver instructions. Reusing whatever the public API webhooks sign with should be considered first. Nothing should be built before those are agreed | | | |
| 3 | Should ports be limited? | Any port, the same as public API webhooks. Private, loopback, link-local, metadata and reserved addresses are refused whatever the port | A limit would apply to public API webhooks too if the shared guard changes, and could break receivers already saved | | | |

## Risks while undecided

- **1:** a member who can edit but not run can point an existing column somewhere else before someone with run rights runs it. The person running sees the new origin in the preview, but not the path. A confirmation made for the old settings stops working.
- **2:** a receiver that acts on rows without its own secret in the address can be fed forged requests by anyone who learns the address.
- **3:** a public host's non-web ports can be sent an HTTPS POST.

## What is verified

Address guard (blocked forms, names resolving to blocked addresses, rebinding between check and connection), redirects not followed, timeouts, response size cap, at-most-once retries, one `Idempotency-Key` per row and run, and no address or secret in logs or errors: `apps/api/src/routes/workbook-v2-webhook-action.test.ts` and `apps/api/src/services/webhook-url-guard.test.ts`, against a real HTTPS server on the test machine.
