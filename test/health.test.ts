import { expect, it } from "vitest";
import { request } from "./helpers";

it("answers the health check", async () => {
  const res = await request("/api/health");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
});
