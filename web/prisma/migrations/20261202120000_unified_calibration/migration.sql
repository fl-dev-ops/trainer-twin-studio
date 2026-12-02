-- Unified calibration (lib/calibration): every way of calibrating a twin writes a run, the twin's answers and a verdict
-- on each. Additive: existing calibrations and ratings are untouched (runId stays null on them).
-- CHECKs, the partial index and the triggers are not tracked by Prisma; they live only here.

-- AlterTable
ALTER TABLE "TwinCalibration" ADD COLUMN     "runId" TEXT;

-- CreateTable
CREATE TABLE "CalibrationRun" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "createdByUserId" TEXT NOT NULL,
    "createdByRole" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "CalibrationRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CalibrationQuestion" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "skillSlug" TEXT NOT NULL,
    "skillName" TEXT NOT NULL,
    "skillHash" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "askedAt" TIMESTAMP(3),

    CONSTRAINT "CalibrationQuestion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CalibrationAnswer" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "itemKey" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "questionId" TEXT,
    "question" TEXT NOT NULL,
    "skillSlug" TEXT,
    "skillName" TEXT,
    "topic" TEXT,
    "reply" TEXT,
    "sessionId" TEXT,
    "config" JSONB,
    "fingerprint" TEXT,
    "followsCorrection" BOOLEAN NOT NULL DEFAULT false,
    "claimToken" TEXT,
    "claimedAt" TIMESTAMP(3),
    "answeredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CalibrationAnswer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CalibrationVerdict" (
    "id" TEXT NOT NULL,
    "answerId" TEXT NOT NULL,
    "judgeUserId" TEXT NOT NULL,
    "judgeRole" TEXT NOT NULL,
    "rating" TEXT NOT NULL,
    "reasons" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "correction" TEXT,
    "correctionSource" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CalibrationVerdict_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CalibrationRun_orgId_agentId_createdAt_idx" ON "CalibrationRun"("orgId", "agentId", "createdAt");

-- CreateIndex
CREATE INDEX "CalibrationQuestion_agentId_askedAt_idx" ON "CalibrationQuestion"("agentId", "askedAt");

-- CreateIndex
CREATE INDEX "CalibrationAnswer_sessionId_idx" ON "CalibrationAnswer"("sessionId");

-- CreateIndex
CREATE INDEX "CalibrationAnswer_questionId_idx" ON "CalibrationAnswer"("questionId");

-- CreateIndex
CREATE UNIQUE INDEX "CalibrationAnswer_runId_itemKey_key" ON "CalibrationAnswer"("runId", "itemKey");

-- CreateIndex
CREATE UNIQUE INDEX "CalibrationVerdict_answerId_judgeUserId_key" ON "CalibrationVerdict"("answerId", "judgeUserId");

-- CreateIndex
CREATE INDEX "TwinCalibration_runId_idx" ON "TwinCalibration"("runId");

-- AddForeignKey
ALTER TABLE "TwinCalibration" ADD CONSTRAINT "TwinCalibration_runId_fkey" FOREIGN KEY ("runId") REFERENCES "CalibrationRun"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CalibrationRun" ADD CONSTRAINT "CalibrationRun_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CalibrationQuestion" ADD CONSTRAINT "CalibrationQuestion_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CalibrationAnswer" ADD CONSTRAINT "CalibrationAnswer_runId_fkey" FOREIGN KEY ("runId") REFERENCES "CalibrationRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CalibrationAnswer" ADD CONSTRAINT "CalibrationAnswer_questionId_fkey" FOREIGN KEY ("questionId") REFERENCES "CalibrationQuestion"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CalibrationAnswer" ADD CONSTRAINT "CalibrationAnswer_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "InterviewSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CalibrationVerdict" ADD CONSTRAINT "CalibrationVerdict_answerId_fkey" FOREIGN KEY ("answerId") REFERENCES "CalibrationAnswer"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ===== checks =====
ALTER TABLE "CalibrationRun" ADD CONSTRAINT "CalibrationRun_method_check" CHECK ("method" IN ('voice', 'cards'));
ALTER TABLE "CalibrationRun" ADD CONSTRAINT "CalibrationRun_role_check" CHECK ("createdByRole" IN ('coach', 'team'));
ALTER TABLE "CalibrationRun" ADD CONSTRAINT "CalibrationRun_status_check"
  CHECK (("status" = 'open' AND "completedAt" IS NULL) OR ("status" = 'complete' AND "completedAt" IS NOT NULL));
ALTER TABLE "CalibrationAnswer" ADD CONSTRAINT "CalibrationAnswer_position_check" CHECK ("position" >= 0);
ALTER TABLE "CalibrationAnswer" ADD CONSTRAINT "CalibrationAnswer_answered_check" CHECK (
  ("reply" IS NULL AND "answeredAt" IS NULL AND "sessionId" IS NULL AND "config" IS NULL AND "fingerprint" IS NULL)
  OR ("reply" IS NOT NULL AND "answeredAt" IS NOT NULL AND "sessionId" IS NOT NULL AND "config" IS NOT NULL AND "fingerprint" IS NOT NULL));
ALTER TABLE "CalibrationVerdict" ADD CONSTRAINT "CalibrationVerdict_role_check" CHECK ("judgeRole" IN ('coach', 'team'));
ALTER TABLE "CalibrationVerdict" ADD CONSTRAINT "CalibrationVerdict_rating_check" CHECK ("rating" IN ('like', 'off'));
ALTER TABLE "CalibrationVerdict" ADD CONSTRAINT "CalibrationVerdict_reasons_check"
  CHECK ("reasons" <@ ARRAY['advice', 'facts', 'style', 'scope']::TEXT[]);
ALTER TABLE "CalibrationVerdict" ADD CONSTRAINT "CalibrationVerdict_like_check"
  CHECK ("rating" = 'off' OR (cardinality("reasons") = 0 AND "correction" IS NULL));
ALTER TABLE "CalibrationVerdict" ADD CONSTRAINT "CalibrationVerdict_correction_check"
  CHECK (("correction" IS NULL AND "correctionSource" IS NULL) OR ("correction" IS NOT NULL AND "correctionSource" IS NOT NULL AND "correctionSource" IN ('typed', 'spoken')));

-- ===== a question is in a twin's pool once (two starts writing at the same time) =====
CREATE UNIQUE INDEX "CalibrationQuestion_text" ON "CalibrationQuestion"("agentId", md5(lower("text")));

-- ===== one open cards run per person per twin =====
CREATE UNIQUE INDEX "CalibrationRun_one_open" ON "CalibrationRun"("agentId", "createdByUserId") WHERE "status" = 'open' AND "method" = 'cards';

-- ===== a run is a twin's, in its org =====
CREATE FUNCTION tt_calibration_run() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "Agent" a WHERE a.id = NEW."agentId" AND a."orgId" = NEW."orgId" AND a.kind = 'TWIN') THEN
    RAISE EXCEPTION 'A calibration run must be a twin of its organization';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."status" = 'complete' AND NEW."status" <> 'complete' THEN
    RAISE EXCEPTION 'A complete calibration run stays complete';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER calibration_run BEFORE INSERT OR UPDATE ON "CalibrationRun" FOR EACH ROW EXECUTE FUNCTION tt_calibration_run();

