# Tests of counters given out at the same moment, and of a node removed during a search

Scope: 2d98b2a and 5a4bb22. Two commands at the same moment never get the same counter, since a node refuses the second one. A node removed while a search or the owner's list from the server saves it stops nothing, and the search does not add it back.

**[QA Architect] First review.** The suite passed on the old code, so nothing guarded this. New tests ask for three counters at once, for the node and for its relay, keep two answers at once, and remove a node between the look at the list and the save: in the search for nodes with and without Wi-Fi, in the old kind of search, and in the list from the server. Two planted faults were missed at first, both in the second try after a refused name.

**[Senior Test Engineer] First round (2d98b2a).** The counter, the relay's counter and a kept answer are worked out inside the step that saves them. The two gaps got a test each. The tests also showed that the search read its list of removed nodes before it started. It now reads the list when the answers are in.

**[QA Architect] Second review.** A reader who did not write the change asked for 200 counters at once through two stores: 200 different ones, and 1 on the version before. The reader also found that the search still offered a removed node as a new one, and discovery then added it back.

**[Senior Test Engineer] Second round (5a4bb22).** A node removed during the search is left out of the answer. The same reader ran the case again: it stays removed, and no new fault was found.

**[QA Architect] Final verdict: approved.** `node --test "web/test/**/*.test.js"`: 796 tests, 794 passed, 0 failed, 2 skipped (as before). Planted faults: 19, and all were caught in the end. Coverage of the four files, measured with `--experimental-test-coverage` on the whole suite: every line in two of them, 99 percent in the book's sync and 98 percent in the jobs. Branches are between 84 and 97 percent. The jobs (84) and the sync (87) are below the goal of 90, in code this change does not touch. In a real browser, two tabs asked for 40 counters each at the same moment: the new version gave 80 different ones, the version before gave 2. The browser tests `run.mjs` and `demo.mjs` passed.

**Left, older than this change, now rows in the backlog:** a node kept by its first eight characters alone, and removed while the search waits for answers, is added back. So can a node be that is removed while the owner's list from the server is merged. The counter for another owner's relay can still be given out twice, and an old status message can lower the last counter known.

Commits: 2d98b2a, 5a4bb22.
