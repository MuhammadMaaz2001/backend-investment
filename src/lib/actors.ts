import { z } from "zod";
import type { Prisma } from "../generated/prisma/client";
import { prisma } from "./prisma";
import { SYSTEM_ACTOR_ID } from "../config/constants";

/**
 * Every admin-facing field that names an admin user returns this shape instead of a bare id, so a
 * screen can show who did something without a second lookup. Admin-facing responses only: an
 * investor-facing response must never carry a reviewer's or admin's identity (see
 * kyc/investorSafeFields.ts), and nothing here is reachable from one.
 *
 * `name` is the name the super admin gave the admin when inviting them (users.display_name); null for an admin created some
 * other way, and a name is never invented from the email. The automated actor (the webhook raising an
 * activation request, a cancellation the system makes itself) is named "System" and has no email.
 */
export interface ActorRef {
  id: string;
  name: string | null;
  email: string | null;
}

export const actorEntity = z.object({
  id: z.string().uuid(),
  name: z.string().nullable().meta({ description: 'The name given at invitation; null for an admin who has none (show the email). "System" for the automated actor.' }),
  email: z.string().nullable().meta({ description: "Null for the automated actor." }),
});

type Db = Prisma.TransactionClient | typeof prisma;

/** Resolves every given user id in one query. Ids that no longer resolve still come back as an
 * actor carrying only their id, so a deleted account never turns into a missing field. */
export async function resolveActors(db: Db, ids: (string | null | undefined)[]): Promise<Map<string, ActorRef>> {
  const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  const result = new Map<string, ActorRef>();
  const realIds: string[] = [];
  for (const id of wanted) {
    if (id === SYSTEM_ACTOR_ID) result.set(id, { id, name: "System", email: null });
    else realIds.push(id);
  }
  if (realIds.length > 0) {
    const users = await db.user.findMany({ where: { id: { in: realIds } }, select: { id: true, email: true, displayName: true } });
    for (const u of users) result.set(u.id, { id: u.id, name: u.displayName, email: u.email });
  }
  return result;
}

export function actorOf(id: string | null | undefined, actors: Map<string, ActorRef>): ActorRef | null {
  if (!id) return null;
  return actors.get(id) ?? { id, name: id === SYSTEM_ACTOR_ID ? "System" : null, email: null };
}
