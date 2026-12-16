-- A public call lasts as long as its twin's setting says (Studio: Deployment."maxCallSeconds", 5 to 30 minutes, read by
-- lib/bots.ts publicSettingsOf). The check written with public calls fixed the length at 300 s at most, so any twin set
-- longer failed every public and widget start. The length is now the app's to decide; the row only has to carry one.
ALTER TABLE "InterviewSession" DROP CONSTRAINT session_owner_kind;
ALTER TABLE "InterviewSession"
  ADD CONSTRAINT session_owner_kind CHECK (
    ("userId" IS NOT NULL AND "anonymousId" IS NULL AND "anonymousName" IS NULL AND "anonymousIpHash" IS NULL)
    OR
    ("userId" IS NULL AND length("anonymousId") = 64 AND length("anonymousIpHash") = 64
      AND length(trim("anonymousName")) BETWEEN 1 AND 80
      AND "anonymousId" IS NOT NULL AND "anonymousIpHash" IS NOT NULL AND "anonymousName" IS NOT NULL
      AND "mode" = 'voice' AND "chargesOrg" AND "allowedSeconds" >= 1
      AND "allowedSeconds" IS NOT NULL AND "assignmentId" IS NULL AND "twinAssignmentId" IS NULL
      AND "contextId" IS NULL)
  );
