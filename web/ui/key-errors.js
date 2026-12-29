// What web/lib/key refuses with, in the page's language. The library speaks English and knows no
// language file, so the page looks its sentence up here. test/key-errors.test.js reads the
// library's source and fails when it says something this table lacks.
//
//   keyText(t, err)     the sentence for an error from the keyring; an unknown one as it is
//   knownText(t, err)   the same, or null for an unknown one

// The browser's own errors, by name: their sentences differ between browsers.
const NAMES = {
  QuotaExceededError: 'keyerr.full',          // the key's store or the page's own: some of it may be saved
  NotAllowedError: 'keyerr.fpCancelled',      // only the fingerprint prompt asks for leave
};
const TEXTS = [
  [/passphrase is wrong/, 'unlock.wrong'],
  [/^The passphrase needs at least (?<min>\d+) characters/, 'unlock.problem.short'],
  [/^The key was changed in another tab/, 'keyerr.changed'],
  [/^This browser already holds a key/, 'keyerr.exists'],
  [/^There is no key in this browser/, 'keyerr.none'],
  [/key is locked/i, 'send.locked'],
  [/^A key replacement is (under way\. Finish|already under way)/, 'keyerr.replacing'],
  [/^No key replacement is under way/, 'keyerr.notReplacing'],
  [/^That is the key in use/, 'keyerr.inUse'],
  [/^No such replaced key/, 'keyerr.noReplaced'],
  [/^The key store refused the change/, 'keyerr.store'],
  [/^The browser refused to store the change/, 'keyerr.full'],      // web/lib/store/db.js
  [/^A backup needs a passphrase/, 'unlock.problem.empty'],
  [/^This is not an mccontrol key backup|^The file holds neither|^The file is not valid JSON/, 'unlock.kind.unknown'],
  [/^A backup of version (?!undefined;)(?<version>.+?); this/, 'keyerr.backupVersion'],
  [/^A backup of version undefined;|^The backup's .+ is not \d+ bytes|^The backup uses|iteration count is out of range|public key does not match/, 'keyerr.backupDamaged'],
  [/cannot unlock with a fingerprint/, 'keyerr.fpNone'],
  [/^No passkey was made/, 'keyerr.fpNotMade'],
  [/this browser did not hand over|a different secret the second time/, 'keyerr.fpUnusable'],
  [/^The passkey did not hand over|^That passkey does not open/, 'unlock.fingerprintFailed'],
  [/^Fingerprint or face unlock is not set up/, 'keyerr.fpOff'],
];

export function knownText(t, err) {
  if (Object.hasOwn(NAMES, err?.name ?? '')) return t(NAMES[err.name]);
  for (const [says, key] of TEXTS) {
    const m = says.exec(err?.message || String(err));
    if (m) return t(key, { ...m.groups });
  }
  return null;
}

export const keyText = (t, err) => knownText(t, err) ?? (err?.message || String(err));