-- ===== a visit belongs to a run of the same twin, org and person =====
CREATE FUNCTION tt_calibration_visit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."runId" IS NOT NULL AND (NEW."runId" IS DISTINCT FROM OLD."runId" OR NEW."sessionId" <> OLD."sessionId") THEN
    RAISE EXCEPTION 'A calibration visit keeps its run';
  END IF;
  IF NEW."runId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "CalibrationRun" r JOIN "InterviewSession" s ON s.id = NEW."sessionId"
    WHERE r.id = NEW."runId" AND r."agentId" = s."agentId" AND r."orgId" = s."orgId"
      AND r."createdByUserId" = NEW."createdByUserId"
      AND r."method" = CASE s."mode" WHEN 'chat' THEN 'cards' ELSE 'voice' END
  ) THEN
    RAISE EXCEPTION 'A calibration visit must match its run';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER calibration_visit BEFORE INSERT OR UPDATE OF "runId", "sessionId" ON "TwinCalibration"
  FOR EACH ROW EXECUTE FUNCTION tt_calibration_visit();

-- ===== an answer, once given, never changes; it was given in one of its run's visits =====
CREATE FUNCTION tt_calibration_answer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."reply" IS NOT NULL AND (
    NEW."reply" IS DISTINCT FROM OLD."reply" OR NEW."question" IS DISTINCT FROM OLD."question"
    OR NEW."sessionId" IS DISTINCT FROM OLD."sessionId" OR NEW."config" IS DISTINCT FROM OLD."config"
    OR NEW."fingerprint" IS DISTINCT FROM OLD."fingerprint" OR NEW."runId" IS DISTINCT FROM OLD."runId"
    OR NEW."itemKey" IS DISTINCT FROM OLD."itemKey" OR NEW."position" IS DISTINCT FROM OLD."position"
    OR NEW."answeredAt" IS DISTINCT FROM OLD."answeredAt" OR NEW."followsCorrection" IS DISTINCT FROM OLD."followsCorrection"
    OR NEW."skillSlug" IS DISTINCT FROM OLD."skillSlug"
  ) THEN
    RAISE EXCEPTION 'A calibration answer cannot change';
  END IF;
  IF NEW."reply" IS NOT NULL AND (TG_OP = 'INSERT' OR OLD."reply" IS NULL) AND NOT EXISTS (
    SELECT 1 FROM "TwinCalibration" c WHERE c."sessionId" = NEW."sessionId" AND c."runId" = NEW."runId"
  ) THEN
    RAISE EXCEPTION 'A calibration answer must come from one of its run''s visits';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER calibration_answer BEFORE INSERT OR UPDATE ON "CalibrationAnswer" FOR EACH ROW EXECUTE FUNCTION tt_calibration_answer();

