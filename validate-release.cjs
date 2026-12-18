#!/usr/bin/env node
"use strict";

// Static and pure-logic release gate. This does not emulate Twitch or prove live playback.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const [scriptPath, expectedVersion] = process.argv.slice(2);
if (!scriptPath || !expectedVersion) {
  console.error("Usage: node validate-release.cjs <userscript-path> <expected-version>");
  process.exit(2);
}
if (!/^\d+(\.\d+)*$/.test(expectedVersion)) {
  throw new Error("Expected version must contain numeric dot-separated components.");
}

const source = fs.readFileSync(scriptPath, "utf8");
const versionMatch = source.match(/^\/\/ @version\s+(\d+(?:\.\d+)*)\s*$/m);
assert.ok(versionMatch, "userscript must contain one valid @version field");
assert.equal(versionMatch[1], expectedVersion, "userscript @version must match the requested release");

const metadata = new Map(
  [...source.matchAll(/^\/\/ @([A-Za-z][A-Za-z0-9-]*)\s+(.+)$/gm)]
    .map((match) => [match[1], match[2].trim()])
);
for (const key of ["name", "namespace", "version", "description", "downloadURL", "updateURL", "match", "run-at", "grant", "license"]) {
  assert.ok(metadata.has(key), `missing userscript metadata: @${key}`);
}
assert.equal(metadata.get("downloadURL"), metadata.get("updateURL"), "@downloadURL and @updateURL must match");
assert.match(metadata.get("downloadURL"), /^https:\/\/raw\.githubusercontent\.com\/zurgzurg05\/legendary-spork\/main\/No-Ads-Twitch\.user\.js$/, "stable update URL must target this repository's main userscript");
assert.equal(metadata.get("grant"), "none", "installable build must not request userscript grants");
assert.equal(metadata.get("license").toLowerCase(), "mit", "userscript must retain its MIT license metadata");

assert.doesNotThrow(() => new vm.Script(source, { filename: scriptPath }), "userscript must parse as JavaScript");

