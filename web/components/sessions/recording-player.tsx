"use client";

import { RECORDING_ID } from "@/components/sessions/seek-button";
import { cn } from "@/lib/utils";

/**
 * A session's recording: the video when the call has one (LiveKit calls), else its audio (Pipecat calls record audio
 * only: agent/src/calls/recording.py). Key moments jump to a time in it (SeekButton).
 */
export function RecordingPlayer({ sessionId, hasVideo, hasAudio, className }: {
  sessionId: string;
  hasVideo: boolean;
  hasAudio: boolean;
  /** For the video; the audio player takes the width only. */
  className?: string;
}) {
  const base = `/api/sessions/${encodeURIComponent(sessionId)}`;
  if (hasVideo) {
    return <video id={RECORDING_ID} controls preload="metadata" playsInline src={`${base}/video`} className={className} />;
  }
  if (hasAudio) {
    return <audio id={RECORDING_ID} controls preload="metadata" src={`${base}/audio`} className={cn("h-10 w-full", className && "sm:w-60")} />;
  }
  return null;
}
