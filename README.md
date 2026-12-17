# No Ads Twitch — Experimental

> **Personal experimental project. Not a stable release and not recommended for general use.**
>
> This project is under active development. It may contain bugs, cause playback interruptions, or stop working when Twitch changes its player or APIs. Use it at your own risk.

## Install / update

Install the experimental build using Violentmonkey: [Install No Ads Twitch 1.19.1](https://raw.githubusercontent.com/zurgzurg05/legendary-spork/main/No-Ads-Twitch.user.js).

Once available, install the userscript using Violentmonkey. It will declare this permanent update address:

`https://raw.githubusercontent.com/zurgzurg05/legendary-spork/main/No-Ads-Twitch.user.js`

Violentmonkey can then check this address for future version updates. Reload Twitch after an update.

## Project layout

- `main` — installable userscript and this warning/readme only; updated only after an explicit tested promotion.
- `dev` — full source, regression tests, fixtures, audit reports and development notes.
- GitHub Releases — experimental ZIP snapshots, marked as pre-releases.

## Important

This is an independent project. No ad-free playback is guaranteed. Live playback, Twitch-side ad delivery, and browser-extension interactions must be tested in a real browser.
