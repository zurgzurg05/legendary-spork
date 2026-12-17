# No Ads Twitch — Development

> **Experimental personal project. Not a stable release and not recommended for general use.**

This branch holds the working project: userscript source, regression tests, fixtures, build notes and audit reports. It is not the automatic-update channel.

## Current baseline

- Baseline release: VAFT 1.19.
- Installable channel: `main`.
- Development channel: `dev`.
- Development userscript filename: `No-Ads-Twitch-VERSION.user.js`.
- Regression suite: dependency-free Node.js tests from the separate 1.14.1 test kit, updated across later releases.

## Local validation

Requires Node.js. From the repository root:

```sh
npm test
node --check No-Ads-Twitch-1.19.user.js
```

Tests use mocked browser/Twitch APIs. They cannot establish real playback or guarantee behavior against live Twitch ad delivery.

## Development workflow

1. Make changes on `dev`.
2. Add or update regression tests for every bug fix.
3. Run the full suite and syntax checks.
4. Test the ZIP in a real browser.
5. Only promote a tested build to `main`.
6. Mark GitHub releases as pre-releases while the project remains experimental.

Do not promote unfinished changes to `main`: Violentmonkey checks the installable userscript there for updates.

## Privacy and security

- Do not commit Twitch cookies, OAuth tokens, request URLs containing tokens, browser profiles, or personal logs.
- Avoid third-party proxies.
- Keep test fixtures sanitized and free of session identifiers.

## Legal

See `LICENSE.txt`. This is an independent project and is not affiliated with Twitch.
