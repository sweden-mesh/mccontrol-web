// A node's readings (W-65g): the command server's sealed history of it, fetched over MQTT (plane.js
// fetchHistory), opened here with the owner's key as the live messages are (openRecordWith), and
// kept in the readings store. A later load asks only from the newest arrival this browser has asked
// about (that second again, so a record that arrived in the same second is not lost; the store's ids
// make the repeat land on itself). Records that do not open (another owner's node, altered) and
// records not of the format are dropped and counted, never kept.
//
//   await loadReadings({ stores, handle, secrets, config, connect, key })
//     -> { start, added, dropped, cut, complete }
//
// Nothing is sent on the air: the one publish is the request to the command server.
import { fetchHistory, openRecordWith } from '../protocol/plane.js';
import { TIERS } from '../protocol/history.js';

// Older than the server keeps anything: dropped here too.
export const KEEP_SECS = TIERS.dropAfterSecs;

export async function loadReadings({
  stores, handle, secrets, config, connect, key, signal, waitSecs, fetch = fetchHistory, now = () => Date.now(),
}) {
  const k = String(key || '').toUpperCase();
  const cursor = await stores.readings.cursor(k);
  const start = cursor ?? 0;
  const res = await fetch({ config, wants: [{ key: k, start }], connect, signal, ...(waitSecs ? { waitSecs } : {}) });
  const points = [];
  let dropped = res.dropped;
  for (const r of res.records[k] || []) {
    const p = openRecordWith(handle, secrets, k, r);
    if (p) points.push(p); else dropped += 1;
  }
  await stores.readings.add(k, points, res.seen[k] ?? null);
  await stores.readings.prune(k, Math.floor(now() / 1000) - KEEP_SECS);
  return { start, added: points.length, dropped, cut: res.cut, complete: res.complete };
}
