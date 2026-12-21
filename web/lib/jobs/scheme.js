// Which plane a node speaks (IATA-2 §7), a port of mccontrol-cli's actions.scheme: mcc3 when it
// has an alive of its own (one that does not open with our key too: only lou-20 and later send
// one, and a node rekeyed to us waits for our first mcc3 command, W-72) or its version is lou-20
// or later; else 'old', the per-node IATA scheme of lou-19 and older. lou-20 takes both.
//
// An area act (a county, from the nodes' own `region home` in their alive) is one sealed command
// per node, in random order, spaced so the fleet does not reboot and re-announce at one instant:
// 10-90 s, a command that restarts the node 5-30 min (actions.act_spacing).

export const MCC3_FROM = 20;
export const ACT_SPACING = Object.freeze([10, 90]);
export const ACT_SPACING_RESTART = Object.freeze([300, 1800]);

export function speaksMcc3(rules, version) {
  const rev = version ? rules.revision(version) : null;
  return rev !== null && rev !== undefined && rev >= MCC3_FROM;
}

// A lou-20 node that most likely still logs in to the command server the old way: it has Wi-Fi,
// was found by the old scheme (an IATA code is stored for it), and no alive message of its own has
// ever been seen. Its command slot predates lou-17 (a password login), the server refuses the new
// topics to it, and only the old scheme reaches it, which lou-20 still takes. Seen on two nodes on
// 2026-11-25. lou-21 repairs the slot at start, so this is lou-20 alone.
export function oldLoginSuspected(rules, device) {
  if (!device?.ver || rules.revision(device.ver) !== MCC3_FROM) return false;
  if (device.alive || rules.deviceMeshOnly(device)) return false;
  return /^[A-Za-z0-9]{2,8}$/.test(String(device.region || '').trim());
}

export function scheme(rules, device) {
  const alive = device?.alive;
  if (alive) return 'mcc3';
  if (oldLoginSuspected(rules, device)) return 'old';
  if (speaksMcc3(rules, device?.ver)) return 'mcc3';
  // Added by its key, nothing read from it yet (a node without MQTT cannot say its version before
  // the first command reaches it) and no IATA code of its own: the first command goes the new way.
  // A node found by the old scheme carries the region it answered in; Beacon's IATA for a node
  // (fleet.iatas) is where it was heard, not proof of the old scheme, and does not count here.
  if (!alive && !device?.ver && /^[0-9A-Fa-f]{64}$/.test(device?.key || '') && !String(device?.region || '').trim()) return 'mcc3';
  return 'old';
}

// Why scheme() took what it took (W-41: say which scheme is guessed): { scheme, why, guess }.
// why: 'alive' (its alive opened under our key), 'notYours' (it sends an alive, sealed to another
// key), 'oldLogin' (lou-20 found the old way, no alive of
// its own), 'version' (its version says), 'addedByKey' (nothing read from it yet: the new way),
// 'fallback' (nothing says: the old way). guess is true when nothing the node sent decided it.
export function schemeWhy(rules, device) {
  const s = scheme(rules, device);
  const alive = device?.alive;
  if (alive) return { scheme: s, why: alive.state === 'not-yours' ? 'notYours' : 'alive', guess: false };
  if (oldLoginSuspected(rules, device)) return { scheme: s, why: 'oldLogin', guess: true };
  if (device?.ver && rules.revision(device.ver) !== null && rules.revision(device.ver) !== undefined) return { scheme: s, why: 'version', guess: false };
  return { scheme: s, why: s === 'mcc3' ? 'addedByKey' : 'fallback', guess: true };
}

// The IATA code the old scheme addresses the node by: its stored one, else the one Beacon's
// fleet read names for it. Never shown or chosen in the page; null when neither is known.
export function oldRegion(device) {
  const r = String(device?.region || device?.fleet?.iatas?.[0] || '').trim().toUpperCase();
  return /^[A-Z0-9]{2,8}$/.test(r) ? r : null;
}

// A node's area: its own `region home` from its alive, folded to lower case, or null.
export const areaOf = (device) => (device?.alive?.state !== 'not-yours' && device?.alive?.region
  ? String(device.alive.region).trim().toLowerCase() : null);

// Seconds between two nodes of an area act.
export const actSpacing = (rules, command) => (rules.broadcastRefusal(command) ? ACT_SPACING_RESTART : ACT_SPACING);

// A copy in random order (Fisher-Yates; `random` for the tests).
export function shuffled(list, random = Math.random) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
