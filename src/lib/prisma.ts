import "dotenv/config";
import { PrismaClient } from "../generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { fieldEncryptionExtension } from "../security/fieldEncryption";
import { SerialisedClient } from "./serialisedPool";
import { DB_SESSION_OPTIONS } from "./dbSession";

// The pool takes one query at a time per connection (see serialisedPool.ts): Prisma starts a transaction's relation loads together.
// Every connection's session is UTC (dbSession.ts).
const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL, Client: SerialisedClient, options: DB_SESSION_OPTIONS });
const base = new PrismaClient({ adapter });

// Sensitive columns are encrypted at rest by this extension (security/fieldEncryption.ts); the rest of the code sees
// the same models and field names as before, which is why the type stays PrismaClient.
export const prisma = base.$extends(
  fieldEncryptionExtension((base as unknown as { _runtimeDataModel: unknown })._runtimeDataModel),
) as unknown as PrismaClient;
