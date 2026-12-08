import { z } from "zod";
import { isLatinNameText } from "./pdfFonts";

/**
 * Every name a person enters (registration, an investor account the super admin creates, the KYC form's legal name, father's or husband's
 * name, company name, directors, UBOs and beneficial owners, a name corrected on the agreement, next of kin, the payout account holder) is in
 * Latin script, accented Latin allowed: compliance screens it as entered and the agreement prints it. Anything else is refused with 422
 * NAME_NOT_LATIN (middleware/validate.ts reads the code from the issue). Names stored before this rule are left as they are and listed for
 * compliance (kyc/nameScript.ts).
 */
export const NAME_NOT_LATIN = "NAME_NOT_LATIN";
export const NAME_NOT_LATIN_MESSAGE = "Enter the name in Latin letters (A-Z; accented letters such as é or ñ are fine), as it is written in your passport.";

/** Whether a stored or typed value is acceptable as a name. A blank value is left to the field's own required/optional rule. */
export function isLatinName(value: string | null | undefined): boolean {
  return !value || value.trim() === "" || isLatinNameText(value);
}

/** Wraps a string schema so that a non-blank value must be a Latin-script name. */
export function latinName<T extends z.ZodType<string>>(schema: T) {
  return schema.superRefine((value, ctx) => {
    if (!isLatinName(value)) ctx.addIssue({ code: "custom", message: NAME_NOT_LATIN_MESSAGE, params: { errorCode: NAME_NOT_LATIN } });
  });
}
