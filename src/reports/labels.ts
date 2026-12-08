import type { ActorRef } from "../lib/actors";

/** How the reports built after the first five print a stored value: in words a person reads ("bank_not_validated" -> "Bank not validated"). */
export const plainWords = (value: string | null | undefined): string => {
  if (!value) return "";
  const words = value.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

export const yesNo = (value: boolean | null | undefined): string => (value ? "Yes" : "No");

/** An admin named in a report: the name they were given, never their email. */
export const actorName = (id: string | null | undefined, actors: Map<string, ActorRef>): string => (id ? (actors.get(id)?.name ?? "An administrator") : "");