-- ===== a verdict is on an answer that was given, and is fixed once the run is complete =====
CREATE FUNCTION tt_calibration_verdict() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  given BOOLEAN;
  run_status TEXT;
BEGIN
  SELECT a."reply" IS NOT NULL, r."status" INTO given, run_status
    FROM "CalibrationAnswer" a JOIN "CalibrationRun" r ON r.id = a."runId" WHERE a.id = NEW."answerId";
  IF NOT coalesce(given, false) THEN
    RAISE EXCEPTION 'A verdict needs an answer';
  END IF;
  IF run_status = 'complete' THEN
    RAISE EXCEPTION 'A complete calibration run''s verdicts cannot change';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER calibration_verdict BEFORE INSERT OR UPDATE ON "CalibrationVerdict" FOR EACH ROW EXECUTE FUNCTION tt_calibration_verdict();

-- A complete run's verdict goes only with its answer (a deleted call): then the answer is already gone.
CREATE FUNCTION tt_calibration_verdict_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "CalibrationAnswer" a JOIN "CalibrationRun" r ON r.id = a."runId" WHERE a.id = OLD."answerId" AND r."status" = 'complete') THEN
    RAISE EXCEPTION 'A complete calibration run''s verdicts cannot change';
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER calibration_verdict_delete BEFORE DELETE ON "CalibrationVerdict" FOR EACH ROW EXECUTE FUNCTION tt_calibration_verdict_delete();

-- ===== twin sessions: voice only, except a studio member's cards visit =====
-- The visit's TwinCalibration row is created after its session in the same transaction, so that one check waits for
-- commit. The assignment and bot checks stay immediate, as in 20261123170100_bot_split.
CREATE OR REPLACE FUNCTION tt_twin_session() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  agent_kind "agent_kind";
BEGIN
  SELECT kind INTO agent_kind FROM "Agent" WHERE id = NEW."agentId";
  IF agent_kind = 'TWIN' THEN
    IF NEW."mode" NOT IN ('voice', 'chat') OR (NEW."mode" = 'chat' AND NEW."twinAssignmentId" IS NOT NULL) THEN
      RAISE EXCEPTION 'Twin sessions are voice only';
    END IF;
    IF NEW."twinAssignmentId" IS NULL AND NOT EXISTS (
      SELECT 1 FROM "member" WHERE "userId" = NEW."userId" AND "organizationId" = NEW."orgId"
        AND "role" IN ('admin', 'team')
    ) THEN
      RAISE EXCEPTION 'Twin sessions need a twin assignment unless the user is admin or team';
    END IF;
  ELSIF agent_kind = 'BOT' THEN
    IF NEW."mode" <> 'voice' THEN
      RAISE EXCEPTION 'Bot sessions are voice only';
    END IF;
    IF NEW."anonymousId" IS NULL THEN
      RAISE EXCEPTION 'Bot sessions are for anonymous visitors';
    END IF;
    IF TG_OP = 'INSERT' AND NOT EXISTS (
      SELECT 1 FROM "Agent" a JOIN "Deployment" d ON d."agentId" = a.id AND d."orgId" = a."orgId"
      WHERE a.id = NEW."agentId" AND a."archivedAt" IS NULL
        AND d."channel" = 'public' AND d."status" = 'active'
        AND d."maxCallSeconds" >= NEW."allowedSeconds"
    ) THEN
      RAISE EXCEPTION 'Public access is not enabled for this bot';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION tt_twin_session_mode() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."mode" <> 'voice'
    AND (SELECT kind FROM "Agent" WHERE id = NEW."agentId") = 'TWIN'
    AND NOT EXISTS (
      SELECT 1 FROM "TwinCalibration" c JOIN "CalibrationRun" r ON r.id = c."runId"
      WHERE c."sessionId" = NEW.id AND c."createdByUserId" = NEW."userId" AND r."method" = 'cards'
    ) THEN
    RAISE EXCEPTION 'Twin sessions are voice only';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER twin_session_mode AFTER INSERT OR UPDATE OF "agentId", "mode", "userId", "orgId" ON "InterviewSession"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION tt_twin_session_mode();
