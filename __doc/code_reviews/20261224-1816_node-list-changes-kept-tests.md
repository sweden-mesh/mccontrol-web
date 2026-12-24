# Test review: no change to the node list is undone or lost

Read by a reader who had not written the code, and read again after the fixes. 691 tests pass; coverage of the changed lines was judged by the breaks below, and measured at 99 % of the lines in `lib/book/sync.js`.

- A new name, an add or a removal is stamped later than what it replaces, also when that came from a clock that was ahead.
- What the owner does while the list is published is kept and waits for the next write.
- Read, change and save are one database transaction, tried with two real tabs in Chrome: 120 of 120 changes kept.
- A list cut to size is written once, not at every sync. One that cannot be cut is not written, and the change still waits.

Deliberate breaks caught: 10 of 10. Left open: rare cases with very long lists or odd data (BOOK-1 in the workspace backlog).

**Verdict:** approved.