const requiredContracts = [
  ["bypass list is shared with the worker", /manuallyBypassedChannels:\$\{JSON\.stringify\(\[\.\.\.manuallyBypassedChannels\]\)\}/],
  ["worker checks the shared bypass list", /__vaftShared\.manuallyBypassedChannels\.includes/],
  ["bypassed page keeps hooks installed", /VAFT hooks will remain installed but pass through manually bypassed channel/],
  ["signed-in warm pool has an independent setting", /WarmSignedInBackupPool/],
  ["warm Source discovery pauses while the page is hidden", /async function pollSourceDiscoverySessions\(streamInfo\) \{\s*if \(state\.PageHidden \|\|/],
  ["page visibility is relayed to the worker", /postTwitchWorkerMessage\("UpdatePageVisibility", state\.PageHidden\)/],
  ["initial visibility is sent after hook setup", /state\.PageHidden = !!document\.hidden;\s*postTwitchWorkerMessage\("UpdatePageVisibility", state\.PageHidden\);/],
  ["worker logs warm discovery pause/resume", /Warm Source discovery " \+ \(state\.PageHidden \? "paused" : "resumed"\)/],
  ["GraphQL relay omits ambient browser credentials", /credentials: "omit"/],
  ["playlist alignment is shared in both directions", /function alignPlaylistMediaSequence\(targetText, referenceText/],
  ["backup playlist is aligned to native timeline", /alignPlaylistMediaSequence\(backup\.m3u8, textStr/],
  ["native playlist is aligned back to the last served backup timeline", /alignPlaylistMediaSequence\(textStr, streamInfo\.LastServedPlaylist, "native-return"/],
  ["served backup timeline is retained", /streamInfo\.LastServedPlaylist = textStr/],
  ["speculative PS4 cold-start override is absent", /^(?![\s\S]*PS4_COLD_START_WINDOW_MS)[\s\S]*$/],
  ["PS4 priority remains preroll-specific", /if \(state\.Ps4Backup\) \{\s*if \(!brk\.IsMidroll\) \{\s*types\.unshift\("site-ps4"\)/],
  ["static innerHTML assignment is absent", /^(?![\s\S]*\.innerHTML\s*=)[\s\S]*$/],
  ["debug logger supports lazy message construction", /if \(args\.length === 1 && typeof args\[0\] === "function"\)/]
];
for (const [description, pattern] of requiredContracts) {
  assert.match(source, pattern, description);
}

const helperStart = source.indexOf("  function getPlaylistMediaSequence(");
const helperEnd = source.indexOf("\n  var BACKUP_SEARCH_MAX_WAIT_MS", helperStart);
assert.ok(helperStart >= 0 && helperEnd > helperStart, "sequence helper section must be present");
const helperSource = source.slice(helperStart, helperEnd);
const helperContext = { debugLog: () => {} };
vm.runInNewContext(
  helperSource + "\nthis.__sequenceHelpers = { getPlaylistMediaSequence, getPlaylistProgramDateTimeline, alignPlaylistMediaSequence };",
  helperContext,
  { filename: "sequence-helpers.test.js" }
);
const { getPlaylistMediaSequence, alignPlaylistMediaSequence } = helperContext.__sequenceHelpers;

function makePlaylist(sequence, startMs, options = {}) {
  const { withProgramDateTime = true, count = 4, durationSeconds = 2 } = options;
  const lines = ["#EXTM3U", `#EXT-X-MEDIA-SEQUENCE:${sequence}`];
  for (let i = 0; i < count; i++) {
    if (withProgramDateTime) {
      lines.push("#EXT-X-PROGRAM-DATE-TIME:" + new Date(startMs + i * durationSeconds * 1000).toISOString());
    }
    lines.push(`#EXTINF:${durationSeconds.toFixed(1)},`, `segment-${i}.ts`);
  }
  return lines.join("\n");
}
const t0 = Date.parse("2026-12-18T00:00:00.000Z");
const native = makePlaylist(1000, t0);
const backup = makePlaylist(5000, t0);

assert.equal(getPlaylistMediaSequence(alignPlaylistMediaSequence(backup, native, "test-forward", {})), 1000,
  "backup playlist should adopt the native sequence when program times match");
assert.equal(getPlaylistMediaSequence(alignPlaylistMediaSequence(native, backup, "test-return", {})), 5000,
  "native return playlist should adopt the last served backup sequence when program times match");

const shiftedReference = makePlaylist(700, t0 + 4000, { count: 3 });
const shiftedTarget = makePlaylist(100, t0, { count: 5 });
assert.equal(getPlaylistMediaSequence(alignPlaylistMediaSequence(shiftedTarget, shiftedReference, "test-overlap", {})), 698,
  "partially overlapping sliding windows should align using the shared segment index");

const missingPdt = makePlaylist(77, t0, { withProgramDateTime: false });
assert.equal(getPlaylistMediaSequence(alignPlaylistMediaSequence(missingPdt, native, "test-no-pdt", {})), 77,
  "alignment must not guess when program-date-time is missing");

const noOverlap = makePlaylist(88, t0 + 60_000);
assert.equal(getPlaylistMediaSequence(alignPlaylistMediaSequence(noOverlap, native, "test-no-overlap", {})), 88,
  "alignment must not guess when playlists have no common program time");

const lowSequenceReference = makePlaylist(1, t0);
const invalidNegative = makePlaylist(3, t0 - 6000, { count: 4 });
assert.equal(getPlaylistMediaSequence(alignPlaylistMediaSequence(invalidNegative, lowSequenceReference, "test-negative", {})), 3,
  "alignment must not create negative media sequence values");

const malformed = "#EXTM3U\n#EXTINF:2.0,\nsegment.ts";
assert.equal(alignPlaylistMediaSequence(malformed, native, "test-no-sequence", {}), malformed,
  "playlist without a media sequence must be preserved byte-for-byte");

console.log(`Validated No Ads Twitch ${expectedVersion}: metadata, JavaScript syntax, bypass, polling, privacy, DOM, PS4 and bidirectional sequence contracts passed.`);
