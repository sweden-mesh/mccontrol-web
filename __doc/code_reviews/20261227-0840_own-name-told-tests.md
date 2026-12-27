# mccontrol-web, the name a node gave itself: tests

Command: `node --test web/test/*.test.js`, 755 passed. Faults planted with the workspace's `planning/tools/break-check.py`. Coverage in percent: not
measured, every changed line has a planted fault instead.

[QA Architect] **Report 1.** 17 faults planted, 14 caught. Missed: a name of control characters only, the cut mark on a name that has
room, and a found node's name that is cleaned before it is compared with the list.

[Senior Test Engineer] A case added for each.

[QA Architect] **Report 2.** 17 of 17 caught. Good paths: a name from an alive, an announce, `get name` and a found node. Bad paths: the same
message read again, no name, an empty answer, control characters, a name that another node has.

A reader who did not write the change found nothing serious. Mended: a node saved before this change tells the name from its last message.
Accepted: after a rename, an older message read late can tell the old name until the next one, about 15 minutes, as in the terminal tool,
and a flag emoji of the kind made of tag characters is shown without its tags.
