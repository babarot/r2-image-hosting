import { afterEach, expect, it, vi } from "vitest";
import { purgeWithApi } from "../src/worker/purge";
import { testEnv } from "./helpers";

afterEach(() => vi.restoreAllMocks());

it("purges by the host-and-path prefix, so query-string variants go too", async () => {
  const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
  const env = { ...testEnv, PUBLIC_ZONE_ID: "zone", CACHE_PURGE_TOKEN: "token" };
  expect(await purgeWithApi(env, "https://media.example/assets/a.png")).toBe("purged");
  const [url, init] = fetchMock.mock.calls[0];
  expect(String(url)).toBe("https://api.cloudflare.com/client/v4/zones/zone/purge_cache");
  expect(JSON.parse(String(init?.body))).toEqual({ prefixes: ["media.example/assets/a.png"] });
  expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer token");
});

it("reports a failed purge", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 403 }));
  const env = { ...testEnv, PUBLIC_ZONE_ID: "zone", CACHE_PURGE_TOKEN: "token" };
  await expect(purgeWithApi(env, "https://media.example/assets/a.png")).rejects.toThrow(/403/);
});

it("says so when it is not configured", async () => {
  expect(await purgeWithApi(testEnv, "https://media.example/assets/a.png")).toBe("not configured");
});
