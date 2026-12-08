/**
 * Parsing and checking of the field-encryption key settings. Pure (no environment, no imports) so config/env.ts can
 * check them at startup without a cycle; security/crypto.ts is the only module that uses the keys.
 */

export interface ParsedKeys {
  /** Key id of the key that encrypts new values (the first one listed). */
  currentId: string;
  /** Every configured key by id. Older ones stay so ciphertext written under them can still be read. */
  keys: Map<string, Buffer>;
}

const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;
const BASE64 = /^[A-Za-z0-9+/_-]+={0,2}$/;

function decodeKey(label: string, value: unknown): Buffer {
  if (typeof value !== "string" || !BASE64.test(value.trim())) throw new Error(`${label} must be base64.`);
  const bytes = Buffer.from(value.trim().replace(/-/g, "+").replace(/_/g, "/"), "base64");
  if (bytes.length !== 32) throw new Error(`${label} must decode to exactly 32 bytes (got ${bytes.length}).`);
  return bytes;
}

/** FIELD_ENCRYPTION_KEYS: a JSON object {"id":"base64"} or a comma list "id:base64,id2:base64". The first is current. */
export function parseFieldEncryptionKeys(raw: string): ParsedKeys {
  const text = raw.trim();
  if (!text) throw new Error("FIELD_ENCRYPTION_KEYS is empty.");
  const entries: [string, unknown][] = [];
  if (text.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("FIELD_ENCRYPTION_KEYS looks like JSON but does not parse.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("FIELD_ENCRYPTION_KEYS JSON must be an object of id to base64 key.");
    entries.push(...Object.entries(parsed as Record<string, unknown>));
  } else {
    for (const part of text.split(",")) {
      const at = part.indexOf(":");
      if (at < 1) throw new Error("FIELD_ENCRYPTION_KEYS list entries must look like id:base64.");
      entries.push([part.slice(0, at).trim(), part.slice(at + 1)]);
    }
  }
  if (entries.length === 0) throw new Error("FIELD_ENCRYPTION_KEYS holds no keys.");
  const keys = new Map<string, Buffer>();
  for (const [id, value] of entries) {
    if (!KEY_ID.test(id)) throw new Error("FIELD_ENCRYPTION_KEYS key ids may only use letters, digits, _ and - (1-32 characters).");
    if (keys.has(id)) throw new Error(`FIELD_ENCRYPTION_KEYS lists the key id "${id}" twice.`);
    keys.set(id, decodeKey(`FIELD_ENCRYPTION_KEYS key "${id}"`, value));
  }
  return { currentId: entries[0][0], keys };
}

/** BLIND_INDEX_KEY: base64 of at least 32 bytes. */
export function parseBlindIndexKey(raw: string): Buffer {
  const text = raw.trim();
  if (!BASE64.test(text)) throw new Error("BLIND_INDEX_KEY must be base64.");
  const bytes = Buffer.from(text.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  if (bytes.length < 32) throw new Error(`BLIND_INDEX_KEY must be at least 32 bytes (got ${bytes.length}).`);
  return bytes;
}

/** The blind-index key must never double as an encryption key. */
export function assertKeysDistinct(encryption: ParsedKeys, blind: Buffer): void {
  for (const key of encryption.keys.values()) {
    if (key.equals(blind)) throw new Error("BLIND_INDEX_KEY must not be the same value as an encryption key.");
  }
}

// Public values for development and tests when nothing is configured; they protect nothing.
const DEV_FIELD_ENCRYPTION_KEYS = JSON.stringify({ dev: Buffer.alloc(32, 7).toString("base64") });
const DEV_BLIND_INDEX_KEY = Buffer.alloc(32, 9).toString("base64");

/**
 * What config/env.ts runs at startup. Both settings are required in production (a missing or short key stops the app);
 * elsewhere an unset one falls back to the public development value, but one that IS set must always be valid.
 */
export function resolveFieldCryptoKeys(rawKeys: string | undefined, rawBlind: string | undefined, production: boolean): { encryptionKeys: string; blindIndexKey: string; configured: boolean } {
  const encryptionKeys = (rawKeys || "").trim();
  const blindIndexKey = (rawBlind || "").trim();
  if (production) {
    if (!encryptionKeys) throw new Error("Missing required env var: FIELD_ENCRYPTION_KEYS");
    if (!blindIndexKey) throw new Error("Missing required env var: BLIND_INDEX_KEY");
  }
  const resolved = { encryptionKeys: encryptionKeys || DEV_FIELD_ENCRYPTION_KEYS, blindIndexKey: blindIndexKey || DEV_BLIND_INDEX_KEY };
  assertKeysDistinct(parseFieldEncryptionKeys(resolved.encryptionKeys), parseBlindIndexKey(resolved.blindIndexKey));
  return { ...resolved, configured: Boolean(encryptionKeys && blindIndexKey) };
}
