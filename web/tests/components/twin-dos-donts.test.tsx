import { expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { dosDontsKey, TwinDosDonts } from "@/components/twin/twin-dos-donts";
import type { TwinOutputs } from "@/lib/twin/trpc";

type List = TwinOutputs["dosDonts"]["list"];

function render(list: List) {
  const client = new QueryClient();
  client.setQueryData(dosDontsKey("olga"), list);
  try {
    return renderToStaticMarkup(<QueryClientProvider client={client}><TwinDosDonts slug="olga" /></QueryClientProvider>);
  } finally {
    client.clear();
  }
}

const rule = (change: Partial<List[number]["dos"][number]>): List[number]["dos"][number] => ({
  id: "r", text: "Ask one question back before advising", originalText: "I ask one question back before giving advice.",
  source: "playbook", editedBy: null, inPlaybook: true, ...change,
});

test("an empty skill offers Suggest from playbook and Add, and says the twin doesn't follow them yet", () => {
  const html = render([{ skillAgentId: "s", name: "Price objections", dos: [], donts: [] }]);
  expect(html).toContain("Price objections");
  expect(html).toContain("Suggest from playbook");
  expect(html).toContain("No rules yet. Suggest them from the playbook, or add your own.");
  expect(html).toContain("Add a Do");
  expect(html).toContain("Add a Don&#x27;t");
  expect(html).toContain("Your twin doesn&#x27;t follow these yet.");
});

test("lines show where they came from, and a line no longer in the playbook is flagged", () => {
  const html = render([{
    skillAgentId: "s", name: "Price objections",
    dos: [rule({ id: "a" }), rule({ id: "b", text: "Ask twice", source: "edited", editedBy: "Olga", inPlaybook: false })],
    donts: [rule({ id: "c", text: "Talk over the client", originalText: null, source: "added", editedBy: "Sam", inPlaybook: null })],
  }]);
  expect(html).toContain("Edited by Olga");
  expect(html).toContain("Added by Sam");
  expect(html.match(/No longer in the playbook/g)).toHaveLength(1);
  expect(html).toContain("The playbook changed since some of these were picked.");
  expect(html.match(/From your playbook/g)).toHaveLength(2);
  expect(html).toContain('aria-label="Remove: Talk over the client"');
});

test("a twin with no skills says so", () => {
  expect(render([])).toContain("No skills yet");
});
