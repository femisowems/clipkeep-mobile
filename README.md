<p align="center">
  <img src="logo-lockup.svg" width="160" alt="ClipKeep app icon">
</p>

<h1 align="center">ClipKeep Mobile</h1>

<p align="center"><strong>Everything you copy, kept — on your phone, in sync with your Mac.</strong></p>

<p align="center">
  <a href="https://github.com/femisowems/clipkeep-mobile/actions/workflows/ci.yml"><img src="https://github.com/femisowems/clipkeep-mobile/actions/workflows/ci.yml/badge.svg" alt="Build status"></a>
  <a href="https://github.com/femisowems/clipkeep-mobile/releases"><img src="https://img.shields.io/badge/version-v1.0.0-e4572e" alt="Latest version"></a>
  <a href="https://github.com/femisowems/clipkeep-mobile/blob/main/LICENSE"><img src="https://img.shields.io/github/license/femisowems/clipkeep-mobile" alt="License"></a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/femisowems/clipkeep/main/clipkeep-what-is.gif" width="720" alt="What ClipKeep is — everything you copy, kept.">
</p>

<p align="center">
  <img src="docs/screenshots/gallery.png" width="480" alt="ClipKeep Mobile Gallery in Midnight theme: search, All clips / Pinned / Boards / Snippets summary cards, and the Sensitive and Private Protected rooms strip">
</p>

<p align="center">
  <img src="docs/screenshots/protected.png" width="260" alt="ClipKeep Mobile Protected rooms locked screen: Sensitive and Private rooms behind one vault unlock">
</p>

