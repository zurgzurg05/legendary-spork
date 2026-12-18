#!/usr/bin/env node
"use strict";

// Static development tests. These validate syntax, version consistency, and
// release contracts; they do not emulate Twitch or prove live playback.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = __dirname;
const versionedScripts = fs.readdirSync(root)
  .filter((name) => /^No-Ads-Twitch-\d+(?:\.\d+)*\.user\.js$/.test(name))
  .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
assert.ok(versionedScripts.length, "No versioned No-Ads-Twitch userscript found");

const releaseScript = path.join(root, versionedScripts[versionedScripts.length - 1]);
const sourceScript = path.join(root, "src", "No-Ads-Twitch.user.js");
const validator = path.join(root, "validate-release.cjs");
assert.ok(fs.existsSync(sourceScript), "src/No-Ads-Twitch.user.js is missing");
assert.ok(fs.existsSync(validator), "validate-release.cjs is missing");

function readVersion(file) {
  const text = fs.readFileSync(file, "utf8");
  const match = text.match(/^\/\/ @version\s+(\d+(?:\.\d+)*)\s*$/m);
  assert.ok(match, `Missing or invalid @version in ${file}`);
  return { text, version: match[1] };
}

const release = readVersion(releaseScript);
const source = readVersion(sourceScript);
assert.equal(source.version, release.version, "versioned release and src userscript versions differ");

for (const file of [releaseScript, sourceScript]) {
  const result = spawnSync(process.execPath, [validator, file, release.version], {
    cwd: root,
    encoding: "utf8"
  });
  if (result.status !== 0) {
    process.stderr.write(result.stdout || "");
    process.stderr.write(result.stderr || "");
    throw new Error(`Release contract validation failed for ${path.relative(root, file)}`);
  }
  process.stdout.write(result.stdout);
}

console.log(`Development checks passed for No Ads Twitch ${release.version}.`);
console.log("Note: static validation does not prove live Twitch playback compatibility.");
