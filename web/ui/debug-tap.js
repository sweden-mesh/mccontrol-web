// The places that tell the debug log something (ui/debug.js) without importing it: a tap the log
// fills in when it starts. Before that, and in tests, a call does nothing.
let decideTap = null;
export function setDecideTap(fn) { decideTap = fn; }
export function decide(scope, option, value) {
  try { decideTap?.(scope, option, value); } catch { /* the log's problem, never the page's */ }
}
