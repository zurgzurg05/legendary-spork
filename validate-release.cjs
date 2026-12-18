#!/usr/bin/env node
"use strict";

// Dependency-free release contract checks for the installable userscript.
// This is a static gate; it does not emulate Twitch or prove live playback.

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
for (const key of ["name", "namespace", "version", "description", "downloadURL", "updateURL", "match", "run-at", "grant"]) {
  assert.ok(metadata.has(key), `missing userscript metadata: @${key}`);
}
assert.equal(metadata.get("downloadURL"), metadata.get("updateURL"), "@downloadURL and @updateURL must match");
assert.equal(metadata.get("grant"), "none", "installable build must not request userscript grants");
assert.match(metadata.get("downloadURL"), /^https:\/\/raw\.githubusercontent\.com\//, "install/update URL must use raw.githubusercontent.com");

assert.doesNotThrow(() => new vm.Script(source, { filename: scriptPath }), "userscript must parse as JavaScript");

// Guard the specific fixes introduced in the current reviewed maintenance line.
const requiredContracts = [
  ["bypass list is shared with the worker", /manuallyBypassedChannels:\$\{JSON\.stringify\(\[\.\.\.manuallyBypassedChannels\]\)\}/],
  ["worker checks the shared bypass list", /__vaftShared\.manuallyBypassedChannels\.includes/],
  ["bypassed page keeps hooks installed", /VAFT hooks will remain installed but pass through manually bypassed channel/],
  ["signed-in warm pool has an independent setting", /WarmSignedInBackupPool/],
  ["PS4 has a bounded cold-start priority", /PS4_COLD_START_WINDOW_MS/],
  ["backup alignment uses program-date-time", /function alignBackupMediaSequence\([\s\S]*?PROGRAM-DATE-TIME/],
  ["warm Source discovery pauses while the page is hidden", /async function pollSourceDiscoverySessions\(streamInfo\) \{\s*if \(state\.PageHidden \|\|/],
  ["page visibility is relayed to the worker", /postTwitchWorkerMessage\("UpdatePageVisibility", state\.PageHidden\)/],
  ["initial visibility is sent after hook setup", /state\.PageHidden = !!document\.hidden;\s*postTwitchWorkerMessage\("UpdatePageVisibility", state\.PageHidden\);/],
  ["worker logs warm discovery pause/resume", /Warm Source discovery " \+ \(state\.PageHidden \? "paused" : "resumed"\)/],
  ["worker GraphQL fetch explicitly omits browser cookies", /credentials: "omit"/]
];
for (const [description, pattern] of requiredContracts) {
  assert.match(source, pattern, description);
}

console.log(`Validated No Ads Twitch ${expectedVersion}: metadata, JavaScript syntax, and release contracts passed.`);
