# No Ads Twitch — Development

> **Personal experimental project. Not a stable release.** This fork is not affiliated with Twitch and cannot guarantee uninterrupted ad-free playback.

This branch is the source-of-truth for development. The installable Violentmonkey update channel is `main`.

## Current baseline

- Development baseline: **VAFT 1.22.8**.
- Canonical development source: `src/No-Ads-Twitch.user.js`.
- Versioned build: `No-Ads-Twitch-1.22.8.user.js`.
- Static checks: dependency-free Node.js scripts; no npm dependencies are required.
- Install/update channel: `main`.

## Local validation

Requires Node.js 22 or newer. From the repository root:

```sh
npm test
node --check src/No-Ads-Twitch.user.js
```

The tests check userscript syntax, metadata, source/version consistency, and the release contracts. They are static checks, not a Twitch browser simulation; passing them does not prove live playback compatibility.

## Development and release workflow

1. Make changes to `src/No-Ads-Twitch.user.js`.
2. Add regression checks for behavior changes and update the versioned build.
3. Run `npm test` and the syntax check.
4. Test the exact userscript in a real browser with Violentmonkey.
5. Only then run **Promote tested No Ads Twitch release** from Actions on `main`.
6. The promotion workflow validates the version, builds or uses the ZIP, updates the installable script and README, and creates or updates a GitHub pre-release.

The `main` branch is the automatic-update channel. Do not push untested development code directly to it.

## Privacy and security

- Do not commit Twitch cookies, OAuth tokens, signed URLs, device IDs, session identifiers, browser profiles, or personal logs.
- Do not add third-party proxies or request permissions the userscript does not need.
- Keep test fixtures sanitized.

## Legal

See [LICENSE](LICENSE). This is an independent project and is not affiliated with Twitch.
