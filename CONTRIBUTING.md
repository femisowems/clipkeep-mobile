# Contributing to ClipKeep Mobile

The Expo/RN house rules live in `AGENTS.md` — read it first. This file
covers the workflow around the code.

## Workflow

1. Branch from `main`: `feature/<short-name>` (or `fix/<short-name>`).
2. Make the change. Install packages **only** with
   `npx expo install <package>` — never `npm add` / `yarn add`, which can
   pull SDK-incompatible versions.
3. Run the gate locally before pushing:
   ```sh
   npx tsc --noEmit
   npx expo lint
   ```
4. Open a PR into `main`, fill in the PR template, and merge only when
   CI is green.
5. Small docs-only fixes may be pushed directly to `main`; anything
   that touches code goes through a PR.

Commit messages say **what** changed and **why**, in the first line.
Example: `Web sessions persist across refresh (localStorage fallback;
native keeps SecureStore)`.

## Expo version discipline

Expo ships breaking changes every SDK. Before writing code against an
Expo, EAS, or React Native API:

1. Read the `expo` version in `package.json` (currently SDK 58).
2. Use the matching versioned docs:
   https://docs.expo.dev/versions/v58.0.0/ — not the `latest` docs and
   not memory.
3. SDK upgrades are deliberate, manual projects. Dependabot is
   configured to never propose an Expo/React/React Native major bump;
   don't merge one from any other source without a planned migration.

## Native code

- Routes live in `src/app/`; everything else lives outside it.
- Never create or hand-edit `ios/` or `android/` — they are generated
  (Continuous Native Generation). Configure native behaviour in
  `app.json` and config plugins.
- Expo Go only bundles its own native modules. A library with native
  code needs a development build (`npx expo run:android` or an EAS dev
  profile) — flag that in the PR when you add one.

## Sync contract

The wire format is documented in `docs/SYNC-SCHEMA.md`. The source of
truth is `lambda/shared.ts` in `femisowems/clipkeep-backend`. Contract
changes land in the backend, this repo, and the Mac repo together.

## Secrets

Never commit signing material (`*.jks`, `*.keystore`, `*.p8`,
`*.mobileprovision`, `credentials.json`, `google-services.json`,
`GoogleService-Info.plist`) or a plain `.env`. The `.gitignore` blocks
them — keep it that way.
