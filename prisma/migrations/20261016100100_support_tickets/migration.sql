-- Slice 7.2 support tickets. Reshapes the two empty placeholder tables from the first migration and adds attachments and internal notes.
-- Prisma's schema has no syntax for CHECK constraints, partial indexes or triggers, so they exist only here
-- (schema.prisma points at this file).

-- The placeholder tables were never written to by any code. Refuse to run if that is no longer true,
-- because the new NOT NULL columns below have no safe value for an existing row.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "support_tickets") OR EXISTS (SELECT 1 FROM "ticket_messages") THEN
    RAISE EXCEPTION 'support_tickets or ticket_messages already hold rows; this migration reshapes them and assumes they are empty';
  END IF;
END
$$;

CREATE TYPE "TicketSenderKind" AS ENUM ('investor', 'admin');

-- ============================================================ support_tickets
-- target_type/target_id (a loose pointer) become two real foreign keys, so a link can only name a row that exists.
ALTER TABLE "support_tickets"
  DROP COLUMN "target_type",
  DROP COLUMN "target_id",
  ADD COLUMN "investment_id" UUID,
  ADD COLUMN "package_id" UUID,
  ADD COLUMN "last_message_at" TIMESTAMP(3) NOT NULL,
  ADD COLUMN "last_sender_kind" "TicketSenderKind" NOT NULL,
  ADD COLUMN "updated_at" TIMESTAMP(3) NOT NULL;

ALTER TABLE "support_tickets"
  ADD CONSTRAINT "support_tickets_investment_id_fkey" FOREIGN KEY ("investment_id") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "support_tickets_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "support_tickets_assigned_to_fkey" FOREIGN KEY ("assigned_to") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  -- A ticket is about an investment OR a package, not both (an investment already names its package).
  ADD CONSTRAINT "support_tickets_one_link_chk" CHECK ("investment_id" IS NULL OR "package_id" IS NULL),
  ADD CONSTRAINT "support_tickets_subject_chk" CHECK (length(btrim("subject")) > 0 AND length("subject") <= 200);

-- The admin queue (by status, longest-quiet first), one investor's tickets and the per-day limit, and "assigned to me".
CREATE INDEX "support_tickets_status_last_message_at_idx" ON "support_tickets" ("status", "last_message_at");
CREATE INDEX "support_tickets_investor_id_created_at_idx" ON "support_tickets" ("investor_id", "created_at");
CREATE INDEX "support_tickets_assigned_to_idx" ON "support_tickets" ("assigned_to") WHERE "assigned_to" IS NOT NULL;

-- ============================================================ ticket_messages
-- The thread. `sender` becomes `sender_id` (a real foreign key to users) beside the kind of sender; attachments get their own table.
ALTER TABLE "ticket_messages" DROP COLUMN "attachments";
ALTER TABLE "ticket_messages" RENAME COLUMN "sender" TO "sender_id";
ALTER TABLE "ticket_messages"
  ADD COLUMN "sender_kind" "TicketSenderKind" NOT NULL,
  ADD CONSTRAINT "ticket_messages_sender_id_fkey" FOREIGN KEY ("sender_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "ticket_messages_body_chk" CHECK (length(btrim("body")) > 0);
CREATE INDEX "ticket_messages_ticket_id_created_at_idx" ON "ticket_messages" ("ticket_id", "created_at");

-- ============================================================ ticket_attachments
-- A file on one message. Only the object key is stored (the file is re-linked on every read); the type and size are what
-- the server read back from the stored object, never what the client claimed.
CREATE TABLE "ticket_attachments" (
  "id" UUID NOT NULL,
  "ticket_id" UUID NOT NULL,
  "message_id" UUID NOT NULL,
  "object_key" TEXT NOT NULL,
  "file_name" TEXT NOT NULL,
  "content_type" TEXT NOT NULL,
  "size_bytes" INTEGER NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ticket_attachments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ticket_attachments_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "support_tickets"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ticket_attachments_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "ticket_messages"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ticket_attachments_content_type_chk" CHECK ("content_type" IN ('application/pdf', 'image/jpeg', 'image/png')),
  CONSTRAINT "ticket_attachments_size_chk" CHECK ("size_bytes" > 0 AND "size_bytes" <= 10485760)
);
-- One stored file belongs to one attachment, ever: a key cannot be attached twice.
CREATE UNIQUE INDEX "ticket_attachments_object_key_key" ON "ticket_attachments" ("object_key");
CREATE INDEX "ticket_attachments_message_id_idx" ON "ticket_attachments" ("message_id");
CREATE INDEX "ticket_attachments_ticket_id_idx" ON "ticket_attachments" ("ticket_id");

-- ============================================================ ticket_internal_notes
-- Admin-only notes. A separate table on purpose: no query that builds an investor's view ever reads it, so a missing
-- filter cannot leak one.
CREATE TABLE "ticket_internal_notes" (
  "id" UUID NOT NULL,
  "ticket_id" UUID NOT NULL,
  "author_id" UUID NOT NULL,
  "body" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ticket_internal_notes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ticket_internal_notes_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "support_tickets"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ticket_internal_notes_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ticket_internal_notes_body_chk" CHECK (length(btrim("body")) > 0)
);
CREATE INDEX "ticket_internal_notes_ticket_id_created_at_idx" ON "ticket_internal_notes" ("ticket_id", "created_at");

-- ============================================================ history is kept
-- A message, an attachment and a note are records of what was said: never edited, never deleted (the ticket's status and
-- assignment are the only things that change, and each change is in the audit log).
CREATE FUNCTION "refuse_ticket_history_change"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ticket_messages_append_only" BEFORE UPDATE OR DELETE ON "ticket_messages"
  FOR EACH ROW EXECUTE FUNCTION "refuse_ticket_history_change"();
CREATE TRIGGER "ticket_attachments_append_only" BEFORE UPDATE OR DELETE ON "ticket_attachments"
  FOR EACH ROW EXECUTE FUNCTION "refuse_ticket_history_change"();
CREATE TRIGGER "ticket_internal_notes_append_only" BEFORE UPDATE OR DELETE ON "ticket_internal_notes"
  FOR EACH ROW EXECUTE FUNCTION "refuse_ticket_history_change"();
