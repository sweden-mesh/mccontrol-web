# Tests of the battery reading that Beacon has

Scope: f936939, 66fdf29 and ebb8aa1. A node without a battery reading of its own shows the newest one an Observer read by radio and Beacon kept.

**[QA Architect] First review (f936939).** The suite passed, but a second reader found eight points. The most serious: an error for one node ended the questions for all nodes after it. Others: a node removed while its question was under way gave a false error, an answer without a list of readings wiped the old value, and slow answers could hold up the whole refresh.

**[Senior Test Engineer] First round (66fdf29).** All eight closed, with tests for each: an error, no answer, a cut connection, 429, a node removed, renamed or heard from during its question, and a slow Beacon. 45 planted faults, 45 caught.

**[QA Architect] Second review (66fdf29).** Three more. With slow answers the same node could miss its turn every time. The test did not see it, because its stand-in answered after 8 seconds although the limit was 6. The button counted a node as known when Beacon was down. A new firmware mark was saved after the questions, so closing the page lost it.

**[Senior Test Engineer] Second round (ebb8aa1).** All three closed. The stand-in now obeys the limit it is given. 8 planted faults, 8 caught, after a missing test for a question that fits exactly was added.

**[QA Architect] Final verdict: approved.** `node --test --experimental-test-coverage "web/test/**/*.test.js"`: 780 tests, 778 passed, 0 failed, 2 skipped (as before the change). Lines covered: lib/refresh/index.js 100 %, lib/jobs/fleet.js 100 %, lib/stats/beacon-client.js 97.1 %, lib/debug/report.js 97.9 %. The lines not covered are older than this change. Branches in fleet.js (77 %) and report.js (65 %) are below the goal, also in older code.

**Walked in a browser** with the built site, in Swedish and English, 1280 and 390 pixels: open, unlock, choose the node, reload with Beacon answering 500. The text shows the voltage, its age and "read by radio, from Beacon", and stays after the reload.

**Not checked:** a real reading. On 28 December 2026 Beacon's real answer had the same form, but with an empty list, for the one node asked.

Commits: f936939, 66fdf29, ebb8aa1.
