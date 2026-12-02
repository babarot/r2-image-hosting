export type ImageFormat = "jpeg" | "png" | "gif" | "webp" | "avif";

export type FormatInfo = {
  format: ImageFormat;
  extension: string;
  contentType: string;
};

const formats: Record<ImageFormat, FormatInfo> = {
  jpeg: { format: "jpeg", extension: "jpg", contentType: "image/jpeg" },
  png: { format: "png", extension: "png", contentType: "image/png" },
  gif: { format: "gif", extension: "gif", contentType: "image/gif" },
  webp: { format: "webp", extension: "webp", contentType: "image/webp" },
  avif: { format: "avif", extension: "avif", contentType: "image/avif" },
};

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

function startsWith(bytes: Uint8Array, signature: number[], offset = 0): boolean {
  return signature.every((b, i) => bytes[offset + i] === b);
}

// Tells the format from the file signature. The file name and the declared MIME type are not
// trusted: the stored extension and Content-Type come from here.
export function detectFormat(bytes: Uint8Array): FormatInfo | undefined {
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return formats.jpeg;
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return formats.png;
  const head6 = ascii(bytes, 0, 6);
  if (head6 === "GIF87a" || head6 === "GIF89a") return formats.gif;
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return formats.webp;
  if (isAvif(bytes)) return formats.avif;
  return undefined;
}

// AVIF is an ISO BMFF file whose ftyp box names avif or avis as the major or a compatible brand.
function isAvif(bytes: Uint8Array): boolean {
  if (bytes.length < 16 || ascii(bytes, 4, 4) !== "ftyp") return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = view.getUint32(0);
  if (size < 16 || size > bytes.length) return false;
  const brands = [ascii(bytes, 8, 4)];
  for (let i = 16; i + 4 <= size; i += 4) brands.push(ascii(bytes, i, 4));
  return brands.includes("avif") || brands.includes("avis");
}
