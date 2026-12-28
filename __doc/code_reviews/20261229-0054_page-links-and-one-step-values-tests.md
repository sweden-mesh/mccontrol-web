# Tests of links within the page, of a forgotten node, and of values changed in one step

Scope: 560d46b. A link to a place in the page leaves no entry in the history. A node the owner forgets stays out, also when it was kept without its whole key, or when a list from the server is taken in at that moment. The counter for another owner's relay, and what a send learns of a node's status, are changed in one step.

**[QA Architect] First review.** The suite passed on the old code, so nothing guarded these faults. New tests ask for two relay counters at once, let a newer status arrive while a send is on its way, forget a node while a list is taken in, and use the skip link in a real browser. Two of 14 planted faults were missed: one test changed the status before the relay was chosen, another only ever kept one node out.

**[Senior Test Engineer] First round.** Both tests were corrected, and the same faults were caught.

**[QA Architect] Second review.** A reader who did not write the change said no. With the key locked, Back to the skip link's entry left an empty page. One way there came with the change, another was older. The reader also found that a node without its key came back if it was forgotten while an earlier node in the same list was being added, and that an old status could still lower the last counter by two other ways.

**[Senior Test Engineer] Second round.** The design was changed instead of patched: such a link now moves the focus and never becomes an entry in the history. The list of kept-out nodes is read at each add. The store itself never lets the last counter go down. Three planted faults then slipped through, since the store hid them, so those tests now also check the rest of the newer status. A test for the order in undo was added after the reader's second reading.

**[QA Architect] Final verdict: approved.** `node --test "web/test/**/*.test.js"`: 807 tests, 805 passed, 0 failed, 2 skipped (as before). Planted faults: 20, all caught in the end. Coverage, measured with `--experimental-test-coverage` before the second round on eight of the test files: 99 percent of the lines in the list's sync, 98 in the discovery, 97 in the store and 87 in the jobs, where no uncovered line belongs to this change. The browser tests `run.mjs` and `demo.mjs` passed, and the new steps in `run.mjs` fail on the version before. The dialog that asks before a node is forgotten is not opened by any automatic test.

**Left, older than this change, now a row in the backlog:** some other values are still read and written in two steps, among them the members of a group and the paths kept for a relay.

Commits: 560d46b.
