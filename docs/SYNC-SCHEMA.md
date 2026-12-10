# ClipKeep sync schema — wire format v1

Vendored from `femisowems/clipkeep` → `MOBILE-C-RESEARCH.md` §5.2 (Nov 22,
2026) and the shipped backend contract described in the Mac repo's
SYNC-ENGINE-DESIGN.md. This file is the mobile repo's copy of the contract;
the Mac app and the backend already speak it. If the contract ever changes,
it changes here and in the Mac repo together, with contract tests on both
sides.

## The clip record

```jsonc
{
  "schema": 1,                          // format version, stamped in every record
  "id": "3F2504E0-4F89-41D3-9A0C-0305E82C3301",  // UUID, minted by origin device
  "kind": "text",                       // text | link | image | file | color
  "text": "…",                          // text clips; the URL for link; "#B0D0D3" for color
  "linkTitle": "…",                     // link only, when fetched
  "image": {                            // image only
    "file": "images/ab/ab12cd….png",    // content-addressed key in the images bucket
    "sha256": "ab12cd…",
    "width": 1170, "height": 2532
  },
  "ocrText": "…",                       // image only, when recognized (may arrive later as an update)
  "file": { "name": "report.pdf", "size": 48213, "bytesSynced": false },  // file only; v1 = metadata only
  "sourceApp": "Google Chrome",         // display name, as the Mac shows it
  "sourceId": "com.google.Chrome",      // bundle id (Mac/iOS) or package name (Android); null from web
  "createdAt": 1763846400.0,            // seconds since 1970 (matches the Mac's Double)
  "updatedAt": 1763846400.0,            // touched on ANY mutation: pin, board, OCR arrival, delete
  "pinned": false,
  "board": "Amazon prep",               // board name or null (single board per clip)
  "origin": { "deviceId": "8C1D…", "platform": "macos" },  // platform: macos | android | ios | web
  "deleted": false                      // tombstone flag
}
```

Notes:

- **Links are derived, not stored as a kind on the Mac** — a link is a text
  clip whose text is a URL (`linkTitle` alongside). Clients derive
  `kind: "link"` the same way (`clipIsLink`).
- **Boards are names on records.** Under the AWS transport there is no
  separate boards entity: a board exists because clips carry its name.
  (The Drive-era design had a `boards.json` so empty boards could sync;
  that transport was never built — see MOBILE-C-RESEARCH §5.3, superseded.)
- **Images transfer; files don't.** Image bytes move through presigned S3
  URLs (image extensions only). File clips sync metadata only in v1.
- **Secrets never sync IN PLAINTEXT.** Clips in a Protected room (below)
  sync fully — encrypted client-side under the user's vault key. Plaintext
  secret sync is forbidden on every client; the backend only ever stores
  ciphertext for a protected record. (Clips the Mac flags as secrets under
  its own detector keep their local-only behaviour — that flag predates
  the rooms and is a separate, Mac-local matter.)
- **Open-grid videos/documents never sync.** A shared video/document
  in the open library is stored in a local-only payload shape
  (`kind: "video"` / `"document"` in the phone's store only — see
  `VideoClip` / `DocumentClip` in `src/lib/types.ts`); the plaintext
  push query excludes those kinds outright. In the **Private room**
  they sync encrypted (below) — the five wire kinds above are still
  untouched.

## Protected records (Dec 10, 2026)

A record in a Protected room carries ONE extra optional key, `protected` —
additive, so `schema` stays 1 (the `isSnippet` precedent). When it is
present, the record's content keys (`text`, `linkTitle`, `image`,
`ocrText`, `file`) are ABSENT and `board` is null: everything
content-bearing is sealed inside the envelope.

```jsonc
"protected": {
  "v": 1,
  "room": "sensitive",                  // sensitive | private
  "kdfSalt": "…",                       // base64, 16 bytes — per-VAULT salt, identical in every envelope
  "iter": 210000,                       // PBKDF2-HMAC-SHA256 iterations
  "nonce": "…",                         // base64, 12 bytes — per record
  "ct": "…",                            // base64 — AES-256-GCM(key, nonce) over the content JSON, tag appended
  "blob": {                             // optional — the clip's bytes, sealed the same way
    "sha256": "…",                      // 64 lowercase hex — sha256 of the CIPHERTEXT; the S3 address (presign route)
    "ext": "png",                       // image ext, or "bin" for Private video/document bytes
    "size": 12345,                      // ciphertext byte length
    "nonce": "…",                       // base64, 12 bytes (base nonce when chunked)
    "chunkSize": 4194304                // optional — present only on chunked media blobs
  }
}
```

