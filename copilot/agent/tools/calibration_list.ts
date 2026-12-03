import { defineTool } from "eve/tools";
import { z } from "zod";
import { studioResult } from "../lib/studio";

export default defineTool({
  description:
    "Read how the trainer's twin is calibrated, newest first. `scores`: per twin, packs done of the packs needed and its accuracy (percent of answers that felt like the coach), null until enough packs are done (then say how many are left; never estimate a score). `packs`: packs of 10 questions where answers were marked like or off: twin, who, when, how many marked and off, complete, and test (a team member's pack, which never counts toward the score). `calls`: earlier voice calibration calls (session id, answers rated, off). Filter by twin slug. 20 per page: pass nextOffset back as offset. Not the questions, the twin's replies or the reasons; session_read reads a call's session.",
  inputSchema: z.object({
    twin: z.string().trim().min(1).max(200).optional(),
    offset: z.number().int().nonnegative().optional(),
  }).strict(),
  async execute(input, ctx) {
    return studioResult(ctx, { action: "listCalibrations", ...input });
  },
});
