# No Ads Twitch — Experimental

> **Personal experimental project. Use at your own risk.** This fork is not affiliated with Twitch and does not guarantee uninterrupted ad-free playback.

## Candidate status

The development candidate on **work/remaining-audit-fixes** is **1.22.10**. Its userscript metadata intentionally omits @downloadURL and @updateURL so a manual test install cannot silently switch back to the stable main-branch build. The **main** branch and its automatic-update URL are left unchanged until the maintainer explicitly approves publication.

## Install

Install or update with [Violentmonkey](https://violentmonkey.github.io/) using the current published [No Ads Twitch userscript](https://raw.githubusercontent.com/zurgzurg05/legendary-spork/main/No-Ads-Twitch.user.js).

A candidate ZIP produced by the validation workflow is a manual test artifact with automatic updates disabled, not a published release. Do not treat static checks as proof of successful Twitch playback.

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

The candidate-packaging workflow only validates and uploads a temporary GitHub Actions artifact. It does not commit to main, create tags, or publish GitHub releases. A maintainer must separately review live playback results and explicitly approve any publication.

[View repository releases](https://github.com/zurgzurg05/legendary-spork/releases).

## License

See LICENSE.
