"use client";

import type { ReactNode } from "react";

export const RECORDING_ID = "session-recording";

/** Jumps the session recording (its video or audio) to `seconds` and plays it. */
export function SeekButton({ seconds, className, children }: { seconds: number; className?: string; children: ReactNode }) {
  return (
    <button
      type="button"
      className={className}
      onClick={() => {
        const recording = document.getElementById(RECORDING_ID) as HTMLMediaElement | null;
        if (!recording) return;
        recording.currentTime = seconds;
        void recording.play().catch(() => {});
        recording.scrollIntoView({ behavior: "smooth", block: "center" });
      }}
    >
      {children}
    </button>
  );
}
