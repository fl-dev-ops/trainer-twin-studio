"use client";

import { useParams } from "next/navigation";
import { CalibrationCards } from "@/components/calibration/calibration-cards";
import { api, pageNotFound, useApi } from "@/lib/api";

export default function TwinCalibrateCardsRoute() {
  const { id } = useParams<{ id: string }>();
  const { name, face, cardsOn, paused } = useApi(["twin.calibrations.list", id], () => api.twin.calibrations.list.query({ slug: id }));
  if (!cardsOn) pageNotFound();
  return <CalibrationCards slug={id} twinName={name} photoUrl={face.avatarUrl} blocked={paused} />;
}
