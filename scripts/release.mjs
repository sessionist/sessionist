// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// Cuts a release in one command: dates the changelog section, bumps the version (package.json and
// the MCP registry entry, server.json), commits and tags,
// pushes the private remote, publishes the public snapshot, creates the GitHub release from the
// changelog, and publishes to npm, stopping once for the npm one-time code.
//
//   node scripts/release.mjs 0.1.3             the whole cut
//   node scripts/release.mjs 0.1.3 --dry-run   the checks, the build and the tests, then the plan; writes nothing
//
// Every step before the first write must pass, so a cut never stops half done for a reason it
// could have seen at the start. After the private push, a failure prints what remains, by hand.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const PUBLIC_REPO = "sessionist/sessionist";
const PUBLIC_BRANCH = "main";
const PRIVATE_BRANCH = "master";

const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const version = argv.find((a) => !a.startsWith("--"));

function fail(msg) {
  console.error(`release: ${msg}`);
  process.exit(1);
}

/** Runs quietly and returns stdout; throws on a non-zero exit. */
function out(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, TZ: "UTC", ...opts.env },
    stdio: ["ignore", "pipe", opts.quiet ? "ignore" : "inherit"],
  }).trim();
}

/** Runs with the terminal attached, so prompts (the npm one-time code) and progress show. */
function run(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, {
    cwd: ROOT,
    stdio: "inherit",
    env: { ...process.env, TZ: "UTC", ...opts.env },
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) throw new Error(`${cmd} ${args.join(" ")} exited ${String(result.status)}`);
}

function exitStatus(cmd, args) {
  const result = spawnSync(cmd, args, { cwd: ROOT, stdio: "ignore" });
  return result.error !== undefined ? null : result.status;
}

function step(title) {
  console.log(`\n== ${title}`);
}

// 1. The version, and the state the tree must be in.
if (version === undefined) fail("usage: node scripts/release.mjs <version> [--dry-run]");
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(version)) fail(`"${version}" is not a version like 0.1.3`);
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const current = pkg.version;
const numeric = (v) => v.split("-")[0].split(".").map(Number);
const [a, b] = [numeric(version), numeric(current)];
const newer = a[0] !== b[0] ? a[0] > b[0] : a[1] !== b[1] ? a[1] > b[1] : a[2] > b[2];
if (!newer) fail(`${version} is not newer than the current ${current}`);
const tag = `v${version}`;

