import { afterEach, expect, it, vi } from "vitest";
import { purgeWithApi } from "../src/worker/purge";
import { testEnv } from "./helpers";

afterEach(() => vi.restoreAllMocks());

const env = { ...testEnv, PUBLIC_ZONE_ID: "zone", CACHE_PURGE_TOKEN: "token" };
const ok = () => new Response(JSON.stringify({ success: true }));

it("purges the exact URL and its host-and-path prefix", async () => {
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => ok());
  expect(await purgeWithApi(env, "https://media.example/assets/a.png")).toBe("purged");
  const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
  expect(bodies).toEqual([
    { files: ["https://media.example/assets/a.png"] },
    { prefixes: ["media.example/assets/a.png"] },
  ]);
  const [url, init] = fetchMock.mock.calls[0];
  expect(String(url)).toBe("https://api.cloudflare.com/client/v4/zones/zone/purge_cache");
  expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer token");
});

it("reports a failed purge, by status or by success: false", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 403 }));
  await expect(purgeWithApi(env, "https://media.example/assets/a.png")).rejects.toThrow(/403/);
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ success: false })));
  await expect(purgeWithApi(env, "https://media.example/assets/a.png")).rejects.toThrow();
});

it("says so when it is not configured", async () => {
  expect(await purgeWithApi(testEnv, "https://media.example/assets/a.png")).toBe("not configured");
});
