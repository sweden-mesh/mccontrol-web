# lib/key: the signing key in the browser

| File | Holds |
|---|---|
| `keyring.js` | the API the app uses: create, import, unlock, lock, auto-lock, backup, showing the private key, fingerprint unlock, and the second key of a replacement on the nodes (`rekey*`) |
| `handle.js` | seed -> frozen handle (`publicKeyHex`, `sign`, `sharedSecret`, `guest`, `bookKeys`, `forget`) |
| `backup.js` | the backup file and the at-rest encryption (one format), internal |
| `prf.js` | fingerprint/face unlock through a passkey's PRF output, internal |
| `storage.js` | `indexedDbStorage(indexedDB)` and `memoryStorage()`, one record per key id |

Outside this directory, import only `keyring.js`, `storage.js` and (for tests and protocol
vectors) `handle.js`. A test fails if anything imports `backup.js` or `prf.js`.

## Choices

- **PBKDF2-HMAC-SHA256, 600 000 iterations, then AES-256-GCM.** Both run in WebCrypto: native
  speed (0.21 s per unlock in headless Chrome 150 on a server; a phone is slower), a non-extractable derived key, no vendored code on the path,
  and pycryptodome has both, so the terminal tool reads the same file. scrypt and Argon2 from
  noble resist GPU guessing better, but in pure JS on a phone they cost seconds per unlock, or
  they run at weaker settings. The KDF name and count are recorded in every file, so a later
  version can change them without breaking old files.
- **One format for the backup and for at-rest storage** (`mccontrol/keyfile.py` documents the
  fields). The additional data binds every field except `created`, so a changed header fails
  like a wrong passphrase. The passphrase is NFC-normalised before use.
- **Fingerprint/face unlock** uses HKDF-SHA256 over the passkey's 32 PRF bytes to wrap a second
  copy of the seed. It is offered only after a real sign-in returned PRF bytes and a second one
  opened the wrap. The passphrase copy is always kept.

## Threat model

| Layer | Protects against | Does not protect against |
|---|---|---|
| Passphrase encryption at rest | someone who copies the browser profile or the IndexedDB files; a sibling page on the same origin reading the store | guessing a weak passphrase offline (600 000 iterations slow the guessing but do not stop it); the minimum is 8 characters |
| Backup file | losing the key when the browser deletes storage (Safari after 7 days without a visit, a cleared profile) | a file kept next to a written-down passphrase |
| Showing the private key (`revealSeed`) | exists by the owner's request (operator 2026-11-17: keeping a copy is the owner's job, e.g. in a password manager). It asks for the passphrase again, only the key screen calls it (a test keeps it that way), and the screen hides it after 60 s, on a lock and on leaving | anyone who sees the screen or reads the clipboard while it is shown; the hex string, which JS cannot zero |
| Auto-lock (5, 15 or 60 min idle, or until the tab closes) | an unlocked tab left on an unattended computer | anyone at the computer before the lock |
| `forget()` zeroing | the seed staying readable in the handle after a lock | copies inside the JS engine and noble's internals, which JS cannot zero |
| Fingerprint unlock | typing the passphrase in public | a person who can unlock the phone itself |
| CSP and same-origin code | injected third-party script | **malicious code served from this origin**: after unlock it can read the seed or sign anything. Mitigations live elsewhere (W-10: the release's `integrity.json`, the PWA's controlled updates, a zip to run locally) |

## The next key (`rekey`)

While the owner replaces the key on the nodes (`lib/jobs/rekey.js`), the record of the key in use
also holds the next key, sealed twice: under the passphrase, in the backup file's format (that copy
is its backup file, and becomes the stored key at finish), and under the key in use (`sealLocal`),
so it signs whenever that key is unlocked. Its seed is made, sealed and opened here only;
`rekeyHandle()` hands out a handle like any other. At finish the replaced key stays in the new
record, sealed under the passphrase, until the owner forgets it: a node that did not follow
answers only to it. Making or importing another key outright is refused while a next key exists.

Keeping a copy of the key is the owner's job: the app offers the backup file and the private key
as text, and asks for neither (no gate, no forced download).

There is no server: nothing here proves to anyone else who signed in. The broker learns only
the public key and signed commands.
