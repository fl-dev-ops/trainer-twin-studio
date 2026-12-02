-- Do's & Don'ts (lib/twin/playbook-rules.ts): the main rules of a skill's playbook, one list per skill (topic), shared by
-- every twin that uses it. Picked from the playbook only when asked ("Suggest from playbook"), then kept and changed by
-- the studio. Additive: no existing table changes. The twin doesn't read these yet.
-- CHECKs, the expression index and the trigger are not tracked by Prisma; they live only here.

-- CreateTable
CREATE TABLE "PlaybookRule" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "skillAgentId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "text" TEXT NOT NULL,
    "originalText" TEXT,
    "source" TEXT NOT NULL,
    "editedByUserId" TEXT,
    "removedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlaybookRule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PlaybookRule_skillAgentId_kind_position_key" ON "PlaybookRule"("skillAgentId", "kind", "position");

-- AddForeignKey
ALTER TABLE "PlaybookRule" ADD CONSTRAINT "PlaybookRule_skillAgentId_fkey" FOREIGN KEY ("skillAgentId") REFERENCES "Agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlaybookRule" ADD CONSTRAINT "PlaybookRule_editedByUserId_fkey" FOREIGN KEY ("editedByUserId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ===== checks =====
ALTER TABLE "PlaybookRule" ADD CONSTRAINT "PlaybookRule_kind_check" CHECK ("kind" IN ('do', 'dont'));
ALTER TABLE "PlaybookRule" ADD CONSTRAINT "PlaybookRule_position_check" CHECK ("position" >= 0);
ALTER TABLE "PlaybookRule" ADD CONSTRAINT "PlaybookRule_text_check" CHECK (char_length(btrim("text")) BETWEEN 1 AND 500);
-- A line from the playbook keeps the playbook's sentence; a line someone added has none.
ALTER TABLE "PlaybookRule" ADD CONSTRAINT "PlaybookRule_source_check" CHECK (
  ("source" IN ('playbook', 'edited') AND "originalText" IS NOT NULL) OR ("source" = 'added' AND "originalText" IS NULL));

-- ===== a playbook sentence is in a skill's list once (two suggests at the same time) =====
CREATE UNIQUE INDEX "PlaybookRule_original" ON "PlaybookRule"("skillAgentId", md5(lower("originalText"))) WHERE "originalText" IS NOT NULL;

-- ===== a rule is about a skill of its own org =====
CREATE FUNCTION tt_playbook_rule() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "Agent" a WHERE a.id = NEW."skillAgentId" AND a."orgId" = NEW."orgId" AND a."kind" = 'TWIN') THEN
    RAISE EXCEPTION 'A playbook rule is about a skill of its own organization';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER playbook_rule BEFORE INSERT OR UPDATE OF "orgId", "skillAgentId" ON "PlaybookRule" FOR EACH ROW EXECUTE FUNCTION tt_playbook_rule();
