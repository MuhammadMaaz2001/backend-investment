import { maskReference } from "../investors/bank/account";

/**
 * What an audit entry's stored `details` may show an administrator. The writers are meant to store ids only (CLAUDE.md), but a few
 * legitimately hold more (an agreement correction keeps each field's before/after, a package's bank change keeps both sets of details), and
 * the log is permanent, so the READ side does not trust the write side: anything that looks like a secret is hidden, an account or identity
 * number is cut to its last four characters (the way every other admin response shows one), and encrypted values never leave as ciphertext.
 */

export const HIDDEN = "[hidden]";
export const ENCRYPTED = "[encrypted]";

const MAX_DEPTH = 8;
const MAX_ARRAY = 200;
const MAX_STRING = 2000;

const normalise = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, "");

// Hidden entirely: credentials, codes, signatures, keyed fingerprints. Matched anywhere in the key name.
const HIDE_PATTERN = /(password|passwd|secret|token|otp|totp|recoverycode|emailcode|apikey|privatekey|authorization|cookie|signature|hmac|ciphertext|fingerprint|blindindex|twofactor|credential)/;
const HIDE_EXACT = new Set(["code", "key", "pin", "cvv", "jwt"]);

// Shown as "••••" + the last four: whole account and identity numbers.
const MASK_EXACT = new Set([
  "iban",
  "accountnumber",
  "bankaccountnumber",
  "localclearingcode",
  "routingnumber",
  "sortcode",
  "identitydocumentnumber",
  "identitydocumentnumberbefore",
  "identitydocumentnumberafter",
  "documentnumber",
  "passportnumber",
  "nationalid",
  "taxid",
  "ssn",
]);

const hides = (key: string) => HIDE_EXACT.has(key) || HIDE_PATTERN.test(key);

interface State {
  changed: boolean;
}

function maskValue(value: unknown, state: State): unknown {
  if (value === null || value === undefined || value === "") return value;
  const text = String(value);
  // Already masked on the way in (the bank-change history stores "••••6819"): leave it, it is not a change.
  if (text.includes("•")) return value;
  state.changed = true;
  return maskReference(text);
}

function cleanString(value: string, state: State): string {
  if (/^(bx1|bi1)\./.test(value)) {
    state.changed = true;
    return ENCRYPTED;
  }
  if (/^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(value)) {
    state.changed = true;
    return HIDDEN;
  }
  if (value.length > MAX_STRING) {
    state.changed = true;
    return `${value.slice(0, MAX_STRING)}… [shortened]`;
  }
  return value;
}

function walk(value: unknown, state: State, depth: number, forceMask = false): unknown {
  if (typeof value === "string") return forceMask ? maskValue(value, state) : cleanString(value, state);
  if (value === null || typeof value !== "object") return forceMask ? maskValue(value, state) : value;
  if (depth >= MAX_DEPTH) {
    state.changed = true;
    return "[too deep to show]";
  }
  if (Array.isArray(value)) {
    const shown = value.slice(0, MAX_ARRAY).map((item) => walk(item, state, depth + 1, forceMask));
    if (value.length > MAX_ARRAY) {
      state.changed = true;
      shown.push(`[${value.length - MAX_ARRAY} more not shown]`);
    }
    return shown;
  }
  const record = value as Record<string, unknown>;
  // A correction entry is `{field, from, to}`: the key names the field, so `from`/`to` carry the identity or tax number.
  const fieldIsNumber = typeof record.field === "string" && MASK_EXACT.has(normalise(record.field));
  const out: Record<string, unknown> = {};
  for (const [rawKey, inner] of Object.entries(record)) {
    const key = normalise(rawKey);
    if (hides(key)) {
      if (inner !== null && inner !== undefined && inner !== "") state.changed = true;
      out[rawKey] = inner === null || inner === undefined || inner === "" ? inner : HIDDEN;
    } else if (MASK_EXACT.has(key) && (typeof inner !== "object" || inner === null)) {
      out[rawKey] = maskValue(inner, state);
    } else if (fieldIsNumber && (key === "from" || key === "to")) {
      out[rawKey] = walk(inner, state, depth + 1, true);
    } else {
      out[rawKey] = walk(inner, state, depth + 1, forceMask);
    }
  }
  return out;
}

export interface RedactedDetails {
  /** The parsed details with secrets hidden and numbers masked; null when the entry stored none. */
  value: unknown;
  /** True when anything was hidden, masked, shortened or could not be read: the stored value is not what is shown. */
  masked: boolean;
}

export function redactDetails(stored: string | null): RedactedDetails {
  if (stored === null || stored === "") return { value: null, masked: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    // Not JSON: nothing in this codebase writes that, so the text is not shown rather than guessed at.
    return { value: "[these details could not be read]", masked: true };
  }
  const state: State = { changed: false };
  const value = walk(parsed, state, 0);
  return { value, masked: state.changed };
}
