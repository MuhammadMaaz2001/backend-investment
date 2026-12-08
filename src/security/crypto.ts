import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { env } from "../config/env";
import { assertKeysDistinct, parseBlindIndexKey, parseFieldEncryptionKeys, type ParsedKeys } from "./keyConfig";

/**
 * Field encryption at rest: AES-256-GCM, one fresh random IV per value, the column name bound in as additional
 * authenticated data (so a ciphertext copied into another column fails to open). A stored value looks like
 *
 *     bx1.<keyId>.<base64url(iv ‖ ciphertext ‖ tag)>
 *
 * The key id travels with the value, so keys rotate by listing a new one FIRST in FIELD_ENCRYPTION_KEYS: new values
 * use it, old ones still open under the key they name. `rotateCiphertext` re-encrypts one value under the current key.
 *
 * Deterministic lookups use `blindIndex` instead (HMAC-SHA256 under BLIND_INDEX_KEY, a separate key): the same input
 * always gives the same output, and nothing about the input can be recovered from it without the key.
 *
 * KMS comes at deploy time: `loadKeyMaterial` is the ONE place keys come from. Swap its body for a KMS-unwrapped key
 * set (or make it async behind a startup load) and nothing else changes.
 */
export const CIPHERTEXT_PREFIX = "bx1.";
const IV_BYTES = 12;
const TAG_BYTES = 16;

interface KeyMaterial extends ParsedKeys {
  blind: Buffer;
}

let material: KeyMaterial | null = null;

function loadKeyMaterial(): KeyMaterial {
  if (!material) {
    const encryption = parseFieldEncryptionKeys(env.FIELD_ENCRYPTION_KEYS);
    const blind = parseBlindIndexKey(env.BLIND_INDEX_KEY);
    assertKeysDistinct(encryption, blind);
    material = { ...encryption, blind };
  }
  return material;
}

/** Tests only: replace (or with no argument, reload from the environment) the keys in use. */
export function setKeyMaterialForTesting(raw?: { encryptionKeys: string; blindIndexKey: string }): void {
  if (!raw) {
    material = null;
    return;
  }
  const encryption = parseFieldEncryptionKeys(raw.encryptionKeys);
  const blind = parseBlindIndexKey(raw.blindIndexKey);
  assertKeysDistinct(encryption, blind);
  material = { ...encryption, blind };
}

export function currentKeyId(): string {
  return loadKeyMaterial().currentId;
}

export function isCiphertext(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(CIPHERTEXT_PREFIX);
}

/** The id of the key a ciphertext names; null when it is not one of ours. */
export function keyIdOf(ciphertext: string): string | null {
  if (!isCiphertext(ciphertext)) return null;
  const parts = ciphertext.split(".");
  return parts.length === 3 ? parts[1] : null;
}

const aad = (context: string) => Buffer.from(`bx1|${context}`, "utf8");
const toB64Url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64Url = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

/** `context` names the column ("users.two_factor_secret"); the same context must be given to open it. */
export function encryptString(plain: string, context: string): string {
  const { keys, currentId } = loadKeyMaterial();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", keys.get(currentId)!, iv);
  cipher.setAAD(aad(context));
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `${CIPHERTEXT_PREFIX}${currentId}.${toB64Url(Buffer.concat([iv, body, cipher.getAuthTag()]))}`;
}

export class DecryptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DecryptionError";
  }
}

/** Throws DecryptionError for an unknown key id, a wrong key, a changed value or a different context. Never echoes the value. */
export function decryptString(ciphertext: string, context: string): string {
  if (!isCiphertext(ciphertext)) throw new DecryptionError("Value is not encrypted.");
  const parts = ciphertext.split(".");
  if (parts.length !== 3) throw new DecryptionError("Encrypted value is malformed.");
  const key = loadKeyMaterial().keys.get(parts[1]);
  if (!key) throw new DecryptionError(`No encryption key with id "${parts[1]}" is configured.`);
  const raw = fromB64Url(parts[2]);
  if (raw.length < IV_BYTES + TAG_BYTES) throw new DecryptionError("Encrypted value is malformed.");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, IV_BYTES));
    decipher.setAAD(aad(context));
    decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
    return Buffer.concat([decipher.update(raw.subarray(IV_BYTES, raw.length - TAG_BYTES)), decipher.final()]).toString("utf8");
  } catch {
    throw new DecryptionError("Encrypted value could not be opened (wrong key, changed value or wrong column).");
  }
}

/** JSON values are stored as their JSON text, encrypted. */
export function encryptJson(value: unknown, context: string): string {
  return encryptString(JSON.stringify(value), context);
}

export function decryptJson<T = unknown>(ciphertext: string, context: string): T {
  return JSON.parse(decryptString(ciphertext, context)) as T;
}

/** Re-encrypts under the current key; returns the input unchanged when it already is. */
export function rotateCiphertext(ciphertext: string, context: string): string {
  return keyIdOf(ciphertext) === currentKeyId() ? ciphertext : encryptString(decryptString(ciphertext, context), context);
}

/**
 * Deterministic keyed fingerprint for comparing or looking up a value without storing it: `purpose` keeps the same value
 * from producing the same index in two unrelated uses. Output is `bi1.<hex>`.
 */
export function blindIndex(purpose: string, value: string): string {
  return `bi1.${createHmac("sha256", loadKeyMaterial().blind).update(`${purpose}\u0000${value}`).digest("hex")}`;
}
