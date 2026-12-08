import { emailCopyFor } from "./templates";
import { NotificationLinkType, ruleFor } from "./rules";

/**
 * What one bell entry looks like to the person reading it. Built from the event TYPE alone plus the one id the rule says the
 * entry opens - never from the stored payload as a whole (which, for an admin event, carries names and amounts) - so a
 * notification can only ever say what its fixed copy says.
 */
export interface InAppItem {
  id: string;
  type: string;
  title: string;
  text: string;
  link: { type: NotificationLinkType; id: string } | null;
  read: boolean;
  createdAt: string;
}

const firstSentence = (body: string): string => {
  const end = body.search(/[.!?](\s|$)/);
  return end === -1 ? body : body.slice(0, end + 1);
};

export function inAppCopyFor(type: string): { title: string; text: string } | null {
  const rule = ruleFor(type);
  if (!rule) return null;
  if (rule.inApp) return rule.inApp;
  // An admin event has no bell copy of its own: it is the email's subject and the sentence that says what happened.
  const email = emailCopyFor(type);
  return email ? { title: email.subject, text: firstSentence(email.body) } : null;
}

export function linkFor(type: string, payload: unknown): InAppItem["link"] {
  const link = ruleFor(type)?.link;
  const id = (payload as Record<string, unknown> | null | undefined)?.[link?.payloadKey ?? ""];
  return link && typeof id === "string" && id.length > 0 ? { type: link.type, id } : null;
}

/** What a bell entry taken back says when it is opened from a list that still had it: fixed copy, opening nothing. */
const WITHDRAWN_COPY = { title: "No longer available", text: "What this notification announced has been taken down and is no longer available." };

export function withdrawnInAppItem(row: { id: string; type: string; createdAt: Date }): InAppItem {
  return { id: row.id, type: row.type, title: WITHDRAWN_COPY.title, text: WITHDRAWN_COPY.text, link: null, read: true, createdAt: row.createdAt.toISOString() };
}

export function toInAppItem(row: { id: string; type: string; payload: unknown; read: boolean; createdAt: Date }): InAppItem | null {
  const copy = inAppCopyFor(row.type);
  if (!copy) return null;
  return { id: row.id, type: row.type, title: copy.title, text: copy.text, link: linkFor(row.type, row.payload), read: row.read, createdAt: row.createdAt.toISOString() };
}