step(`release ${current} → ${version}${dryRun ? " (dry run)" : ""}`);
const branch = out("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
if (branch !== PRIVATE_BRANCH) fail(`on branch ${branch}; releases are cut from ${PRIVATE_BRANCH}`);
if (out("git", ["status", "--porcelain"]) !== "") fail("working tree is not clean; commit or stash first");
if (exitStatus("git", ["rev-parse", "-q", "--verify", `refs/tags/${tag}`]) === 0) fail(`tag ${tag} already exists`);
if (out("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}`]) !== "") fail(`tag ${tag} already exists on origin`);
console.log(`branch ${branch}, clean, ${tag} unused`);

// 2. The identities every public artifact will carry, checked first and printed on every run. The expected
// logins live in this clone's git config, never in this file: `git config sessionist.releaseLogin <gh login>`
// and `git config sessionist.npmLogin <npm login>`. A machine with several accounts must not guess.
function configured(key) {
  const result = spawnSync("git", ["config", "--get", key], { cwd: ROOT, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : "";
}
function identity(label, actual, expectedKey) {
  const expected = configured(expectedKey);
  if (expected === "") {
    fail(`${label}: set the login every release must use with: git config ${expectedKey} <login> (currently ${actual || "not logged in"})`);
  }
  if (actual === "") fail(`${label}: not logged in; releases are made as ${expected}`);
  if (actual !== expected) fail(`${label}: logged in as ${actual}, but releases are made as ${expected}; switch accounts first`);
  console.log(`${label}: ${actual}`);
}
const gitName = out("git", ["config", "user.name"]);
const gitEmail = out("git", ["config", "user.email"]);
const ghLogin = spawnSync("gh", ["api", "user", "--jq", ".login"], { cwd: ROOT, encoding: "utf8" });
const npmLogin = spawnSync("npm", ["whoami"], { cwd: ROOT, encoding: "utf8" });
console.log(`git commits as: ${gitName} <${gitEmail}>`);
identity("GitHub release (gh)", ghLogin.status === 0 ? ghLogin.stdout.trim() : "", "sessionist.releaseLogin");
identity("npm publish", npmLogin.status === 0 ? npmLogin.stdout.trim() : "", "sessionist.npmLogin");

// 3. The changelog must have something to release under this version.
const changelogPath = join(ROOT, "CHANGELOG.md");
const changelog = readFileSync(changelogPath, "utf8");
const unreleased = /^## Unreleased[ \t]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(changelog);
if (unreleased === null) fail("CHANGELOG.md has no '## Unreleased' section");
const notes = unreleased[1].trim();
if (notes === "") fail("CHANGELOG.md's Unreleased section is empty; nothing to release");
if (new RegExp(`^## ${version.replace(/\./g, "\\.")}( |$)`, "m").test(changelog)) fail(`CHANGELOG.md already has a ${version} entry`);
if (!/\*\*Contracts:\*\*/.test(notes)) fail("the Unreleased section has no Contracts line; add one before cutting");
console.log(`changelog: ${String(notes.split("\n").length)} lines under Unreleased, Contracts line present`);

// The MCP registry entry names the package version it describes, so it moves with every cut.
const serverJsonPath = join(ROOT, "server.json");
const serverJson = JSON.parse(readFileSync(serverJsonPath, "utf8"));
if (serverJson.name !== pkg.mcpName) fail(`server.json is named ${serverJson.name}, but package.json's mcpName is ${pkg.mcpName}`);
if (serverJson.version !== current) fail(`server.json is at ${serverJson.version}, but package.json is at ${current}`);
console.log(`server.json: ${serverJson.name} at ${serverJson.version}`);

// 4. Build, typecheck, tests, and the public-tree scan, all on the tree as it is.
step("build");
run("npm", ["run", "build"]);
step("typecheck");
run("npm", ["run", "typecheck"]);
step("tests");
run("npm", ["test"]);
step("public tree scan (denylist)");
run("node", [join(ROOT, "scripts", "snapshot.mjs"), "--dry-run"]);

const today = new Date().toISOString().slice(0, 10);
const heading = `## ${version} — ${today}`;
const notesFile = join(mkdtempSync(join(tmpdir(), "sessionist-release-")), `release-notes-${version}.md`);
writeFileSync(notesFile, `${notes}\n`);

if (dryRun) {
  step("plan (nothing written)");
  console.log(`  CHANGELOG.md: move Unreleased under "${heading}"`);
  console.log(`  npm version ${version} --no-git-tag-version`);
  console.log(`  server.json: version and every package version to ${version}`);
  console.log(`  git commit -m "Sessionist ${version}" (body: the changelog section); git tag -a ${tag}`);
  console.log(`  git push origin ${PRIVATE_BRANCH} ${tag}`);
  console.log(`  node scripts/snapshot.mjs --push --ref ${tag} --branch ${PUBLIC_BRANCH}`);
  console.log(`  gh release create ${tag} --repo ${PUBLIC_REPO} --title "Sessionist ${version}" --notes-file ${notesFile} --draft`);
  console.log(`  npm publish  (asks for the one-time code)`);
  console.log(`  then you publish the draft release on GitHub once its author reads right`);
  console.log(`\nrelease notes as they would be published: ${notesFile}`);
  process.exit(0);
}

// 5. The writes, in the order that leaves the least to redo if one fails.
const remaining = [
  `node scripts/snapshot.mjs --push --ref ${tag} --branch ${PUBLIC_BRANCH}`,
  `gh release create ${tag} --repo ${PUBLIC_REPO} --title "Sessionist ${version}" --notes-file ${notesFile} --draft`,
  "npm publish",
];
function finished(command) {
  const at = remaining.indexOf(command);
  if (at !== -1) remaining.splice(at, 1);
}
let draftUrl = "";

step("changelog, version, commit, tag");
writeFileSync(changelogPath, changelog.replace(/^## Unreleased[ \t]*\n/m, `## Unreleased\n\n${heading}\n`));
run("npm", ["version", version, "--no-git-tag-version"]);
serverJson.version = version;
for (const entry of serverJson.packages ?? []) entry.version = version;
writeFileSync(serverJsonPath, `${JSON.stringify(serverJson, null, 2)}\n`);
run("git", ["add", "CHANGELOG.md", "package.json", "package-lock.json", "server.json"]);
run("git", ["commit", "-q", "-m", `Sessionist ${version}`, "-m", notes]);
run("git", ["tag", "-a", tag, "-m", `Sessionist ${version}`]);
console.log(`committed ${out("git", ["rev-parse", "--short", "HEAD"])}, tagged ${tag}`);

step("push the private remote");
run("git", ["push", "origin", PRIVATE_BRANCH]);
run("git", ["push", "origin", tag]);

try {
  step("public snapshot");
  run("node", [join(ROOT, "scripts", "snapshot.mjs"), "--push", "--ref", tag, "--branch", PUBLIC_BRANCH]);
  finished(remaining[0]);

  step("GitHub release (draft)");
  // A draft is invisible and notifies nobody until a person publishes it, after checking who it says released it.
  draftUrl = out("gh", [
    "release", "create", tag,
    "--repo", PUBLIC_REPO,
    "--title", `Sessionist ${version}`,
    "--notes-file", notesFile,
    "--draft",
  ]);
  console.log(`draft: ${draftUrl}`);
  finished(remaining[0]);

  step("npm publish");
  run("npm", ["publish"]);
  finished(remaining[0]);
} catch (err) {
  console.error(`\nrelease: ${err instanceof Error ? err.message : String(err)}`);
  console.error(`\n${tag} is committed and pushed privately. Still to do, in this order:`);
  for (const command of remaining) console.error(`  ${command}`);
  process.exit(1);
}

// The registry accepted the version when `npm publish` exited 0, and can take several minutes to list it,
// so listing is checked by hand and not waited for here.
step("done");
console.log(`GitHub release, still a draft: ${draftUrl}`);
console.log(`\nSessionist ${version} is accepted by npm and is on the public repository. Two steps left, yours:`);
console.log(`  1. Check that npm lists it, which can take a few minutes: npm view ${pkg.name}@${version} version`);
console.log(`  2. Open the draft, check that it says released by the right account, and publish it.`);
