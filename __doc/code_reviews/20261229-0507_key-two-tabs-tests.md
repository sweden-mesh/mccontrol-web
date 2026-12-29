# Tests of the owner's key with two tabs open

Scope: 6899149 and 1856c17. The record that holds the owner's key was read, changed and written in separate steps. With two tabs open, a key replaced, created or imported in one tab could be written over by the other, and a key could be lost. The record is now read, checked and written in one transaction, and a tab that has been overtaken locks itself and says so. The same is done for "Undo" after a search in two tabs, and for the steps of a key replacement.

**[QA Architect] First review.** In two real Chrome tabs the version before lost 4 keys in 100 tries when a key was created or imported in place of another, and 4 in 31 when the passphrase was changed meanwhile. New tests with a stand-in for the browser's store (`fake-idb.js`) make the bad moment certain. 37 faults were planted and 31 were caught.

**[Senior Test Engineer] First round.** The tests were made stronger, and the other 6 were caught too.

**[QA Architect] Second review.** A reader who did not write the change read it and planted 10 faults of their own, of which 8 were caught. They also found texts that called every failed unlocking a wrong passphrase, and moments in a key replacement where an overtaken tab went on.

**[Senior Test Engineer] Second round.** These were corrected and the two gaps got tests. Three more sets of planted faults were run on the corrections: 16 of 18 caught, and the last 2 after stronger tests, 11 of 12, and 10 of 10. The one never caught removes a check that a later comparison makes too, so it changes nothing. The reader went through each correction again, and found nothing more that had to be changed.

**[QA Architect] Final verdict: approved.** `node --test "web/test/**/*.test.js"`: 878 tests, 876 passed, 0 failed, 2 skipped (they need a live server, as before). The browser tests `run.mjs`, `demo.mjs` and `filled.mjs` passed on 1856c17. On the same commit, in two real Chrome tabs: 31 passphrase changes and 52 keys made in place of another, 0 lost, and a tab closed 150 times in the middle of a finish, 0 lost. Coverage in percent was not measured, the paths were judged by the planted faults.

**Known limits.** A tab that is already open runs the old version until it is reloaded. A change to a node or a group in the last milliseconds of a replacement stays with the old key, and one removed during the replacement comes back. After a finish that was cut off, each key is shown on two lines.

Commits: 6899149, 1856c17.
