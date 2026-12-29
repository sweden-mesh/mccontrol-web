# Tests of values two tabs can change at once

Scope: 1dab91b, e79abc5 and 1d5d8f2. With two tabs open, or while a tab waits for an answer from the network, a change made meanwhile was sometimes written over by one made from an older reading. The members of a group, what is known of a node's relays, the counts of silences, the runs of a search, the shared book, the results seen and the steps of a key replacement are now changed in one step, from the value kept at that moment.

**[QA Architect] First review.** The suite passed on the old code, so nothing guarded these faults. A helper, `other-tab.js`, makes the bad moment certain: each time the tab under test has looked at a record, another tab changes it. 15 of the 17 new tests fail on the version before. 37 planted faults were run and 30 were caught. Among the missed ones, one region searched again under the hourly cap, a search that is not due yet, and a book entry overtaken in the saving step had no test.

**[Senior Test Engineer] First round.** Tests were added for these.

**[QA Architect] Second review.** A reader who did not write the change found one fault that came with it: "Mark seen" could use another node than the one shown when it was pressed. They also found older faults of the same kind: a search could write over the road the owner had just chosen for a node, or a newer announcement, and two nodes finished in two tabs during a key replacement could lose one of the results.

**[Senior Test Engineer] Second round.** All were corrected, with tests. A second reader then found that a list of who hears a node could still go over a newer announcement, and that one of the new tests expected just that. The code and the test were corrected as the reader proposed and had tried, and tests were added for a node that gets Wi-Fi meanwhile and for a refused name.

**[QA Architect] Final verdict: approved.** `node --test "web/test/**/*.test.js"`: 831 tests, 829 passed, 0 failed, 2 skipped (they need a live server, as before). Of the faults planted in the corrected code and in the gaps, 26 of 27 were caught. The last one removes a check that the store makes too, so it changes nothing. The browser tests `run.mjs`, `demo.mjs` and `filled.mjs` passed. In two real Chrome tabs, 80 of 80 counts and all 70 group members were kept. Coverage in percent was not measured this time, the paths were judged by the planted faults.

**No automatic test:** the moment between a click on "Mark seen" and the saving, and what the key replacement's page does when it draws.

**Left, now rows in the backlog:** the record that holds the owner's key, "Undo" after searches in two tabs, and the dialogs of a key replacement.

Commits: 1dab91b, e79abc5, 1d5d8f2.
