import { expect, it } from "vitest";
import { request } from "./helpers";

it("answers the health check", async () => {
  const res = await request("/api/health");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
});

it("tells the admin UI the app name and public base URL", async () => {
  const res = await request("/api/config");
  expect(await res.json()).toEqual({ appName: "r2-image-hosting", publicBaseUrl: "https://media.example" });
});
