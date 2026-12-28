# Tests of saving a node in one step, and of going back from a dialog

Scope: a659cce and the commit after it. A node removed or renamed while another job saves it stays so. Closing a dialog never leaves the page.

**[QA Architect] First review.** The suite passed on the old code too, so nothing guarded either fault. New tests let another tab act just before the save, remove a node during its status question, and refuse a change. A browser test types a node's address while the page is locked, reloads, unlocks and closes. Against the old code both kinds fail, for the right reason: the node comes back, and the browser stands on about:blank.

**[Senior Test Engineer] First round (a659cce).** The save runs in one database step, and the entry that becomes the board counts as depth 0.

**[QA Architect] Second review.** A reader who did not write the change compared 24,707 random operations on the old and the new save: same records, errors and notices. In simulated histories the page could still be left, after Back between two entries with the same address.

**[Senior Test Engineer] Second round.** The page now takes the depth from the entry it lands on. The browser test got that case. In the simulation 371 of 8,000 walks left the page before the change, 54 after the first round and none after the second, when each step may finish.

**[QA Architect] Final verdict: approved.** `node --test "web/test/**/*.test.js"`: 784 tests, 782 passed, 0 failed, 2 skipped (as before). Ten planted faults: nine were caught, and the tenth, a node saved without a new time, after a test for it was added. Browser tests (web/test/smoke/filled.mjs): 155 checks, all pass. The version before fails the new one and passes the other 154. Coverage was not measured for this change. Every new line in the store, in the status pass and in the button has a planted fault or a test of its own. The dialog's lines are covered only by the browser test, which GitHub does not run.

**Left, older than this change:** the skip link makes the count one too high for each dialog opened after it, and unlocking within about 20 ms of pressing Back can still leave the page. The first is a row in the backlog.

Commits: a659cce and "Back between two equal addresses keeps the count".
