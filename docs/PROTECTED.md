# Protected rooms — design (Dec 10, 2026)

Two rooms behind one gate, syncing fully across devices with the payloads
encrypted client-side. Femi's calls: both rooms sync (superseding the
research's never-sync design), the Gallery's Protected band shows the two
rooms side by side, and — Edison's hard requirement — no plaintext secrets
ever enter the sync stream.

## The rooms

- **Sensitive** — auto-detected text secrets (the capture funnel's
  detector: passwords, API keys, tokens, cards). Dense masked list,
  tap-to-copy with a 60-second clipboard auto-clear, and a 24-hour
  auto-expire from `createdAt` (the Mac's pattern), enforced locally on
  every device; the expiry pushes as an ordinary tombstone.
- **Private** — user-marked media and files ("Move to Private", or the
  capture bar's one-shot "Save privately"). Media mosaic, full-media
  viewer. Intake is user intent, never detection.
- **One gate** — a single unlock opens both rooms; both relock together
  on backgrounding or after 60 idle seconds. Biometric when the device
  offers it (expo-local-authentication), passphrase otherwise. The gate
  is on every device. While locked, the Gallery band shows counts only.

## The key story

- The user sets ONE **vault passphrase**. The key is
  `PBKDF2-HMAC-SHA256(passphrase, salt, 210000)` → 32 bytes, derived
  on-device (noble hashes on mobile; CommonCrypto on the Mac). The salt
  is per-vault, minted at setup, and — with the iteration count — travels
  inside every synced envelope, so any device where the user types the
  passphrase derives the same key. Nothing about the passphrase or key is
  stored server-side or synced.
- On a device, the derived key lives in the OS keystore
  (expo-secure-store / Keychain), WITHOUT a biometric ACL: the app-level
  gate is what locks the rooms, and background sync must seal/open
  without prompting. The passphrase is verified locally against a check
  value (an encryption of a known constant, stored on-device only); on a
  device whose vault arrived by sync, the passphrase is verified by
  opening a real envelope — the GCM tag is the proof.
- Records seal with AES-256-GCM, a fresh 12-byte nonce per record.
  Image bytes seal the same way and are addressed in S3 by the sha256 of
  the CIPHERTEXT, so the presign route and bucket only see ciphertext.
- **Passphrase change** materializes everything sealed under the old key
  first, then rotates to a fresh salt+key; rows re-seal on their next
  push. A row that cannot be opened blocks the rotation.
- **No recovery.** A forgotten passphrase means the protected payloads
  are unreadable — the envelopes remain, sealed, on every device and in
  the cloud. This is stated at setup.

## Sync behaviour

- Room membership is a local store column, never a payload field; on the
  wire it is the envelope's `room`. Push replaces the old secret
  exclusion: room rows seal (or pass through sealed/tombstone) — there is
  no plaintext path and no plaintext fallback. Without a key on the
  device, room rows defer (still dirty), exactly like the Wi-Fi gate.
- Pull stores protected records sealed, in their room, and they
  materialize (decrypt to local plaintext payloads) at vault unlock.
  Local storage of protected content is plaintext behind the gate — the
  encryption boundary is the sync stream and the cloud, matching the
  threat model (a synced secret must never be readable server-side or
  leak into an open surface).
- Older builds / the Mac without the key hold envelopes sealed and
  unreadable — never in the open grid, never dropped. The Mac receives
  into a dedicated protected store and shows a gated Protected view
  (text readable + copyable behind the gate; image display is the one
  deliberate leftover there).
- Private **videos and documents** sync encrypted (Dec 10, 2026,
  Femi's "Full Private sync" call): wire kind `file` with the true
  kind inside the sealed content, bytes as a chunk-sealed `bin` blob
  (4 MiB chunks, streamed seal/upload/download/open in bounded
  memory, both digests verified), 200 MB plaintext cap, Wi-Fi-only
  gate honoured for uploads and unlock downloads, existing Private
  media migrates up on first sync. Open-grid videos/documents stay
  phone-only. Until the presign route speaks `bin`, media rows defer
  (capability probe) — protected image sync is unaffected. Deleting a
  Private clip tombstones the record; the sealed S3 object is not
  garbage-collected, and the UI copy says so.
- Mac-originated detected secrets keep their existing local-only
  behaviour; they are not rerouted into protected sync in this pass.

## Activation

- The JS ships over the air safely: the crypto is pure JS (noble), and
  the native pieces (biometrics, screen-capture prevention) lazy-require
  behind structural types, so current binaries run everything except the
  biometric prompt (passphrase gate works) until the next native build.
- Screen-capture prevention while a room is open is best-effort and
  also activates with that build.
