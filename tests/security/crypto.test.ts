import { afterEach, describe, expect, it } from "vitest";
import {
  blindIndex, currentKeyId, DecryptionError, decryptJson, decryptString, encryptJson, encryptString, isCiphertext, keyIdOf, rotateCiphertext, setKeyMaterialForTesting,
} from "../../src/security/crypto";
import { parseBlindIndexKey, parseFieldEncryptionKeys, resolveFieldCryptoKeys } from "../../src/security/keyConfig";

// H6 - AES-256-GCM field encryption: round trip, wrong key, key rotation, key settings checked at startup.

const key = (fill: number) => Buffer.alloc(32, fill).toString("base64");
const KEYS_A = { encryptionKeys: JSON.stringify({ a: key(1) }), blindIndexKey: key(50) };
const KEYS_B_THEN_A = { encryptionKeys: JSON.stringify({ b: key(2), a: key(1) }), blindIndexKey: key(50) };

afterEach(() => setKeyMaterialForTesting());

describe("round trip", () => {
  it("encrypts to a prefixed value that names the key, and opens it again", () => {
    setKeyMaterialForTesting(KEYS_A);
    const ct = encryptString("GB29NWBK60161331926819", "InvestingAccount.bankDetails");
    expect(isCiphertext(ct)).toBe(true);
    expect(ct.startsWith("bx1.a.")).toBe(true);
    expect(ct).not.toContain("GB29");
    expect(keyIdOf(ct)).toBe("a");
    expect(decryptString(ct, "InvestingAccount.bankDetails")).toBe("GB29NWBK60161331926819");
  });

  it("uses a fresh IV each time, so equal inputs give different ciphertext", () => {
    setKeyMaterialForTesting(KEYS_A);
    expect(encryptString("same", "X.y")).not.toBe(encryptString("same", "X.y"));
  });

  it("round-trips JSON, empty strings and non-ASCII text", () => {
    setKeyMaterialForTesting(KEYS_A);
    const value = { iban: "AE070331234567890123456", nested: { a: [1, 2, null] }, name: "Zoë Ørsted" };
    expect(decryptJson(encryptJson(value, "C.f"), "C.f")).toEqual(value);
    expect(decryptString(encryptString("", "C.f"), "C.f")).toBe("");
    expect(decryptString(encryptString("Müller-Łukasiewicz", "C.f"), "C.f")).toBe("Müller-Łukasiewicz");
  });
});

describe("what must fail", () => {
  it("a wrong key cannot open a value, and says nothing about it", () => {
    setKeyMaterialForTesting(KEYS_A);
    const ct = encryptString("secret-value-123", "User.twoFactorSecret");
    setKeyMaterialForTesting({ encryptionKeys: JSON.stringify({ a: key(9) }), blindIndexKey: key(50) });
    expect(() => decryptString(ct, "User.twoFactorSecret")).toThrow(DecryptionError);
    try {
      decryptString(ct, "User.twoFactorSecret");
    } catch (e) {
      expect(String((e as Error).message)).not.toContain("secret-value-123");
    }
  });

  it("a key id that is not configured is refused", () => {
    setKeyMaterialForTesting(KEYS_A);
    const ct = encryptString("v", "X.y");
    setKeyMaterialForTesting({ encryptionKeys: JSON.stringify({ z: key(1) }), blindIndexKey: key(50) });
    expect(() => decryptString(ct, "X.y")).toThrow(/No encryption key/);
  });

  it("a ciphertext moved to another column, or altered, is refused", () => {
    setKeyMaterialForTesting(KEYS_A);
    const ct = encryptString("v", "InvestorProfile.taxId");
    expect(() => decryptString(ct, "InvestorProfile.identityDocumentNumber")).toThrow(DecryptionError);
    const flipped = ct.slice(0, -2) + (ct.endsWith("AA") ? "BB" : "AA");
    expect(() => decryptString(flipped, "InvestorProfile.taxId")).toThrow(DecryptionError);
    expect(() => decryptString("not encrypted", "X.y")).toThrow(DecryptionError);
    expect(() => decryptString("bx1.a.xx", "X.y")).toThrow(DecryptionError);
  });
});

