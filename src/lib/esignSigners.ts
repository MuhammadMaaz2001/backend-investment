import type { EsignRoleKey } from "../generated/prisma/client";

// ==========================================================
// Who signs an agreement template (status doc 7.7, Phase 3): the investor, always, and any other signers the admin defines (a witness,
// guarantor, spouse, joint holder...), each required or optional, all signing on the investor's device in the same session. A role's KEY
// is its identity on an envelope (`esign_recipients.role`) and in the signing API: an additional role's own `key`, else the key its
// role_key names (an investor row, or a witness row made before custom roles: key NULL). In lib/ because the signing certificate
// (statements/, under jobs/statements.ts) reads it and must not import esign/*. Type imports only.
// ==========================================================

export const INVESTOR_SIGNER_KEY = "investor";
/** An additional signer's key: a lowercase slug (the database CHECKs the same pattern, and refuses "investor"). */
export const SIGNER_KEY_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
/** At most this many signers besides the investor on one version. */
export const MAX_ADDITIONAL_SIGNERS = 6;

export interface SignerRoleRow {
  id: string;
  roleKey: EsignRoleKey;
  key: string | null;
  label: string | null;
  prompt: string | null;
  required: boolean;
  signingOrder: number | null;
}

export function signerKeyOf(role: Pick<SignerRoleRow, "roleKey" | "key">): string {
  return role.key ?? role.roleKey;
}

export function isInvestorRole(role: Pick<SignerRoleRow, "roleKey">): boolean {
  return role.roleKey === "investor";
}

/** A witness row made before custom roles: always optional (the witness was always the investor's choice), whatever `required` says. */
export function isLegacyWitness(role: Pick<SignerRoleRow, "roleKey" | "key">): boolean {
  return role.roleKey === "witness" && role.key === null;
}

/** The role's name as people read it. */
export function signerLabelOf(role: Pick<SignerRoleRow, "roleKey" | "key" | "label">): string {
  if (role.label?.trim()) return role.label.trim();
  if (role.roleKey === "investor") return "Investor";
  if (role.roleKey === "witness") return "Witness";
  return signerKeyOf(role);
}

/** Whether this signer must sign: the investor always; an additional signer as the admin set it; a legacy witness never. */
export function signerRequired(role: Pick<SignerRoleRow, "roleKey" | "key" | "required">): boolean {
  if (isInvestorRole(role)) return true;
  if (isLegacyWitness(role)) return false;
  return role.required;
}

/** The question the investor is asked about an optional signer: the admin's own, else "Do you have a {label}?". */
export function signerPromptOf(role: Pick<SignerRoleRow, "roleKey" | "key" | "label" | "prompt">): string {
  return role.prompt?.trim() || `Do you have a ${signerLabelOf(role)}?`;
}

/** The signers besides the investor, in signing order (then key). */
export function additionalSigners<T extends Pick<SignerRoleRow, "roleKey" | "key"> & { signingOrder?: number | null }>(roles: T[]): T[] {
  return roles
    .filter((r) => !isInvestorRole(r))
    .sort((a, b) => (a.signingOrder ?? Number.MAX_SAFE_INTEGER) - (b.signingOrder ?? Number.MAX_SAFE_INTEGER) || signerKeyOf(a).localeCompare(signerKeyOf(b)));
}

/** How a signer is described to the investor app: key, label, whether they must sign, their order and the question asked about them. */
export function signerView(role: SignerRoleRow) {
  return { key: signerKeyOf(role), label: signerLabelOf(role), required: signerRequired(role), signingOrder: role.signingOrder, prompt: signerPromptOf(role) };
}
