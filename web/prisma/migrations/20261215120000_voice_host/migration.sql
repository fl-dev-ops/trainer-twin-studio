-- Pipecat voice calls (lib/voice.ts): which agent server has a session's call, and the hash of the browser's call token
-- (the whiteboard routes check a browser against it). Additive; the LiveKit columns stay so older sessions still open.
ALTER TABLE "InterviewSession"
  ADD COLUMN "voiceHost" TEXT,
  ADD COLUMN "voiceTokenHash" TEXT;
