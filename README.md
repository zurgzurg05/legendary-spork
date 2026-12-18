# No Ads Twitch — Experimental

> **Personal experimental project. Use at your own risk.** This fork is not affiliated with Twitch and does not guarantee uninterrupted ad-free playback.

## Candidate status

**No Ads Twitch 1.22.10** is now the published main-branch version. The userscript's `@downloadURL` and `@updateURL` both point to the stable main-branch script, so Violentmonkey can install and update it normally.

## Install

Install or update with [Violentmonkey](https://violentmonkey.github.io/) using the current published [No Ads Twitch userscript](https://raw.githubusercontent.com/zurgzurg05/legendary-spork/main/No-Ads-Twitch.user.js).

The validation workflow runs syntax and static regression checks and produces a temporary ZIP artifact. It does not create a GitHub release. Static checks are not proof of successful Twitch playback.

## What it does

The userscript hooks Twitch's player and playlist requests, filters stitched-ad segments, and can use alternate Twitch playback sessions as backups. It includes player recovery, optional Source discovery, and diagnostic logging.

Backup and native playlist sequence alignment is attempted only when the playlists contain matching PROGRAM-DATE-TIME values. When that evidence is unavailable or inconsistent, the script leaves the media sequence unchanged rather than guessing.

## Security and privacy notes

- The userscript declares @grant none and does not ask the user to enter Twitch credentials.
- The page/worker integration may capture relevant Twitch request headers in memory (including authorization and integrity-related headers) to request alternate playback tokens from Twitch's official GraphQL endpoint. The relay is POST-only and explicitly uses credentials omit; this does **not** mean the script never handles authentication-related values.
- Playlist and media-segment URLs are obtained from Twitch playback manifests. Consequently, requests can go to Twitch's dynamically selected CDN hosts; the source does not enforce a short, fixed allowlist for every HLS media host.
- Twitch's media worker is instrumented so its existing Twitch-provided worker source can continue running with the ad-handling hooks. This involves evaluating that original worker source in the worker context; it should not be described as “no eval” or as an absence of worker instrumentation.
- The ad-block status banner is constructed with DOM APIs and textContent, not an innerHTML assignment.
- Do not share logs containing signed URLs, access tokens, cookies, device IDs, authorization values, or session identifiers.

## Testing and releases

The dependency-free validator checks JavaScript syntax, metadata, important static contracts, and the bidirectional sequence-mapping helper against synthetic playlists. It does not emulate Twitch, validate live ad behavior, or prove smooth playback across real ad transitions.

The candidate-validation workflow runs on main and the isolated development branch. It only validates and uploads a temporary GitHub Actions artifact; it does not create tags or GitHub releases. The stable userscript is installed from the main-branch URL above.

[View repository releases](https://github.com/zurgzurg05/legendary-spork/releases).

## License

See LICENSE.
