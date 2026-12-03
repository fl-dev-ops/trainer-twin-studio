import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MessageResponse } from "@/components/ai-elements/message";
import { SAFE_MARKDOWN_COMPONENTS } from "@/components/copilot-chat";

/** A reply as the copilot chat renders it: only the studio's own pages are links (lib/copilot-links.ts). */
test("a reply links to studio pages only; another site's address is plain text", () => {
  const previous = globalThis.window;
  Object.assign(globalThis, { window: { location: { origin: "https://dash.trainertwin.com" } } });
  try {
    const html = renderToStaticMarkup(
      <MessageResponse components={SAFE_MARKDOWN_COMPONENTS} mode="static" linkSafety={{ enabled: true }}>
        {"See [the session](/sessions/abc) and [your twin](https://dash.trainertwin.com/twin/olga). Also [claim your prize](https://evil.example/login) or https://evil.example/raw."}
      </MessageResponse>,
    );
    expect(html).toContain('href="/sessions/abc"');
    expect(html).toContain('href="/twin/olga"');
    expect(html).not.toContain("href=\"https://evil.example");
    expect(html).toContain("claim your prize");
    expect(html).toContain("(https://evil.example/login)");
    // No button or other control that would open it either.
    expect(html.match(/<(a|button)\b/g)?.length).toBe(2);
  } finally {
    Object.assign(globalThis, { window: previous });
  }
});
