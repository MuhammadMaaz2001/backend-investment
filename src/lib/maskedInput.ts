import type { z } from "zod";

/**
 * Reads show some values masked (••••4567: an identity number, an account number or IBAN, a clearing code). A client that sends
 * one of those back as if it were the value must not overwrite the real thing with the mask, or get a complaint about characters:
 * it is told, in words, to enter the whole value or leave the field out (an omitted field keeps what is stored).
 */
const MASK_CHARACTERS = /[\u2022\u25CF\u2219]/; // • ● ∙

export function hasMaskCharacters(value: string): boolean {
  return MASK_CHARACTERS.test(value);
}

/** For `z.string().superRefine(...)` on a field that is read back masked. */
export function noMaskCharacters(message: string) {
  return (value: string, ctx: z.RefinementCtx) => {
    if (hasMaskCharacters(value)) ctx.addIssue({ code: "custom", message });
  };
}
