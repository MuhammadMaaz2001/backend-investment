// The one place the product's and the company's names come from: documents, emails, file names and any message a person reads.
// Identifiers are not here on purpose (ledger account types, reference prefixes, database and storage names): they are stored data
// or contract, not wording.

export const BRAND = {
  /** The product's name. */
  name: "Investment Portal",
  /** The company that runs it, inside a sentence. */
  company: "the company",
  /** The same at the start of a sentence. */
  Company: "The company",
  /** As a short label: a ledger owner, an account or column heading. */
  companyLabel: "Company",
  /** Before another noun: "a company advance". */
  companyWord: "company",
  /** The start of a downloaded file's name. */
  fileName: "Investment-Portal",
} as const;
