// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// The keys this machine holds for opening sealed runs: one file per key pair under keys/ in the
// data folder, readable by the user only. A sealer in the agent's process is given the public
// key and the hashing secret; the private key never leaves this folder.

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { N_KEY_BYTES, generateKeyPair, publicKeyOf } from "./hpke.js";

export const PUBLIC_KEY_ENV = "SESSIONIST_SEAL_PUBLIC_KEY";
export const HASH_SECRET_ENV = "SESSIONIST_SEAL_HASH_SECRET";

const PUBLIC_KEY_PREFIX = "sessionist_pk1_";
const HASH_SECRET_PREFIX = "sessionist_hs1_";
const PRIVATE_KEY_PREFIX = "sessionist_sk1_";
const FILE_VERSION = 1;

/** One key pair with its hashing secret, as kept on this machine. */
export interface StoredKey {
  /** The first 8 bytes of the SHA-256 of the public key, in lowercase hex. */
  keyId: string;
  /** When the key was made, ISO 8601. */
  created: string;
  /** `sessionist_pk1_...`, for the agent's environment. */
  publicKey: string;
  /** `sessionist_hs1_...`, for the agent's environment. */
  hashSecret: string;
  /** `sessionist_sk1_...`. Never printed unless the user asks for the recovery copy. */
  privateKey: string;
}

function textForm(prefix: string, raw: Uint8Array): string {
  return prefix + Buffer.from(raw).toString("base64url");
}

function rawForm(prefix: string, text: unknown): Buffer {
  if (typeof text !== "string" || !text.startsWith(prefix)) throw new Error(`expected a value starting with ${prefix}`);
  const raw = Buffer.from(text.slice(prefix.length), "base64url");
  if (raw.length !== N_KEY_BYTES) throw new Error(`expected ${N_KEY_BYTES} bytes after ${prefix}`);
  return raw;
}

export function keyIdOf(publicKey: Uint8Array): string {
  return createHash("sha256").update(publicKey).digest("hex").slice(0, 16);
}

export function keysDir(dataDir: string): string {
  return join(dataDir, "keys");
}

/** The raw private key of a stored key, checked against its public half. */
export function privateKeyBytes(key: StoredKey): Buffer {
  const raw = rawForm(PRIVATE_KEY_PREFIX, key.privateKey);
  if (keyIdOf(publicKeyOf(raw)) !== key.keyId) throw new Error(`the private key in ${key.keyId}.json does not belong to its public key`);
  return raw;
}

/** Makes a key pair and a hashing secret and writes them to the data folder. Nothing existing is replaced. */
export function createKey(dataDir: string, now: Date = new Date()): StoredKey {
  const pair = generateKeyPair();
  const key: StoredKey = {
    keyId: keyIdOf(pair.publicKey),
    created: now.toISOString(),
    publicKey: textForm(PUBLIC_KEY_PREFIX, pair.publicKey),
    hashSecret: textForm(HASH_SECRET_PREFIX, randomBytes(N_KEY_BYTES)),
    privateKey: textForm(PRIVATE_KEY_PREFIX, pair.privateKey),
  };
  const dir = keysDir(dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if ((statSync(dir).mode & 0o077) !== 0) chmodSync(dir, 0o700);
  const body = { v: FILE_VERSION, key_id: key.keyId, created: key.created, public_key: key.publicKey, hash_secret: key.hashSecret, private_key: key.privateKey };
  // "wx": fail rather than write over a key that is already there.
  writeFileSync(join(dir, `${key.keyId}.json`), `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  return key;
}

/** Why the keys folder cannot be read, when it exists and cannot be: the system's error code. */
export function keysFolderProblem(dataDir: string): string | undefined {
  const dir = keysDir(dataDir);
  if (!existsSync(dir)) return undefined;
  try {
    readdirSync(dir);
    return undefined;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code ?? "unreadable";
  }
}

/** Every key in the data folder, newest first. A file that cannot be read as a key is left out,
 *  and a folder that cannot be read holds no key: see `keysFolderProblem`. */
export function loadKeys(dataDir: string): StoredKey[] {
  const dir = keysDir(dataDir);
  if (!existsSync(dir)) return [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const keys: StoredKey[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const body = JSON.parse(readFileSync(join(dir, name), "utf8")) as Record<string, unknown>;
      if (body["v"] !== FILE_VERSION) continue;
      const publicRaw = rawForm(PUBLIC_KEY_PREFIX, body["public_key"]);
      rawForm(HASH_SECRET_PREFIX, body["hash_secret"]);
      rawForm(PRIVATE_KEY_PREFIX, body["private_key"]);
      keys.push({
        keyId: keyIdOf(publicRaw),
        created: typeof body["created"] === "string" ? body["created"] : "",
        publicKey: body["public_key"] as string,
        hashSecret: body["hash_secret"] as string,
        privateKey: body["private_key"] as string,
      });
    } catch {
      // not a key file this version reads
    }
  }
  return keys.sort((a, b) => (a.created < b.created ? 1 : a.created > b.created ? -1 : 0));
}

/** Looks a private key up by key id. */
export interface KeyLookup {
  get(keyId: string): Buffer | undefined;
}

const RESCAN_AFTER_MS = 2000;

/**
 * The private keys of the data folder, by key id. A key made while the sink is running is found
 * without a restart: an unknown key id makes the ring look at the folder again, at most once
 * every two seconds.
 */
export class KeyRing implements KeyLookup {
  readonly #dataDir: string;
  readonly #now: () => number;
  readonly #warn: (line: string) => void;
  #keys = new Map<string, Buffer>();
  #scannedAt = Number.NEGATIVE_INFINITY;
  #warnedOf: string | undefined;

  constructor(dataDir: string, now: () => number = Date.now, warn: (line: string) => void = (line) => console.error(line)) {
    this.#dataDir = dataDir;
    this.#now = now;
    this.#warn = warn;
  }

  #scan(): void {
    this.#scannedAt = this.#now();
    // A folder that cannot be read holds no key as far as this run goes. It never fails a batch:
    // what arrives is stored, sealed spans as sealed. Said once, and again if the reason changes.
    const problem = keysFolderProblem(this.#dataDir);
    if (problem !== undefined && problem !== this.#warnedOf) {
      this.#warn(`sessionist: the keys folder ${keysDir(this.#dataDir)} cannot be read (${problem}); sealed runs stay sealed until it can be`);
    }
    this.#warnedOf = problem;
    const keys = new Map<string, Buffer>();
    for (const key of loadKeys(this.#dataDir)) {
      try {
        keys.set(key.keyId, privateKeyBytes(key));
      } catch {
        // a file whose two halves do not belong together opens nothing
      }
    }
    this.#keys = keys;
  }

  get(keyId: string): Buffer | undefined {
    const found = this.#keys.get(keyId);
    if (found !== undefined) return found;
    if (this.#now() - this.#scannedAt < RESCAN_AFTER_MS) return undefined;
    this.#scan();
    return this.#keys.get(keyId);
  }
}
