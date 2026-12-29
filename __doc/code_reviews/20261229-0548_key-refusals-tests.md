# Tests of the key's refusals in both languages

Scope: ff3f8d1, 02330b6 and 403183d. What the key library refuses with was shown in English on the Swedish page too. The page now looks each sentence up in one table, `web/ui/key-errors.js`, with a text in `en.json` and `sv.json`.

**[QA Architect] First review.** The new test reads the library's source and fails when it says something that has no text. 10 faults were planted and 7 were caught. The three missed ones were of one kind, a screen that shows the raw sentence.

**[Senior Test Engineer] First round.** A test over the screens' source closes that, and all three were then caught.

**[QA Architect] Second review.** A reader who did not write the change found that the most common failure, a fingerprint prompt that is cancelled, still came out in the browser's English and blamed the browser. They also showed that two texts could change places, and that a refusal written in an unusual way could slip by, with all tests green.

**[Senior Test Engineer] Second round.** The browser's own errors now go by their name. Which text each refusal gets is written out by hand in the test, and a second test looks at every `throw` and `reject` in the library. 10 more faults were planted, the reader's own among them, and 9 were caught. The last one, on the key page itself, got a test that cancels the prompt there.

**[QA Architect] Third review.** The reader went through the corrections and found two texts that could be untrue, "Nothing was changed" on a full disk and "you cancelled" when the browser itself refuses, one more English sentence, and one more way to write a refusal that the test did not see. All were corrected as the reader proposed, and the two faults planted there were caught.

**[QA Architect] Final verdict: approved.** `node --test "web/test/**/*.test.js"`: 916 tests, 914 passed, 0 failed, 2 skipped (they need a live server, as before). The browser tests `run.mjs`, `demo.mjs` and `filled.mjs` passed on 403183d. Coverage in percent was not measured, the paths were judged by the planted faults.

**No automatic test:** whether a text's wording is true. A person has to read that.

Commits: ff3f8d1, 02330b6, 403183d.
