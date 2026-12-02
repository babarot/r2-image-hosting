// Small images built byte by byte, with and without location metadata.

const enc = new TextEncoder();

function concat(...parts: (Uint8Array | number[] | string)[]): Uint8Array {
  const arrays = parts.map((p) =>
    typeof p === "string" ? enc.encode(p) : p instanceof Uint8Array ? p : new Uint8Array(p),
  );
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of arrays) {
    out.set(a, o);
    o += a.length;
  }
  return out;
}

const u16be = (n: number) => [(n >> 8) & 0xff, n & 0xff];
const u32be = (n: number) => [(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
const u32le = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// The GPSLatitude value 35/1 40/1 3030/100 as it is stored, outside the GPS IFD
export const gpsLatitudeBytes = new Uint8Array([
  ...u32le(35), ...u32le(1), ...u32le(40), ...u32le(1), ...u32le(3030), ...u32le(100),
]);

// Little-endian TIFF: IFD0 has Orientation and, with GPS, a GPSInfo entry pointing to a GPS IFD
// with GPSLatitudeRef (inline) and GPSLatitude (three rationals stored after the IFD).
export function tiff(withGps: boolean): Uint8Array {
  const orientation = [0x12, 0x01, 3, 0, ...u32le(1), 1, 0, 0, 0];
  if (!withGps) return concat("II", [42, 0], u32le(8), [1, 0], orientation, u32le(0));
  const gpsIfd = 8 + 2 + 2 * 12 + 4;
  const values = gpsIfd + 2 + 2 * 12 + 4;
  return concat(
    "II", [42, 0], u32le(8),
    [2, 0], orientation, [0x25, 0x88, 4, 0, ...u32le(1), ...u32le(gpsIfd)], u32le(0),
    [2, 0],
    [0x01, 0x00, 2, 0, ...u32le(2), 0x4e, 0, 0, 0],
    [0x02, 0x00, 5, 0, ...u32le(3), ...u32le(values)],
    u32le(0),
    gpsLatitudeBytes,
  );
}

export function xmp(withGps: boolean, inner = ""): string {
  const gps = withGps ? ' exif:GPSLatitude="35,40.5N" exif:GPSLongitude="139,45.5E"' : "";
  const element = withGps ? "<exif:GPSAltitude>12/1</exif:GPSAltitude>" : "";
  return `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" exif:PixelXDimension="1"${gps}>${element}${inner}</rdf:Description></rdf:RDF></x:xmpmeta>`;
}

const png1x1 = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const body = concat(type, data);
  return concat(u32be(data.length), body, u32be(crc32(body)));
}

// The 1x1 PNG with extra chunks inserted before IEND.
export function png(...chunks: [string, Uint8Array | string][]): Uint8Array {
  const iend = png1x1.length - 12;
  const extra = chunks.map(([type, data]) =>
    pngChunk(type, typeof data === "string" ? enc.encode(data) : data),
  );
  return concat(png1x1.subarray(0, iend), ...extra, png1x1.subarray(iend));
}

export function pngXmp(withGps: boolean): Uint8Array {
  return png(["iTXt", concat("XML:com.adobe.xmp", [0, 0, 0, 0, 0], xmp(withGps))]);
}

function jpegSegment(marker: number, data: Uint8Array): Uint8Array {
  return concat([0xff, marker], u16be(data.length + 2), data);
}

// SOI, APP1 segments, a tiny scan, EOI. Not decodable, but enough for the signature and metadata.
export function jpeg(...app1: Uint8Array[]): Uint8Array {
  return concat(
    [0xff, 0xd8],
    ...app1.map((d) => jpegSegment(0xe1, d)),
    jpegSegment(0xda, new Uint8Array([1, 2, 3])),
    [0x00, 0xff, 0xd9],
  );
}

export const jpegExif = (withGps: boolean) => jpeg(concat("Exif\0\0", tiff(withGps)));
export const jpegXmp = (withGps: boolean, inner = "") =>
  jpeg(concat("http://ns.adobe.com/xap/1.0/\0", xmp(withGps, inner)));

export function webpExif(withGps: boolean): Uint8Array {
  const chunk = (type: string, data: Uint8Array) =>
    concat(type, u32le(data.length), data, data.length % 2 ? [0] : []);
  const body = concat("WEBP", chunk("VP8L", new Uint8Array([0x2f, 0, 0, 0, 0])), chunk("EXIF", tiff(withGps)));
  return concat("RIFF", u32le(body.length), body);
}

export function gif(xmpText?: string): Uint8Array {
  const header = concat("GIF89a", [1, 0, 1, 0, 0, 0, 0]);
  const ext = xmpText
    ? concat(
        [0x21, 0xff, 0x0b],
        "XMP DataXMP",
        enc.encode(xmpText),
        // The magic trailer: 0x01, 0xFF down to 0x00, then the block terminator
        [0x01, ...Array.from({ length: 256 }, (_, i) => 255 - i), 0x00],
      )
    : new Uint8Array();
  return concat(header, ext, [0x3b]);
}

export function avif(withExifItem: boolean): Uint8Array {
  const box = (type: string, data: Uint8Array) => concat(u32be(data.length + 8), type, data);
  const ftyp = box("ftyp", concat("avif", u32be(0), "mif1", "avif"));
  const meta = box("meta", concat([0, 0, 0, 0], withExifItem ? "infe....Exif" : "infe....av01"));
  return concat(ftyp, meta);
}

// GPS written in the default namespace, without a prefix
export const xmpDefaultNamespace =
  '<x:xmpmeta xmlns:x="adobe:ns:meta/"><GPSLatitude xmlns="http://ns.adobe.com/exif/1.0/">35,40.5N</GPSLatitude></x:xmpmeta>';

export function utf16le(text: string): Uint8Array {
  const out = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i++) out[i * 2] = text.charCodeAt(i);
  return out;
}

