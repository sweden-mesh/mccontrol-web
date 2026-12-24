# Tests for the phone's first tap (W-81) and the short restart wait (W-82)

## Cycle 1

[QA Architect] `test/smoke/filled.mjs` had nine red marks, always at the second width of a pair. The check clicked the
first row and expected the node to open, but the browser remembers the node chosen before, and a click on the chosen
node clears the choice. On a wide screen that is how the page is meant to work, so there the check was wrong. On a phone
the list hides the node, so the tap looked dead: a fault in the page, after a new visit and after Back.

[Senior Test Engineer] The page: on a phone a tap always opens the node, in both layouts. The check: one helper opens
the first node and knows what each width does, and the phone step now also goes Back and taps the same node again.

[QA Architect] `jobs-mcc3.test.js` waited 180 real seconds for each of two restarted nodes. Passing the test's own
`waitSecs` on to the restart wait broke five tests in `jobs-restart.test.js`, which check the full wait on a fake clock.

[Senior Test Engineer] The restart wait got a setting of its own, `restartSecs`, which only the slow test uses.

## Cycle 2

[QA Architect] The second run of `filled.mjs` showed one more red mark from the same assumption, in the suggestions
step. It uses the helper now. Without the page's change the phone marks are red (nine red marks on 68b8b87 and faac72b),
with it they are green. The area test takes 6 seconds and checks the same things. Whole suite, `node --test` in two
halves side by side: 687 tests, 685 passed, 2 skipped, 0 failed, 67 seconds instead of about 7 minutes.
Coverage in percent: not measured, the two changed conditions are each guarded by the browser check.

**Verdict:** approved. The last run of `filled.mjs` passed, 154 checks, none red.
