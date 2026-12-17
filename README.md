# TwitchAdSolutions VAFT — Experimental

> **Personal experimental build. Not a stable release and not recommended for general use.**
>
> This project is under active development. It may contain bugs, cause playback interruptions, or stop working when Twitch changes its player or APIs. Use it at your own risk.

## Install / update

Install the userscript using Violentmonkey:

[Install VAFT (experimental)](https://raw.githubusercontent.com/zurgzurg05/legendary-spork/main/TwitchAdSolutions-VAFT.user.js)

The script declares this same permanent raw URL as its `@updateURL` and `@downloadURL`, so Violentmonkey can check for updates. Updates are published to `main` only after the project maintainer has run the regression checks and chosen to promote a build.

After an update, reload Twitch.

## Project status

- Experimental personal fork.
- The `main` branch contains only the installable userscript, this warning/readme, and the license.
- The `dev` branch contains the working source, regression tests, fixtures, and development documentation.
- GitHub releases are intended for explicitly marked experimental ZIP snapshots.

## Important

This is not affiliated with Twitch. No ad-free playback is guaranteed. Live playback, Twitch-side ad delivery, and browser-extension interactions must be tested in a real browser.
