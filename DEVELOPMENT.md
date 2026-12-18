# VAFT repository workflow

This repository is intentionally experimental. Static validation is useful, but it is not proof of live Twitch compatibility.

## Source of truth

- Edit `src/No-Ads-Twitch.user.js`.
- Keep a versioned top-level build named `No-Ads-Twitch-VERSION.user.js`.
- Keep the userscript `@version`, maintenance comment, startup log, and runtime compatibility marker synchronized.
- The committed versioned script and the canonical source must carry the same version.

## Local checks

Requires Node.js 22 or newer:

```sh
npm test
node --check src/No-Ads-Twitch.user.js
```

`npm test` invokes `test-development.cjs`, which checks source/version consistency and runs `validate-release.cjs` against both the versioned build and canonical source. It uses only Node.js built-ins and installs no dependencies.

These checks validate syntax, metadata, and selected static contracts. They do not emulate Twitch, test real ad delivery, or guarantee the player will switch cleanly.

## Import a source ZIP

1. Upload the source ZIP to `source-archives/VAFT-source.zip` on `dev`.
2. The **Import No Ads Twitch source ZIP** workflow validates archive paths, imports the highest-version recognized userscript, and writes both `src/No-Ads-Twitch.user.js` and the versioned top-level build.
3. It copies the ZIP under `archives/`, runs `npm test` and `node --check`, then commits the import only when validation passes.

Inspect failed workflow runs under the repository's Actions tab. An import is not automatically promoted to `main`.

## Promote a tested build

After testing a version in Violentmonkey:

1. Open **Actions**.
2. Select **Promote tested No Ads Twitch release**.
3. Run it on `main` and enter the exact numeric dotted version, such as `1.22.8`.
4. The workflow validates the versioned file and static release contracts before it has write permission.
5. The promotion job updates the installable userscript and README, then creates or updates the corresponding experimental pre-release.

The workflow is designed to be re-runnable after a partial failure: an already-published main file is not committed again, and an existing release has its asset replaced. This is recovery-friendly, not a transactional/atomic release across Git and GitHub Releases.

## Safety

- Never upload logs containing Twitch tokens, cookies, device/session IDs, or full signed URLs.
- Never commit browser profiles or local settings.
- Keep the experimental warning and the limitations of static tests visible.
