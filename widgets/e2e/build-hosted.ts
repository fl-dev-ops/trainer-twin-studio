import { resolve } from "node:path";

const output = process.argv[2];
if (!output) throw new Error("Pass the hosted widget test bundle output path.");
const result = await Bun.build({
  entrypoints: [resolve(import.meta.dir, "../src/widget.ts")],
  target: "browser",
  format: "iife",
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [{
    // The call itself is faked (no agent server): the test drives it through window.__widgetRoom.
    name: "fake-call-boundary",
    setup(builder) {
      const fixtures = resolve(import.meta.dir, "../../web/e2e/widget-fixtures");
      builder.onResolve({ filter: /web\/lib\/voice-client$/ }, (args) => args.importer.startsWith(fixtures) ? undefined : ({
        path: resolve(fixtures, "fake-voice-call.ts"),
      }));
      builder.onResolve({ filter: /shared\/call-waves$/ }, (args) => args.importer.startsWith(fixtures) ? undefined : ({
        path: resolve(fixtures, "fake-call-waves.ts"),
      }));
    },
  }],
});
if (!result.success) throw new AggregateError(result.logs, "Hosted widget test bundle failed");
const javascript = result.outputs.find((artifact) => artifact.path.endsWith(".js"));
if (!javascript) throw new Error("Hosted widget test build did not produce JavaScript.");
await Bun.write(output, javascript);
