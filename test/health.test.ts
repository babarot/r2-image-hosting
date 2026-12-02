import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";

it("answers the health check", async () => {
  const res = await SELF.fetch("https://admin.example/api/health");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
});
