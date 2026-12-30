// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// HPKE (RFC 9180) for the one suite the sealed format uses: base mode, single-shot,
// DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-256-GCM. Built on node:crypto with no dependency.
// This module opens what a sealer sealed and makes key pairs. It never seals: the sealers are
// separate packages that run in the agent's process, and this tool has no dependency on them.

import { createDecipheriv, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, type KeyObject } from "node:crypto";

const KEM_ID = 0x0020;
const KDF_ID = 0x0001;
const AEAD_ID = 0x0002;

/** Length in bytes of an X25519 key, and so of the encapsulated key that starts a sealed value. */
export const N_KEY_BYTES = 32;
const N_TAG = 16;
const N_SECRET = 32;
const N_HASH = 32;
const N_AEAD_KEY = 32;
const N_NONCE = 12;

const EMPTY = Buffer.alloc(0);
const VERSION_LABEL = Buffer.from("HPKE-v1", "ascii");
const KEM_SUITE_ID = Buffer.concat([Buffer.from("KEM", "ascii"), i2osp(KEM_ID, 2)]);
const HPKE_SUITE_ID = Buffer.concat([Buffer.from("HPKE", "ascii"), i2osp(KEM_ID, 2), i2osp(KDF_ID, 2), i2osp(AEAD_ID, 2)]);
const MODE_BASE = Buffer.from([0x00]);

// DER wrappers for a raw X25519 key (RFC 8410): the 32 key bytes follow each prefix.
const SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

function i2osp(value: number, length: number): Buffer {
  const out = Buffer.alloc(length);
  out.writeUIntBE(value, 0, length);
  return out;
}

function hkdfExtract(salt: Uint8Array, ikm: Uint8Array): Buffer {
  // RFC 5869: a salt that is not provided is a string of hash-length zeros.
  return createHmac("sha256", salt.length === 0 ? Buffer.alloc(N_HASH) : salt).update(ikm).digest();
}

function hkdfExpand(prk: Uint8Array, info: Uint8Array, length: number): Buffer {
  const blocks: Buffer[] = [];
  let previous: Buffer = EMPTY;
  for (let counter = 1; blocks.length * N_HASH < length; counter++) {
    previous = createHmac("sha256", prk).update(previous).update(info).update(Buffer.from([counter])).digest();
    blocks.push(previous);
  }
  return Buffer.concat(blocks).subarray(0, length);
}

function labeledExtract(suiteId: Uint8Array, salt: Uint8Array, label: string, ikm: Uint8Array): Buffer {
  return hkdfExtract(salt, Buffer.concat([VERSION_LABEL, suiteId, Buffer.from(label, "ascii"), ikm]));
}

function labeledExpand(suiteId: Uint8Array, prk: Uint8Array, label: string, info: Uint8Array, length: number): Buffer {
  return hkdfExpand(prk, Buffer.concat([i2osp(length, 2), VERSION_LABEL, suiteId, Buffer.from(label, "ascii"), info]), length);
}

function privateKeyObject(raw: Uint8Array): KeyObject {
  if (raw.length !== N_KEY_BYTES) throw new Error(`an X25519 private key is ${N_KEY_BYTES} bytes, got ${raw.length}`);
  return createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, raw]), format: "der", type: "pkcs8" });
}

function rawPublic(key: KeyObject): Buffer {
  return Buffer.from(createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-N_KEY_BYTES));
}

/** The public key that belongs to a raw private key. */
export function publicKeyOf(privateKey: Uint8Array): Buffer {
  return rawPublic(privateKeyObject(privateKey));
}

/** A new X25519 key pair, each half as its 32 raw bytes. */
export function generateKeyPair(): { publicKey: Buffer; privateKey: Buffer } {
  const pair = generateKeyPairSync("x25519");
  return {
    publicKey: Buffer.from(pair.publicKey.export({ format: "der", type: "spki" }).subarray(-N_KEY_BYTES)),
    privateKey: Buffer.from(pair.privateKey.export({ format: "der", type: "pkcs8" }).subarray(-N_KEY_BYTES)),
  };
}

/**
 * Opens what a sealer wrote: the encapsulated key (32 bytes) followed by the ciphertext and its
 * tag. `info` is the context the value was bound to, and `aad` is empty in the sealed format.
 * Throws when the value does not open: cut short, bound to another context, or sealed to
 * another key.
 */
export function open(recipientPrivateKey: Uint8Array, info: Uint8Array, sealed: Uint8Array, aad: Uint8Array = EMPTY): Buffer {
  if (sealed.length < N_KEY_BYTES + N_TAG) throw new Error("the sealed value is shorter than a key and a tag");
  const enc = sealed.subarray(0, N_KEY_BYTES);
  const ciphertext = sealed.subarray(N_KEY_BYTES, sealed.length - N_TAG);
  const tag = sealed.subarray(sealed.length - N_TAG);

  const privateKey = privateKeyObject(recipientPrivateKey);
  const publicKey = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, enc]), format: "der", type: "spki" });
  const dh = diffieHellman({ privateKey, publicKey });
  // RFC 9180 section 7.1.4: an all-zero result is rejected.
  if (dh.every((byte) => byte === 0)) throw new Error("the X25519 result is all zeros");

  // DHKEM's ExtractAndExpand, over the encapsulated key and the recipient's public key.
  const kemContext = Buffer.concat([enc, rawPublic(privateKey)]);
  const sharedSecret = labeledExpand(KEM_SUITE_ID, labeledExtract(KEM_SUITE_ID, EMPTY, "eae_prk", dh), "shared_secret", kemContext, N_SECRET);

  // KeySchedule for base mode: no pre-shared key, so `psk` and `psk_id` are empty.
  const context = Buffer.concat([MODE_BASE, labeledExtract(HPKE_SUITE_ID, EMPTY, "psk_id_hash", EMPTY), labeledExtract(HPKE_SUITE_ID, EMPTY, "info_hash", info)]);
  const secret = labeledExtract(HPKE_SUITE_ID, sharedSecret, "secret", EMPTY);
  const key = labeledExpand(HPKE_SUITE_ID, secret, "key", context, N_AEAD_KEY);
  const nonce = labeledExpand(HPKE_SUITE_ID, secret, "base_nonce", context, N_NONCE);

  // Single-shot: one message per context, at sequence number 0, where the nonce is the base nonce.
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}
