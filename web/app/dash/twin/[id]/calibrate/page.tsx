"use client";

import { useParams } from "next/navigation";
import { CalibrationCards } from "@/components/calibration/calibration-cards";
import { api, useApi } from "@/lib/api";

/** Calibrate: packs of ten questions (lib/calibration/methods/cards.ts). The voice call is at `/calibrate/call`, unlinked for now. */
export default function TwinCalibrateRoute() {
  const { id } = useParams<{ id: string }>();
  const { name, face, voiceId, paused, resume, score } = useApi(["twin.calibrations.list", id], () => api.twin.calibrations.list.query({ slug: id }));
  return <CalibrationCards slug={id} twinName={name} photoUrl={face.avatarUrl} voiceId={voiceId} blocked={paused} resume={resume} score={score} />;
}
