# mccontrol-web

mccontrol in the browser, for the people who run MeshCore repeaters running lou firmware: sign a command
with a key kept in the browser, send it to one repeater or several over MQTT, or over the mesh
through your own companion radio (USB or Bluetooth), and see what came back, with a history per
node. Live at [mccontrol.meshcoresverige.se](https://mccontrol.meshcoresverige.se).

A static page: plain HTML, CSS and ES modules, no build step, no server of its own, no analytics.
The key is made or imported in the browser, stored encrypted under a passphrase, and never sent
anywhere except inside a signature or a backup file you save yourself.

What it is not: not the terminal tool, not a command server, not firmware. It never changes a repeater's
identity or radio; the command key changes only by `rekey`, signed by the key in use.

![The standard layout: the node list and one node's overview](docs/screenshots/standard-dark-1600.png)

## What you can do with it

- **See your repeaters.** The page finds every node of yours on lou-20 or later that has Wi-Fi by itself, from a
  sealed message only your key opens, and shows each with its firmware, battery, uptime, neighbours,
  place on the map and whether it needs attention.
- **Send it a command and read the answer.** Anything the repeater's own console answers, except
  what must never be done from afar (identity, radio, erase). The command box suggests commands and
  says before sending what the node will refuse. A bare code in an answer is explained
  (`get path.hash.mode` → `2 · 3 bytes per hop…`).
- **Reach a repeater that has no Wi-Fi.** Through one of your own Wi-Fi repeaters as a relay, or
  through your companion radio. You pick the relay and the route; a flood asks first.
- **Verify its settings.** Read a node's radio, path hash, regions, flood limit, name and map code over
  MQTT, hold them against the rules meshcoresverige.se publishes for its county, and mend what is off.
- **Give a keyless repeater its first key.** Log in to it as its admin through your companion, once,
  and put the page's key on it (lou-20 and later). The admin password is sent once and never kept.
- **Mend one that fell off MQTT.** Over the radio you may set its Wi-Fi, switch its command
  connection back on and set a clock that fell behind.
- **Update its firmware.** "Update now" asks the node whether an update fits and then lets it
  fetch it (Wi-Fi nodes, lou-19 and later).
- **Replace your key on every node**, from the browser, one node at a time.
- **Try all of it without a node or a key**, on an invented fleet: the demo below.

| A node without Wi-Fi, through a relay | Replacing the key on the nodes |
|---|---|
| [![](docs/screenshots/standard-dark-relay.png)](docs/screenshots/standard-dark-relay.png) | [![](docs/screenshots/standard-dark-rekey.png)](docs/screenshots/standard-dark-rekey.png) |

## Try it without a node or a key

[mccontrol.meshcoresverige.se/?demo=1](https://mccontrol.meshcoresverige.se/?demo=1) opens the same page
against an invented fleet: nine made-up nodes with a week of history, statuses, charts and a map. The unlock
screen links to it ("Try the demo"). You can send commands: the nodes are simulated in the page, speak the
real protocol and answer as a repeater would, with the deny list, the rate limit, a restart that goes quiet
for a while, and one node reached through another as a relay. Nothing is stored and nothing leaves the page:
the demo holds an invented key in memory, its command server is inside the page, and it asks no other host
about nodes. A banner says so on every screen, and "Leave the demo" goes back to the ordinary page.

## Two layouts

**Standard** (the default): a list of your nodes and one node's detail, in dark or light, with a
colour-blind mode.

| All nodes | Light | Commands | History |
|---|---|---|---|
| [![](docs/screenshots/standard-dark-overview.png)](docs/screenshots/standard-dark-overview.png) | [![](docs/screenshots/standard-light-1600.png)](docs/screenshots/standard-light-1600.png) | [![](docs/screenshots/standard-dark-1280-commands.png)](docs/screenshots/standard-dark-1280-commands.png) | [![](docs/screenshots/standard-dark-1280-history.png)](docs/screenshots/standard-dark-1280-history.png) |

| Firmware and updates | Add a node by its key | Neighbours | Phone |
|---|---|---|---|
| [![](docs/screenshots/standard-dark-firmware.png)](docs/screenshots/standard-dark-firmware.png) | [![](docs/screenshots/standard-dark-add-node.png)](docs/screenshots/standard-dark-add-node.png) | [![](docs/screenshots/standard-dark-neighbours.png)](docs/screenshots/standard-dark-neighbours.png) | [![](docs/screenshots/standard-dark-phone.png)](docs/screenshots/standard-dark-phone.png) |

**Retro**: a board of tiles (NODES, NODE, STATUS, MAP, HISTORY) with a command palette, in
amber, green, dark or light. Settings switch between the two.

![The retro board in amber](docs/screenshots/retro-amber-1600.png)

| Through a relay | Palette | Companion | Result | Node details |
|---|---|---|---|---|
| [![](docs/screenshots/retro-relay.png)](docs/screenshots/retro-relay.png) | [![](docs/screenshots/retro-palette.png)](docs/screenshots/retro-palette.png) | [![](docs/screenshots/retro-companion-chooser.png)](docs/screenshots/retro-companion-chooser.png) | [![](docs/screenshots/retro-result.png)](docs/screenshots/retro-result.png) | [![](docs/screenshots/retro-node-details.png)](docs/screenshots/retro-node-details.png) |

Setup: [key](docs/screenshots/retro-setup-key.png) · [node](docs/screenshots/retro-setup-node.png) ·
[command server](docs/screenshots/retro-setup-connections.png) · [groups](docs/screenshots/retro-setup-groups.png) ·
[sets](docs/screenshots/retro-setup-sets.png) · [warnings](docs/screenshots/retro-setup-warnings.png) ·
[display](docs/screenshots/retro-setup-display.png). Green: [board](docs/screenshots/retro-green-1600.png),
phone: [retro](docs/screenshots/retro-phone.png).

The pictures are of the demo: its nodes, names and key are invented, and its banner says so in
each. `node web/test/smoke/readme-shots.mjs` makes them again from the code as it is (headless
Chrome).

## What changed with lou-20

From firmware lou-20 the control plane is per node and knows no region (the scheme is called
mcc3; mccontrol-spec's wire format has the bytes):

- **Per node, sealed.** A command goes to one node only, on `mcc/cmd/<KEY>` (its whole public
  key), encrypted to that node and signed inside; the answer comes back encrypted to you on a
  reply topic named only inside the command. The command server sees neither the command nor
  who sent it: the page signs in with a throwaway key drawn for each session. There is no IATA,
  no region and no broadcast topic, and every node uses the shared command server.
- **Discovery from alive.** Each Observer node on lou-20 or later keeps a sealed "alive" message on the command
  server (`mcc/alive/<KEY>`, soon after it connects and then about every 15 minutes; `set
  alive.interval <5-1440>` changes that) that only its owner's key opens.
  While the key is unlocked the page reads them all and adds the nodes that are yours, wherever
  they are, by their whole key; a node that went offline or was rekeyed away is marked so.
  Nothing is sent, and no area or region is chosen anywhere: Setup's area tab is gone.
  A node without Wi-Fi sends no alive message and is never found this way (below).
- **A county is one command per node.** "Each of your nodes in a county" sends each node that
  names that county as its own region home (from its alive) its own sealed command, in random
  order, 10-90 s apart (5-30 min for a restart). A command that transmits, and the mesh road,
  go to one node only. A node's region home appears only in that node's details.
- **The mesh road is sealed too.** Through your companion a node on lou-20 or later gets a sealed request
  and answers sealed to you; the companion that carries it cannot read either.
- **The old scheme stays for lou-19 and older.** A node whose alive opened, or whose version is
  lou-20 or later, gets mcc3; any other gets the per-node IATA scheme it has always spoken, on
  the IATA code stored for it (the node form asks for it only on such a node). The old
  discovery runs only in the IATA codes of your own old nodes. A lou-19 node takes `ota update`
  over the old scheme, comes back on lou-20 or later, and moves to mcc3 by itself at its first alive.
  lou-21 removed the old scheme; the page keeps it only for lou-20 and older nodes.
- **The settings have new names.** From lou-20 the node's settings are `cmd` (`set cmd on`,
  `set cmd.pubkey`, `get cmd`), and the old `mqtt.cmd` names are gone there. The stored settings
  carry over. Setup's "Put the key on a node" types the lines for lou-20 and later and names the older ones.
  A lou-18 node set with `set mqtt.cmd on <host>` needs `set cmd on <host>` (or the bare
  `set cmd on`) once more after the upgrade.
- **New commands and limits.** `get sensors` and `get relay` are in the command list;
  `set alive.interval`, `set autoreply.national auto|off|<region>` and `get cmd.mesh` are typed
  as a `set` or `get`. `time now`, sent over the mesh or through a relay, mends a clock that fell
  behind. A node takes 50 commands an hour. Help's "commands" and "lou20" topics have the rest.
- **Replacing the key.** Setup's Key tab has "Replace the key on your nodes" (`rekey`, lou-20 and
  later): make a new key in the browser, save its backup file, then send it to one node at a time.
  A node is first sent `rekey <new public key>` signed by the key in use, then one `ver` signed by
  the new key; when that is answered the node is on the new key. A node that says nothing can be
  tried again while the key waits on it (60 minutes, or until it restarts). Nodes on lou-19 or
  older are listed and never sent anything: they need the new key over USB. Finish makes the new
  key the page's key and says which nodes were left on the old one; the replaced key stays in the
  browser, sealed, until you forget it. Abort is open only while no node has taken the new key.
  The demo (`?demo=1`) lets you try the whole round on its invented nodes. Details: `web/README.md`,
  "Replacing the key on the nodes".

## A node without Wi-Fi (mesh only)

From lou-20 the `rc` and `arrc` images for stock MeshCore boards take commands over the mesh
alone. Put the key on the node as on any other (`set cmd.pubkey`, `set cmd on`; `get cmd` then
says `mesh only`). The page never finds such a node by itself. Add it under "Find more nodes",
"Add a node by its public key": the form asks whether the node has Wi-Fi and starts on "No", so
the node opens on a road that reaches it. Or let "Mesh-only nodes" look in your companion's
contacts and on Beacon for candidates and check one with a signed `ver`. Send to it through a
relay or through your companion. Help's "meshonly" topic has the steps.

A stock MeshCore repeater on an nRF52 board can be brought there without a cable: `start ota`
from an admin login in the MeshCore app, the `.zip` of lou-20 or later over Bluetooth, then the key from the
same login (`set cmd.pubkey`, `set cmd on`). Done this way on a RAK 4631 on a roof, 2026-11-25.

## Through a relay

From lou-20 one of your own nodes that is on MQTT can send a command by radio to a node that is
not: a mesh-only node, or one whose Wi-Fi has failed. You need no companion. The road selector
has **Through a relay** when the command goes to one node and a node of yours can relay: an
Observer image of lou-20 or later whose alive is fresh and says relaying is on. The relay must
hold the same command key as the node and be in radio reach of it.

- **One command at a time, on a budget.** A second command sent while the first waits for its
  answer is answered `busy`, or dropped unanswered if the two arrive together; the first goes through. Airtime: 5 % of 15 minutes (about 26 commands),
  then 1 % of the next 15 (about 5).

- **You choose the relay and the route**, in two lists beside the command box. The relays that
  have heard the node come first, the strongest signal at the top and shown ("hears the node
  directly, 5.5 dB"); an answer to a direct send records it. The routes: direct neighbour (one
  transmission each way, no hops), direct along a path an earlier answer taught, or a flood. A
  direct send through a relay that was never checked says "not checked that it hears the node".
  "Check the relay…" asks a relay over MQTT which nodes it hears, which costs no airtime, and
  what is left of its airtime.
- **A flood asks first, every time.** It costs every node in reach airtime, and a relay allows
  one a minute for 15 minutes, then one in five minutes, and 100 a day.
- **Auto shows what it takes.** While "auto" is chosen, the road it will use has a thick
  border. For a node without MQTT, or silent on it for the 15 minutes, with no companion
  connected, that is the relay and route the two lists show; a flood still asks each time. A
  group, several nodes, a county, a set and the automatic work never go through a relay.
- **It mends a node that MQTT cannot reach.** Over the radio, and only there, a node takes
  `set wifi.ssid`, `set wifi.pwd`, `set cmd on` and `time <epoch>`. A node whose clock fell a day
  behind is refused by the command server ("token expired") and looks dead on MQTT while its radio
  is fine: `time` through a relay brought one back on 2026-11-25. A node opens its radio road for
  commands only after 15 minutes without the command server (`cmd.mesh auto`); before that it
  answers `mesh-closed`.
- **No answer is not a refusal.** The relay waits two minutes; the node may have run the
  command. A node answers on an airtime budget of its own (5 % of 15 minutes, then 1 %), and a
  command over it gets no answer at all: wait a few minutes; `get cmd` counts it as refused. A
  flooded command is answered after 15 to 30 s, and that answer teaches the way back. History keeps the relay, the route and how well the relay heard the answer.
- **The relay cannot read it.** The request is sealed and signed for the node, the answer sealed
  to you. A node's details have the switch (`set relay off|own`); relaying is on by default.

## What the status means

A node is **ok** when it has been heard and nothing is wrong, **not known** while nothing has
been heard from it (also after a command that got no answer), and **needs attention** when it
was not heard for the set hours (24), its battery is low, its firmware is behind, or its last
command got no answer. A refused or forged answer is an alert. A command with no answer never
makes a node "ok".

## Updating a node's firmware

Beside "update available": **Update now**, when the node can take the update over remote
control (a Wi-Fi node on lou-19 or later). It sends `ota check`, and `ota update` only if the
node itself answers that an update fits, then asks `ver` until the new version reports in. A
node on lou-18 or older shows "not over remote control: how to update" there: its firmware
refuses `ota update` from afar. It can still be told `set ota.auto on`, after which it updates
itself within about an hour (never between 00 and 06); a lou-16 node was brought to lou-20 that
way on 2026-11-25. A node without Wi-Fi is updated by cable or Bluetooth.

## Install it as an app

Setup, Display has **Install as an app** (Chrome, Edge; Safari and others from their own menu).
The installed app keeps one release offline, checked file by file against that release's
`integrity.json`, and changes to a new release only when you press "Switch now". Each release
is also a zip on the [releases page](https://github.com/sweden-mesh/mccontrol-web/releases)
with its `integrity.json` and SHA-256, for owners who would rather serve the files themselves
from any static host over HTTPS.

## How the four repositories relate

- **mccontrol-web** (this one): the browser app and its Cloudflare Pages deploy.
- [mccontrol-cli](https://github.com/sweden-mesh/mccontrol-cli): the same tool in a terminal
  (Python), and the reference implementation; a key backup file moves between the two.
- [mccontrol-spec](https://github.com/sweden-mesh/mccontrol-spec): the wire format, the command
  table, the deny list, the help texts and the shared test vectors. This app keeps a copy of one
  tag in `web/lib/data/` and `web/test/`, recorded in `spec.lock`; its tests prove it gives
  byte-identical envelopes, results and checks to the CLI.
- [mccontrol](https://github.com/sweden-mesh/mccontrol): a landing page pointing at the three.

The firmware it talks to is lou: [MeshCore-lou-observer](https://github.com/sweden-mesh/MeshCore-lou-observer), [MeshCore-lou-core](https://github.com/sweden-mesh/MeshCore-lou-core) (no Wi-Fi) and [MeshCore-lou-gdpr](https://github.com/sweden-mesh/MeshCore-lou-gdpr), with the shared code and its docs in [lou-lib](https://github.com/sweden-mesh/lou-lib/tree/main/docs). Releases up to the move are in [MeshCore-lou](https://github.com/sweden-mesh/MeshCore-lou/releases).

## Run, test, deploy

```
python3 -m http.server -d web 8000 --bind 127.0.0.1    # then open http://127.0.0.1:8000/
node --test "web/test/**/*.test.js"                    # node 22, offline
node web/test/smoke/run.mjs                            # every modal in headless Chrome
node web/test/smoke/filled.mjs                         # the filled board, phone and desktop
node scripts/spec-sync.mjs v0.1.0                      # copy a mccontrol-spec tag; --check compares
node scripts/web-dist.mjs --out dist/web --version v0.1.0 --commit "$(git rev-parse HEAD)"
```

`web-dist.mjs` makes the deployable copy (versions stamped, `integrity.json` with the SHA-256 of
every file); `.github/workflows/web-deploy.yml` tests every push and deploys `main` to the Pages
project `mccontrol` when the repository variable `DEPLOY_ENABLED` is `true`. Conventions, layout
and the design notes are in [web/README.md](web/README.md).

## Licence

MIT, see [LICENSE](LICENSE). Vendored libraries keep their own licences under `web/vendor/`.
