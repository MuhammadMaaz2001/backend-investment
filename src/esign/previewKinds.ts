// The builder preview's sample sets (esign/templatePreview.ts), on their own so the zod schemas can name them without loading the PDF code.
export const PREVIEW_SAMPLE_KINDS = ["typical", "long"] as const;
export type PreviewSampleKind = (typeof PREVIEW_SAMPLE_KINDS)[number];
