# No Ads Twitch — Experimental

> **Personal experimental project. Use at your own risk.** This fork is not affiliated with Twitch and does not guarantee uninterrupted ad-free playback.

## Install

Install or update with [Violentmonkey](https://violentmonkey.github.io/) using the userscript URL:

[Install No Ads Twitch](https://raw.githubusercontent.com/zurgzurg05/legendary-spork/main/No-Ads-Twitch.user.js)

The install URL always points to the latest version published on the `main` branch. The reviewed build in this branch is **1.22.8**; it becomes the installable version only after this branch is merged into `main`.

## What it does

The userscript hooks Twitch's player and playlist requests, filters stitched-ad segments, and can use alternate Twitch playback sessions as backups. It also includes player recovery and diagnostic logging.

Playback behavior depends on Twitch's current implementation and can change without notice. A successful syntax or static validation check is not proof of live playback compatibility.

## Privacy and troubleshooting

- Do not share logs containing signed URLs, access tokens, cookies, device IDs, or session identifiers.
- The userscript does not ask you to provide Twitch credentials.
- To troubleshoot, enable the debug log and share only sanitized excerpts around the affected ad break.

## Releases

[View experimental releases](https://github.com/zurgzurg05/legendary-spork/releases). Experimental ZIPs and release notes are published as pre-releases.

## License

See [LICENSE](LICENSE).
