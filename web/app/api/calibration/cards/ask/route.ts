import { z } from "zod";
import { askCard } from "@/lib/calibration/methods/cards";
import { AppError, errorResponse, refusals } from "@/lib/errors";
import { studioOrRefusal } from "@/lib/org";

const body = z.object({ sessionId: z.string().min(1).max(100), answerId: z.string().min(1).max(100) });

/**
 * Asks a card with the twin's reply streamed as it is written: one JSON object per line, `{ text }` for each piece, then
 * `{ reply }` (the saved reply, which replaces the pieces) or `{ error, code }`. Same rules as calibrations.cards.ask.
 */
export async function POST(request: Request) {
  const org = await studioOrRefusal();
  if (org instanceof Response) return org;
  const input = body.safeParse(await request.json().catch(() => null));
  if (!input.success) return errorResponse(refusals.invalidInput("sessionId and answerId are required"));
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      // The person may leave mid-reply: the reply is still saved, there is just no one to send it to.
      const send = (value: unknown) => {
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
        } catch {}
      };
      try {
        const { reply } = await askCard({ orgId: org.id, userId: org.user.id, ...input.data, onText: (text) => send({ text }) });
        send({ reply });
      } catch (error) {
        if (!(error instanceof AppError)) console.error("[calibration] cards ask failed:", error);
        send(error instanceof AppError ? { error: error.message, code: error.code } : { error: "Something went wrong. Try again." });
      }
      try {
        controller.close();
      } catch {}
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" } });
}