- The key is `PBKDF2-HMAC-SHA256(passphrase UTF-8, kdfSalt, iter)` → 32
  bytes, derived on-device from the user's vault passphrase. The salt and
  iteration count travel in every envelope, so any device with the
  passphrase derives the same key. The passphrase and key never leave a
  device; the backend stores ciphertext only.
- The sealed content JSON is `{ text?, linkTitle?, ocrText?, image?,
  file?, video?, document? }` — the record's content keys.
  `image.sha256` inside it is the PLAINTEXT digest (the content
  identity local files are addressed by); the envelope's `blob` block
  addresses the encrypted copy in S3.
- **Private video/document records** (Dec 10, 2026) travel as wire
  kind `"file"` — the kind set is closed, and an unknown kind rejects
  the whole push batch — with exactly one of `video` / `document` in
  the sealed content carrying the true kind, display name, stored
  file name (clip id + true extension), MIME type, plaintext size,
  plaintext sha256, and (video) duration/dimensions when known. No
  thumbnail rides in the content; clients generate posters from the
  bytes. The blob is chunk-sealed: plaintext split into
  `chunkSize`-byte pieces (4 MiB in production), chunk *i* sealed
  AES-256-GCM under the blob base nonce with its last four bytes
  XORed with the big-endian uint32 index, ciphertext object = the
  concatenated chunk outputs (each +16-byte tag), addressed by the
  sha256 of the whole ciphertext and presigned as ext `"bin"`
  (`application/octet-stream`, exact `size` signed, S3
  `x-amz-checksum-sha256` header = base64 of the raw ciphertext
  digest). Plaintext cap 200 MB (209,715,200 bytes; sealed ≤
  210,000,000). Download verifies the ciphertext sha256, every chunk
  tag, and the plaintext sha256 before materializing. A protected
  `"file"` record whose content carries `file` instead is the older
  metadata-only file clip. Full spec for other clients:
  `contract/schema.json` (`privateMedia`, incl. a chunked-blob test
  vector) and the fixtures.
- A protected TOMBSTONE carries no `protected` key and no content —
  a delete is content-free, as with ordinary records.
- A client that cannot open an envelope (no key yet, older build) holds
  the record sealed: never rendered in the open library, never dropped.
- Cross-client test vector (pinned in `contract/schema.json` and asserted
  by both contract suites): passphrase `correct horse battery staple`,
  salt 16×0x07, iter 1000 → key `ad95c12f…873c`; nonce 12×0x03 over
  `{"text":"hunter2"}` → ct `MEjyPziWvBqRPdg2VIRHNwkG+S9+1Ta/8PtsgZXJ+z+SQA==`.
- Full design: `docs/PROTECTED.md`.

## Transport — AWS (live)

Base: `https://ajiilxo2e6.execute-api.us-east-1.amazonaws.com`
Auth: Cognito user-pool JWT (Google + email OTP sign-in; no passwords).
Identity is always the token's `sub` — never a client-supplied user id.

- `POST /sync/push` — body `{ "records": [ <clip record>, … ] }`.
  The server assigns each applied record the next per-user `rev`
  (server-side sequence, not a client cursor) and replies per item:
  `{ id, rev, applied }`, or `{ id, rev: 0, applied: false, error }`.
  Validation (live since Dec 4, 2026): `schema` must be 1, `kind` must be
  one of the five kinds, and a record over ~380 KB is rejected per item
  with `error: "record_too_large"` — it does not fail the batch.
  Conflicts resolve last-writer-wins on `updatedAt`.
- `GET /sync/pull?sinceRev=N` — replies `{ records, latestRev, hasMore,
  nextSinceRev }`; page with `nextSinceRev` while `hasMore` is true.
  Tombstones (`deleted: true`) arrive as records.
- `POST /uploads/presign` — body `{ "sha256", "ext", "action" }` → a
  presigned PUT/GET URL for the content-addressed object. The content
  type is derived server-side from the extension. Private-media blobs
  use `ext: "bin"` with the exact ciphertext `size` in the body; until
  the route speaks `bin`, clients defer media rows (a capability
  probe) and protected image sync is unaffected.
- `DELETE /account` — deletes the user's records, images, and account.

## Local storage (mobile)

expo-sqlite with FTS5 for search; the local store mirrors the record shape
above plus sync bookkeeping (`rev` per record, dirty flags). The engine —
not the UI — owns push/pull ordering, exactly as on the Mac.
