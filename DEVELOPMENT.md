# VAFT repository workflow

This repository is intentionally experimental. Do not treat a green mocked regression suite as proof of live Twitch compatibility.

## First-time source import

1. Download the latest VAFT source ZIP from the conversation.
2. Rename it to `VAFT-source.zip`.
3. Open this repository on GitHub and switch to the `dev` branch.
4. Open `source-archives/`, choose **Add file → Upload files**, upload `VAFT-source.zip`, and commit to `dev`.
5. The **Import VAFT source ZIP** workflow safely extracts it, runs `npm test` and `node --check`, then commits the source and keeps a versioned copy under `archives/`.

If the workflow fails, inspect the run under the repository's **Actions** tab. A failed import is not promoted to `main`.

## Promote a tested build

After you have tested a version in Violentmonkey:

1. Open **Actions**.
2. Select **Promote tested VAFT release**.
3. Choose **Run workflow** on `main`.
4. Enter the exact version from the userscript metadata, for example `1.19`.
5. The workflow reruns the full regression suite and syntax check. Only if those pass does it copy the installable userscript to `main` and create a GitHub pre-release containing the ZIP.

The `main` branch is the automatic-update channel. Do not manually upload experimental code there.

## Routine updates

For each new version, repeat the source ZIP upload to `source-archives/VAFT-source.zip`. The import workflow replaces the development source and stores a versioned archive. After browser testing, run the promotion workflow.

## Safety

- Never upload logs containing Twitch tokens, cookies, device/session IDs, or full signed URLs.
- Never commit browser profiles or local settings.
- Do not remove the experimental warning from the installable README.