ClipKeep for iOS and Android — the React Native companion to
[ClipKeep for Mac](https://github.com/femisowems/clipkeep). A
boards-first gallery (Design C) for the clips you deliberately save
from your phone, synced with your Mac through the ClipKeep cloud
backend. Your clips — text, links, colours, images — follow you
between devices; nothing is captured passively, ever.

> **Status (Dec 6, 2026):** working and in daily use on Android.
> All three slices are built and verified on a real device —
> sign-in + sync, deliberate capture, and the Design C gallery
> with boards and pins. Google sign-in and share-sheet image
> capture are in. The current build (real ClipKeep logo icon) is
> published as
> [release v1.0.0](https://github.com/femisowems/clipkeep-mobile/releases/tag/v1.0.0);
> JavaScript fixes arrive over the air. iOS reuses this codebase
> and comes later (it needs the paid Apple Developer Program).

## Download

Android: grab the APK from
[GitHub Releases](https://github.com/femisowems/clipkeep-mobile/releases)
(the latest preview build) and open it on your phone. Installing
over an existing ClipKeep keeps your clips and sign-in. Builds
are also listed on the
[Expo builds page](https://expo.dev/accounts/starterdev/projects/clipkeep-mobile/builds).

## Why "deliberate capture"?

Mobile operating systems give apps **no background clipboard
access** — on either platform. So ClipKeep Mobile is a deliberate-
capture companion by design:

- **＋ Save clipboard** — copy something anywhere, open ClipKeep,
  tap the button. Text is classified the way the Mac's funnel does
  it: a whole-string colour literal becomes a colour clip, a lone
  URL becomes a link, anything else is text. Images are stored
  content-addressed (SHA-256 of the bytes).
- **Share sheet** — ClipKeep is an Android share target (text,
  URLs, and images); share from any app and the clip lands in the
  gallery, synced. *(Share target exists only in development /
  preview builds — Expo Go has no share target.)*
- **The gallery** — the Design C home: search across clip text,
  link titles, source apps, and text inside images; All / Pinned /
  Boards summary cards; a two-column grid of tiles by kind: text
  previews, link title + domain, colour swatches, image thumbnails
  (fetched on presigned URLs), file name + size. Tap a tile for the
  detail view with Copy / Pin / Board / Delete actions; pins ride
  at the top, and the grid filters by board.

Secret-looking clips are never synced — the same rule the Mac
enforces; they stay on the device that captured them.

## Sync, in one paragraph

The phone keeps a local copy of everything in **expo-sqlite** and
syncs against the AWS backend (the same one the Mac uses —
Cognito + API Gateway + Lambda + DynamoDB + S3). Push sends
locally-captured clips flagged *dirty*; image bytes go straight to
S3 on presigned PUTs, never through the API. Pull is a delta feed
ordered by a **server-assigned revision counter** (`rev`), so
devices converge without trusting client clocks; conflicts resolve
last-writer-wins per clip, with the server's version returned for
reconciliation. The wire contract is vendored in
[docs/SYNC-SCHEMA.md](docs/SYNC-SCHEMA.md); its source of truth is
the backend's `lambda/shared.ts`. A zero-dependency contract
test (`npm run test:contract`) pins the record schema, the push
caps, and the serializer against that contract in CI.

## Device linking

Settings → Linked Devices links this phone directly to
ClipKeep on a Mac over the same Wi-Fi — no account, nothing
stored in ClipKeep's cloud, no backup. Pairing is an
8-character code (QR as the shortcut) plus four confirm
words checked on both screens; after that the devices
remember each other and sync the whole library — Protected
rooms sealed — whenever both apps are open on the same
Wi-Fi. The protocol is specified in
[docs/DEVICE-LINKING.md](docs/DEVICE-LINKING.md) and pinned
by `npm run test:link`; the native half (Bonjour + TCP) is
the local Expo module in `modules/clipkeep-link`, so
linking needs a native build, not just an OTA update.

## Sign-in

Passwordless, same as everywhere in ClipKeep:

- **Email one-time code** — enter your email, get a 6-digit code,
  done. The account is created when the first code completes.
- **Use the email your ClipKeep account was created with.** The
  pool's native email-code identity and a Google-federated identity
  with the same address are *different users* with different clip
  libraries — codes are only ever sent to the native identity's
  mailbox.
- **Continue with Google** — hosted sign-in (code + PKCE) with
  the Google account you use on the Mac. Use the same identity on
  phone and Mac, or the clip libraries differ.
- Sessions persist on-device (SecureStore on native,
  localStorage on web) with refresh-token rotation; a revoked
  refresh token signs out and wipes the local store, a transient
  network failure does not.

## Stack

- **React Native 0.88 + Expo SDK 58**, TypeScript strict, Expo
  Router (file routes in `src/app/`)
- **expo-sqlite** — local clip store + sync watermark
- **expo-secure-store** — session tokens on native
- **expo-clipboard**, **expo-crypto**, **expo-file-system** —
  capture, content hashing, on-device image files
- **expo-share-intent** — the Android share target
- No `ios/` or `android/` in git — Continuous Native Generation
  (prebuild) creates them per build

## Running it

```sh
npm install
npx expo start --tunnel   # then scan the QR
```

Three ways to run, three different animals:

| Route | What it is | Limits |
|---|---|---|
| **Expo Go** | Fastest for UI work; scan the QR from Metro | No share target; Google sign-in can't redirect back |
| **Development build** | A native shell with our modules; loads JS from Metro | Needs the dev server running — it is *not* standalone |
| **Preview build** | The real standalone app; JS embedded | Install the APK and it just opens, anywhere |

With `expo-dev-client` installed, Metro starts in dev-build mode —
press `s` in the Metro terminal (or start with `--go`) to get an
Expo Go QR. After any pull that changes `package.json`, run
`npm install` before starting Metro or building.

## Building (EAS)

Builds run on Expo's cloud (EAS) under the **@starterdev** org.

- **From your Mac:** `npx eas-cli@latest build --profile
  development|preview --platform android`
- **From GitHub (one click):** Actions → **EAS Build** → Run
  workflow, pick a profile + platform. Needs the `EXPO_TOKEN`
  repo secret (already set).
- Profiles live in `eas.json`: `development` (dev client, APK),
  `preview` (standalone, APK), `production` (app bundle).
- `android.package` is set in `app.json`
  (`com.starterdev.clipkeepmobile`) — non-interactive EAS builds
  refuse to run without it.
- **Over-the-air updates:** every push to `main` publishes an EAS
  Update to the `preview` channel (`.github/workflows/eas-update.yml`);
  installed preview builds pick JS-only fixes up on the next
  launch. Native changes still need a full build.
- **GitHub Releases:** the EAS Build workflow finishes by
  attaching the APK of every preview/production Android build to
  a GitHub release tagged `mobile-v<version>-<run number>`.

## Repo rules

- `main` is protected: changes land by pull request with the
  `check` CI job green (typecheck + lint). No direct pushes, no
  force pushes.
- Before calling anything done: `npx tsc --noEmit` and
  `npx expo lint` must pass. See [AGENTS.md](AGENTS.md) and
  [CONTRIBUTING.md](CONTRIBUTING.md).
- Expo ships breaking changes per SDK — check the version in
  `package.json` and use the matching versioned docs before
  writing Expo/RN API code. Install packages with
  `npx expo install`, never `npm add`.
- Dependabot watches npm + GitHub Actions; Expo/RN majors are
  manual by design.

## The other ClipKeep repo

- [clipkeep](https://github.com/femisowems/clipkeep) — the Mac app

The AWS backend (Cognito, the sync API, DynamoDB, S3) is private.
