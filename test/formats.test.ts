import { describe, expect, it } from "vitest";
import { detectFormat } from "../src/worker/formats";
import { avif, gif, jpeg, png, webpExif } from "./fixtures";

describe("detectFormat", () => {
  it.each([
    ["jpeg", jpeg()],
    ["png", png()],
    ["gif", gif()],
    ["webp", webpExif(false)],
    ["avif", avif(false)],
  ])("tells %s from its signature", (format, bytes) => {
    expect(detectFormat(bytes)?.format).toBe(format);
  });

  it("refuses other files, whatever their name", () => {
    expect(detectFormat(new TextEncoder().encode("<svg xmlns=..."))).toBeUndefined();
    expect(detectFormat(new TextEncoder().encode("%PDF-1.7"))).toBeUndefined();
  });
});