describe("rotation", () => {
  it("new values use the first key; values written under the older key still open; rotateCiphertext re-encrypts", () => {
    setKeyMaterialForTesting(KEYS_A);
    const old = encryptString("kept", "X.y");
    expect(keyIdOf(old)).toBe("a");

    setKeyMaterialForTesting(KEYS_B_THEN_A);
    expect(currentKeyId()).toBe("b");
    expect(keyIdOf(encryptString("new", "X.y"))).toBe("b");
    expect(decryptString(old, "X.y")).toBe("kept");

    const rotated = rotateCiphertext(old, "X.y");
    expect(keyIdOf(rotated)).toBe("b");
    expect(rotateCiphertext(rotated, "X.y")).toBe(rotated);

    // After the old key is retired, the rotated value still opens and the unrotated one does not.
    setKeyMaterialForTesting({ encryptionKeys: JSON.stringify({ b: key(2) }), blindIndexKey: key(50) });
    expect(decryptString(rotated, "X.y")).toBe("kept");
    expect(() => decryptString(old, "X.y")).toThrow(DecryptionError);
  });
});

describe("blind index", () => {
  it("is deterministic, keyed, and separated by purpose", () => {
    setKeyMaterialForTesting(KEYS_A);
    const a = blindIndex("payout-destination", "GB29NWBK60161331926819");
    expect(a).toBe(blindIndex("payout-destination", "GB29NWBK60161331926819"));
    expect(a).not.toBe(blindIndex("something-else", "GB29NWBK60161331926819"));
    expect(a).not.toBe(blindIndex("payout-destination", "GB29NWBK60161331926818"));
    expect(a.startsWith("bi1.")).toBe(true);
    expect(a).not.toContain("GB29");
    setKeyMaterialForTesting({ ...KEYS_A, blindIndexKey: key(51) });
    expect(blindIndex("payout-destination", "GB29NWBK60161331926819")).not.toBe(a);
  });
});

describe("key settings", () => {
  it("accepts a JSON object or an id:base64 list, first key current", () => {
    expect(parseFieldEncryptionKeys(JSON.stringify({ k2: key(2), k1: key(1) })).currentId).toBe("k2");
    const list = parseFieldEncryptionKeys(`k9:${key(3)}, k8:${key(4)}`);
    expect(list.currentId).toBe("k9");
    expect([...list.keys.keys()]).toEqual(["k9", "k8"]);
  });

  it("refuses short, malformed, duplicate or empty keys", () => {
    expect(() => parseFieldEncryptionKeys(JSON.stringify({ k: Buffer.alloc(16, 1).toString("base64") }))).toThrow(/32 bytes/);
    expect(() => parseFieldEncryptionKeys("k:@@@")).toThrow(/base64/);
    expect(() => parseFieldEncryptionKeys(`bad.id:${key(1)}`)).toThrow(/key ids/);
    expect(() => parseFieldEncryptionKeys(`a:${key(1)},a:${key(2)}`)).toThrow(/twice/);
    expect(() => parseFieldEncryptionKeys("")).toThrow();
    expect(() => parseBlindIndexKey(Buffer.alloc(16, 1).toString("base64"))).toThrow(/32 bytes/);
  });

  it("production refuses a missing key; elsewhere unset falls back but a set one must be valid; the two must differ", () => {
    expect(() => resolveFieldCryptoKeys(undefined, key(1), true)).toThrow(/FIELD_ENCRYPTION_KEYS/);
    expect(() => resolveFieldCryptoKeys(JSON.stringify({ a: key(1) }), undefined, true)).toThrow(/BLIND_INDEX_KEY/);
    expect(() => resolveFieldCryptoKeys(JSON.stringify({ a: Buffer.alloc(8).toString("base64") }), key(2), true)).toThrow(/32 bytes/);
    expect(() => resolveFieldCryptoKeys(JSON.stringify({ a: key(1) }), key(1), true)).toThrow(/must not be the same/);
    expect(resolveFieldCryptoKeys(JSON.stringify({ a: key(1) }), key(2), true).configured).toBe(true);
    expect(resolveFieldCryptoKeys(undefined, undefined, false).configured).toBe(false);
    expect(() => resolveFieldCryptoKeys("garbage", undefined, false)).toThrow();
  });
});
