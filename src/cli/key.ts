// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// `sessionist key create | show`: the key pair a sealer in an agent's process seals to. The
// private half is made here and stays here; the command prints the two values the agent needs.

import { join } from "node:path";
import { loadConfig } from "../config.js";
import { ensureDataDir } from "../data-dir.js";
import { HASH_SECRET_ENV, PUBLIC_KEY_ENV, type StoredKey, createKey, keysDir, keysFolderProblem, loadKeys } from "../sealed/keys.js";

export const USAGE = `usage: sessionist key create [--json]
       sessionist key show [--json]

A sealer runs in your agent's process and encrypts the content of its spans to
a public key before they are exported. This machine holds the private key and
opens them as they arrive.

  create   make a key pair and a hashing secret, keep the private key in the
           data folder, and print the two values to set in the agent's
           environment
  show     print those two values again, for every key held here

The private key is never printed. Back up the key file to keep a recovery copy:
without it, runs sealed to that key cannot be opened.`;

function environmentLines(key: StoredKey): string[] {
  return [`  ${PUBLIC_KEY_ENV}=${key.publicKey}`, `  ${HASH_SECRET_ENV}=${key.hashSecret}`];
}

function shown(key: StoredKey, dataDir: string): Record<string, string> {
  return { keyId: key.keyId, created: key.created, publicKey: key.publicKey, hashSecret: key.hashSecret, file: join(keysDir(dataDir), `${key.keyId}.json`) };
}

export function key(subcommand: string | undefined, jsonOutput: boolean): void {
  const config = loadConfig();

  if (subcommand === "create") {
    ensureDataDir(config.dataDir);
    const made = createKey(config.dataDir);
    const out = shown(made, config.dataDir);
    if (jsonOutput) {
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    console.log(`Made a key pair for sealed runs. Key id: ${made.keyId}`);
    console.log("\nSet these in the environment of the agent that runs the sealer:\n");
    for (const line of environmentLines(made)) console.log(line);
    console.log(`\nThe private key stays on this machine, readable by you only:\n  ${out["file"]}`);
    console.log("Runs sealed to this key open here as they arrive. Back that file up: without it they cannot be opened.");
    return;
  }

  if (subcommand === "show") {
    const problem = keysFolderProblem(config.dataDir);
    if (problem !== undefined) {
      console.error(`The keys folder cannot be read (${problem}): ${keysDir(config.dataDir)}`);
      process.exitCode = 1;
      return;
    }
    const keys = loadKeys(config.dataDir);
    if (jsonOutput) {
      console.log(JSON.stringify(keys.map((held) => shown(held, config.dataDir)), null, 2));
      return;
    }
    if (keys.length === 0) {
      console.log("No key is held here yet. `sessionist key create` makes one.");
      return;
    }
    keys.forEach((held, index) => {
      if (index > 0) console.log("");
      console.log(`Key id: ${held.keyId}${held.created !== "" ? `   made ${held.created}` : ""}${index === 0 && keys.length > 1 ? "   (newest)" : ""}`);
      for (const line of environmentLines(held)) console.log(line);
    });
    return;
  }

  console.error(USAGE);
  process.exitCode = 1;
}
