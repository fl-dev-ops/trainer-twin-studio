import { afterEach, expect, spyOn, test } from "bun:test";
import { ChromaNotFoundError } from "chromadb";
import { ChromaTenantService } from "@/lib/chroma-tenant";

// Loaded under its own specifier: other test files replace "@/lib/main-collection" with fakes for the whole run.
const { MainCollectionService } = (await import("../../lib/main-collection.ts?main-collection-open")) as typeof import("@/lib/main-collection");

let created = 0;
let client: ReturnType<typeof spyOn> | undefined;
afterEach(() => { client?.mockRestore(); created = 0; });

function open(getCollection: () => Promise<unknown>) {
  client = spyOn(ChromaTenantService, "getClient").mockResolvedValue({
    getCollection, getOrCreateCollection: async () => { created++; return "created"; },
  } as never);
}

test("an existing collection is opened with a read", async () => {
  open(async () => "existing");
  expect(await MainCollectionService.getCollection("open-existing") as unknown).toBe("existing");
  expect(created).toBe(0);
});

test("a missing collection is created", async () => {
  open(async () => { throw new ChromaNotFoundError("missing"); });
  expect(await MainCollectionService.getCollection("open-missing") as unknown).toBe("created");
});

test("any other failure is not answered with a create", async () => {
  open(async () => { throw new Error("down"); });
  await expect(MainCollectionService.getCollection("open-down")).rejects.toThrow("down");
  expect(created).toBe(0);
});
