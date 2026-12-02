# Verifying WB2-075 to WB2-079 on a test deployment

**Not run on any deployment.** No approved test environment was available. SkoutDev is production (`skoutdev-is-production.md`): do not use it.

Needs: a deployed test environment with Redis workers, an exports bucket and mail; two test workspaces with Workbooks V2 on; owner, second admin and view-only users; test provider keys and an OpenRouter test key with small limits; made-up or consented rows only. Record date, environment, commits, who and result for each step.

| # | Step | Pass when |
|---|---|---|
| 1 | Find work email on 20 rows including one without a domain, one that fails the condition, one unfindable | Each state shows; charge equals found rows; the ledger matches the run |
| 2 | AI column on 10 rows, with an "Only run if" | AI actions used equals answered rows; no Data Credits; skipped rows uncounted |
| 3 | Run with a balance smaller than the maximum, choose to run what it covers | Balance never below zero; run pauses with the reason; holds released. **Blocked until shared billing supports workbooks** |
| 4 | Pause, reload, resume, cancel a long run | As the screen says; only found rows charged |
| 5 | Preview, change a row, start | Nothing starts; new preview |
| 6 | Export 10,000 and 10,001 rows, and 100,000 rows | First downloads at once; others arrive by email; the link asks for sign-in; time from click to email and to first byte |
| 7 | Open the link as another user, signed out, with the feature off, after 7 days | 404, sign-in, 403, 410 |
| 8 | DSAR-erase a test person while a large export containing them is being made, and after one is ready | Neither file can be downloaded; a new export lacks them; check the bucket's versions |
| 9 | Stop the export worker, then storage, one at a time | The export ends failed or completes on recovery; nothing partial is offered |
| 10 | Scroll a 100,000-row workbook in Chrome | Frame rate against 60 FPS |
