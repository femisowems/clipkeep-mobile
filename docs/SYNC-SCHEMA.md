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
- **Secrets never sync.** Clips the Mac flags as secrets stay on-device.
- **Videos never sync (mobile, v1).** A shared video is stored on the
  phone in a local-only payload shape (`kind: "video"` in the phone's
  store only — see `VideoClip` in `src/lib/types.ts`). It is not a
  record in this contract: the kind does not exist on the wire, the
  push queries exclude it by kind, and the bytes never leave the
  device. This is a local-store matter, not a contract change — the
  five wire kinds above are untouched.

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
- `POST /uploads/presign` — body `{ "ext": "png" }` → a presigned PUT URL
  for the image bytes and the content-addressed key to reference in the
  record's `image.file`. The content type is derived server-side from the
  extension.
- `DELETE /account` — deletes the user's records, images, and account.

## Local storage (mobile)

expo-sqlite with FTS5 for search; the local store mirrors the record shape
above plus sync bookkeeping (`rev` per record, dirty flags). The engine —
not the UI — owns push/pull ordering, exactly as on the Mac.
