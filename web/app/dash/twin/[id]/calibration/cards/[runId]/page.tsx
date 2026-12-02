"use client";

import { useParams } from "next/navigation";
import { CardsReview } from "@/components/calibration/cards-review";
import { api, pageNotFound, useApi } from "@/lib/api";
import { dashRoute } from "@/lib/routes";

export default function TwinCardsReviewRoute() {
  const { id, runId } = useParams<{ id: string; runId: string }>();
  const run = useApi(["twin.calibrations.cards.get", runId], () => api.twin.calibrations.cards.get.query({ id: runId }));
  if (run.slug !== id) pageNotFound();
  return <CardsReview backHref={dashRoute(`/twin/${id}/calibration`)} run={run} />;
}