export function jpegXmpBytes(xmpBytes: Uint8Array): Uint8Array {
  return jpeg(concat("http://ns.adobe.com/xap/1.0/\0", xmpBytes));
}

// A JPEG whose extended XMP is split into two segments, cut inside "GPSLatitude", written in
// reverse order so the reader has to put them back by their offsets.
export function jpegExtendedXmpSplit(): Uint8Array {
  const text = enc.encode(xmp(true));
  const cut = new TextDecoder().decode(text).indexOf("GPSLat") + 3;
  const guid = "0123456789ABCDEF0123456789ABCDEF";
  const part = (from: number, to: number) =>
    concat("http://ns.adobe.com/xmp/extension/\0", guid, u32be(text.length), u32be(from), text.subarray(from, to));
  return jpeg(concat("http://ns.adobe.com/xap/1.0/\0", xmp(false)), part(cut, text.length), part(0, cut));
}

// The GPS name is cut between two chunks of one extended XMP, and a chunk of another GUID sits
// at the offset between them. Joining all chunks by offset alone would read "GPS_Latitude".
export function jpegExtendedXmpForeignChunk(): Uint8Array {
  const text = enc.encode(xmp(true));
  const cut = new TextDecoder().decode(text).indexOf("GPSLat") + 3;
  const part = (guid: string, total: number, from: number, bytes: Uint8Array) =>
    concat("http://ns.adobe.com/xmp/extension/\0", guid, u32be(total), u32be(from), bytes);
  const a = "A".repeat(32);
  const b = "B".repeat(32);
  return jpeg(
    concat("http://ns.adobe.com/xap/1.0/\0", xmp(false)),
    part(a, text.length, 0, text.subarray(0, cut)),
    part(b, cut + 1, cut, enc.encode("_")),
    part(a, text.length, cut, text.subarray(cut)),
  );
}

// Chunks of one extended XMP that leave a gap
export function jpegExtendedXmpGap(): Uint8Array {
  const guid = "C".repeat(32);
  const part = (from: number, s: string) =>
    concat("http://ns.adobe.com/xmp/extension/\0", guid, u32be(20), u32be(from), s);
  return jpeg(part(0, "<x:xmp"), part(10, "meta/>"));
}

export function includes(haystack: Uint8Array, needle: Uint8Array | number[] | string): boolean {
  const n = typeof needle === "string" ? enc.encode(needle) : Uint8Array.from(needle);
  outer: for (let i = 0; i + n.length <= haystack.length; i++) {
    for (let k = 0; k < n.length; k++) if (haystack[i + k] !== n[k]) continue outer;
    return true;
  }
  return false;
}

export function pngCrcsAreValid(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let o = 8; o < bytes.length; ) {
    const length = view.getUint32(o);
    if (crc32(bytes.subarray(o + 4, o + 8 + length)) !== view.getUint32(o + 8 + length)) return false;
    o += 12 + length;
  }
  return true;
}

// DJI drones write the location in XMP with "Gps" in lower case
export const xmpDji =
  '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:drone-dji="http://www.dji.com/drone-dji/1.0/" drone-dji:GpsLatitude="+35.676200" drone-dji:GpsLongtitude="+139.650300" drone-dji:RelativeAltitude="+40.00"/></rdf:RDF></x:xmpmeta>';

// Two JPEGs back to back, as MPF stores the extra images of a phone photo
export function jpegMpf(): Uint8Array {
  return concat(jpegExif(false), jpegExif(true));
}

// A progressive-style JPEG whose Exif comes after the first scan
export function jpegExifAfterScan(): Uint8Array {
  const sos = jpegSegment(0xda, new Uint8Array([1, 2, 3]));
  return concat(
    [0xff, 0xd8],
    sos,
    [0x11, 0xff, 0x00, 0x22, 0xff, 0xd0, 0x33],
    jpegSegment(0xe1, concat("Exif\0\0", tiff(true))),
    sos,
    [0x44],
    [0xff, 0xd9],
  );
}

// A motion photo: a JPEG with an MP4 after its end
export function jpegWithVideo(): Uint8Array {
  return concat(jpeg(), u32be(24), "ftypmp42", u32be(0), "isommp42");
}

export function pngWithTrailingExif(): Uint8Array {
  return concat(png(), "Exif\0\0", tiff(true));
}

// TIFF whose GPSInfo entry is in IFD1 instead of IFD0
export function tiffGpsInIfd1(): Uint8Array {
  const orientation = [0x12, 0x01, 3, 0, ...u32le(1), 1, 0, 0, 0];
  const ifd1 = 8 + 2 + 12 + 4;
  const gpsIfd = ifd1 + 2 + 12 + 4;
  return concat(
    "II", [42, 0], u32le(8),
    [1, 0], orientation, u32le(ifd1),
    [1, 0], [0x25, 0x88, 4, 0, ...u32le(1), ...u32le(gpsIfd)], u32le(0),
    [1, 0], [0x01, 0x00, 2, 0, ...u32le(2), 0x4e, 0, 0, 0], u32le(0),
  );
}

// TIFF whose first GPS value points into the GPS IFD itself, over the next entry
export function tiffOverlappingGpsValue(): Uint8Array {
  const orientation = [0x12, 0x01, 3, 0, ...u32le(1), 1, 0, 0, 0];
  const gpsIfd = 8 + 2 + 2 * 12 + 4;
  const values = gpsIfd + 2 + 2 * 12 + 4;
  return concat(
    "II", [42, 0], u32le(8),
    [2, 0], orientation, [0x25, 0x88, 4, 0, ...u32le(1), ...u32le(gpsIfd)], u32le(0),
    [2, 0],
    [0x07, 0x00, 5, 0, ...u32le(3), ...u32le(gpsIfd + 2 + 12)],
    [0x04, 0x00, 5, 0, ...u32le(3), ...u32le(values)],
    u32le(0),
    gpsLatitudeBytes,
  );
}
