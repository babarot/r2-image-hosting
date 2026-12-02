import type { ImageFormat } from "./formats";

// Thrown when a file's metadata cannot be read with certainty. Such a file is not published, so
// location data cannot slip through a part the parser does not understand.
export class UnreadableMetadataError extends Error {}

export type MetadataBlock = {
  kind: "exif" | "xmp";
  offset: number;
  length: number;
  // For a JPEG extended XMP chunk: which extended XMP it belongs to, its full length, and where
  // this chunk's text goes in it
  extended?: { guid: string; totalLength: number; offset: number };
};

export type MetadataScan = {
  blocks: MetadataBlock[];
  // Metadata that cannot be read in place (compressed or hex-encoded chunks, AVIF items)
  unreadable: string[];
};

class Reader {
  readonly view: DataView;
  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  need(offset: number, length: number) {
    if (offset < 0 || length < 0 || offset + length > this.bytes.length) {
      throw new UnreadableMetadataError("metadata runs past the end of the file");
    }
  }
  u8(o: number) {
    this.need(o, 1);
    return this.view.getUint8(o);
  }
  u16be(o: number) {
    this.need(o, 2);
    return this.view.getUint16(o);
  }
  u32be(o: number) {
    this.need(o, 4);
    return this.view.getUint32(o);
  }
  u32le(o: number) {
    this.need(o, 4);
    return this.view.getUint32(o, true);
  }
  ascii(o: number, length: number) {
    this.need(o, length);
    return String.fromCharCode(...this.bytes.subarray(o, o + length));
  }
  startsWithAscii(o: number, text: string) {
    return o + text.length <= this.bytes.length && this.ascii(o, text.length) === text;
  }
}

const exifHeader = "Exif\0\0";
const xmpNamespace = "http://ns.adobe.com/xap/1.0/\0";
const xmpExtensionNamespace = "http://ns.adobe.com/xmp/extension/\0";

export function scanMetadata(bytes: Uint8Array, format: ImageFormat): MetadataScan {
  const r = new Reader(bytes);
  switch (format) {
    case "jpeg":
      return scanJpeg(r);
    case "png":
      return scanPng(r);
    case "webp":
      return scanWebp(r);
    case "gif":
      return scanGif(r);
    case "avif":
      return scanIsoBmff(r);
  }
}

function scanJpeg(r: Reader): MetadataScan {
  const result: MetadataScan = { blocks: [], unreadable: [] };
  let o = 2;
  while (o < r.bytes.length) {
    if (r.u8(o) !== 0xff) throw new UnreadableMetadataError("broken JPEG marker");
    const marker = r.u8(o + 1);
    if (marker === 0xff) {
      o += 1; // fill byte
      continue;
    }
    // Start of scan or end of image: the metadata segments all come before it.
    if (marker === 0xda || marker === 0xd9) break;
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      o += 2;
      continue;
    }
    const length = r.u16be(o + 2);
    if (length < 2) throw new UnreadableMetadataError("broken JPEG segment");
    const data = o + 4;
    const dataLength = length - 2;
    r.need(data, dataLength);
    if (marker === 0xe1) {
      if (r.startsWithAscii(data, exifHeader)) {
        result.blocks.push({ kind: "exif", offset: data + 6, length: dataLength - 6 });
      } else if (r.startsWithAscii(data, xmpNamespace)) {
        const skip = xmpNamespace.length;
        result.blocks.push({ kind: "xmp", offset: data + skip, length: dataLength - skip });
      } else if (r.startsWithAscii(data, xmpExtensionNamespace)) {
        // Extended XMP: a 32-byte GUID, the full length and the offset, then the XMP text
        const ns = xmpExtensionNamespace.length;
        const skip = ns + 32 + 8;
        if (dataLength < skip) throw new UnreadableMetadataError("broken extended XMP segment");
        const extended = {
          guid: r.ascii(data + ns, 32),
          totalLength: r.u32be(data + ns + 32),
          offset: r.u32be(data + ns + 32 + 4),
        };
        result.blocks.push({ kind: "xmp", offset: data + skip, length: dataLength - skip, extended });
      }
    }
    o = data + dataLength;
  }
  return result;
}

function scanPng(r: Reader): MetadataScan {
  const result: MetadataScan = { blocks: [], unreadable: [] };
  let o = 8;
  while (o < r.bytes.length) {
    const length = r.u32be(o);
    const type = r.ascii(o + 4, 4);
    const data = o + 8;
    r.need(data, length + 4);
    if (type === "eXIf") {
      result.blocks.push({ kind: "exif", offset: data, length });
    } else if (type === "zxIf") {
      result.unreadable.push("compressed Exif in a PNG zxIf chunk");
    } else if (type === "iTXt" || type === "zTXt" || type === "tEXt") {
      const keywordEnd = r.bytes.indexOf(0, data);
      if (keywordEnd < 0 || keywordEnd >= data + length) {
        throw new UnreadableMetadataError(`broken PNG ${type} chunk`);
      }
      const keyword = r.ascii(data, keywordEnd - data);
      // ImageMagick writes Exif, XMP, IPTC and 8BIM as "Raw profile type <name>", APP1 among them
      const isMetadata = /xmp|exif/i.test(keyword) || keyword.startsWith("Raw profile type");
      if (isMetadata && type === "iTXt" && keyword === "XML:com.adobe.xmp") {
        const compressed = r.u8(keywordEnd + 1) !== 0;
        if (compressed) {
          result.unreadable.push("compressed XMP in a PNG iTXt chunk");
        } else {
          // keyword\0 flag method language\0 translated\0 text
          let t = keywordEnd + 3;
          for (let zeros = 0; zeros < 2; zeros++) {
            const end = r.bytes.indexOf(0, t);
            if (end < 0 || end >= data + length) {
              throw new UnreadableMetadataError("broken PNG iTXt chunk");
            }
            t = end + 1;
          }
          result.blocks.push({ kind: "xmp", offset: t, length: data + length - t });
        }
      } else if (isMetadata) {
        // ImageMagick's "Raw profile type exif" and other encodings
        result.unreadable.push(`${keyword} in a PNG ${type} chunk`);
      }
    } else if (type === "IEND") {
      break;
    }
    o = data + length + 4;
  }
  return result;
}

function scanWebp(r: Reader): MetadataScan {
  const result: MetadataScan = { blocks: [], unreadable: [] };
  const end = Math.min(r.bytes.length, 8 + r.u32le(4));
  let o = 12;
  while (o + 8 <= end) {
    const type = r.ascii(o, 4);
    const length = r.u32le(o + 4);
    const data = o + 8;
    r.need(data, length);
    if (type === "EXIF") {
      // The chunk holds the TIFF data; some writers put the JPEG "Exif\0\0" header before it.
      const skip = r.startsWithAscii(data, exifHeader) ? 6 : 0;
      result.blocks.push({ kind: "exif", offset: data + skip, length: length - skip });
    } else if (type === "XMP ") {
      result.blocks.push({ kind: "xmp", offset: data, length });
    }
    o = data + length + (length % 2);
  }
  return result;
}

function scanGif(r: Reader): MetadataScan {
  const result: MetadataScan = { blocks: [], unreadable: [] };
  // XMP lives in an application extension; its text is spread over sub-blocks, so report the
  // whole extension for the text search.
  const marker = [0x21, 0xff, 0x0b, ...new TextEncoder().encode("XMP DataXMP")];
  for (let o = 0; o + marker.length <= r.bytes.length; o++) {
    if (marker.every((b, i) => r.bytes[o + i] === b)) {
      let t = o + marker.length;
      while (t < r.bytes.length && r.bytes[t] !== 0) t += r.bytes[t] + 1;
      result.blocks.push({ kind: "xmp", offset: o + marker.length, length: t - o - marker.length });
    }
  }
  return result;
}

function scanIsoBmff(r: Reader): MetadataScan {
  const result: MetadataScan = { blocks: [], unreadable: [] };
  // Exif and XMP are items of the meta box, located through iloc. Until they can be removed in
  // place, any such item makes the file unreadable here.
  let o = 0;
  while (o + 8 <= r.bytes.length) {
    const size = r.u32be(o);
    const type = r.ascii(o + 4, 4);
    if (size < 8) throw new UnreadableMetadataError("unsupported ISO BMFF box size");
    r.need(o, size);
    // Any box but the image data may hold metadata (meta at the top, or under moov for avis).
    if (type !== "mdat") {
      const text = new TextDecoder("latin1").decode(r.bytes.subarray(o, o + size));
      if (text.includes("Exif") || text.includes("application/rdf+xml")) {
        result.unreadable.push("Exif or XMP item in an AVIF file");
      }
    }
    o += size;
  }
  return result;
}

const gpsInfoTag = 0x8825;

// Whether the TIFF data of an Exif block has a GPS IFD.
export function exifHasGps(bytes: Uint8Array, block: MetadataBlock): boolean {
  const r = new Reader(bytes.subarray(block.offset, block.offset + block.length));
  const order = r.ascii(0, 2);
  if (order !== "II" && order !== "MM") throw new UnreadableMetadataError("unknown TIFF byte order");
  const le = order === "II";
  const u16 = (o: number) => (r.need(o, 2), r.view.getUint16(o, le));
  const u32 = (o: number) => (r.need(o, 4), r.view.getUint32(o, le));
  if (u16(2) !== 42) throw new UnreadableMetadataError("not TIFF data");
  const ifd0 = u32(4);
  const count = u16(ifd0);
  for (let i = 0; i < count; i++) {
    if (u16(ifd0 + 2 + i * 12) === gpsInfoTag) return true;
  }
  return false;
}

// Whether XMP text names a GPS property (GPSLatitude and the like), with or without a prefix.
// XML does not allow character references in names, so the name is always spelled out; NULs are
// dropped first so UTF-16 and UTF-32 text matches too.
export function xmpTextHasGps(bytes: Uint8Array): boolean {
  const text = new TextDecoder("latin1").decode(bytes).replace(/\0/g, "");
  return /GPS[A-Z][A-Za-z]/.test(text);
}

function xmpHasGps(bytes: Uint8Array, blocks: MetadataBlock[]): boolean {
  const slice = (b: MetadataBlock) => bytes.subarray(b.offset, b.offset + b.length);
  if (blocks.some((b) => !b.extended && xmpTextHasGps(slice(b)))) return true;
  // A JPEG extended XMP is split over segments, and a file may hold the chunks of several. Put
  // each back together by its GUID, as readers do, so a name cut at a chunk boundary is found
  // and chunks of another GUID cannot be slipped in between.
  const byGuid = new Map<string, MetadataBlock[]>();
  for (const b of blocks) {
    if (!b.extended) continue;
    byGuid.set(b.extended.guid, [...(byGuid.get(b.extended.guid) ?? []), b]);
  }
  for (const chunks of byGuid.values()) {
    if (xmpTextHasGps(joinExtendedXmp(bytes, chunks))) return true;
  }
  return false;
}

// Joins the chunks of one extended XMP, refusing chunks that disagree on the full length, leave
// a gap or overlap.
function joinExtendedXmp(bytes: Uint8Array, chunks: MetadataBlock[]): Uint8Array {
  const total = chunks[0].extended?.totalLength ?? 0;
  // The chunks are all in this file, so the full length cannot exceed it.
  if (total > bytes.length) throw new UnreadableMetadataError("extended XMP longer than the file");
  const sorted = [...chunks].sort((a, b) => (a.extended?.offset ?? 0) - (b.extended?.offset ?? 0));
  const joined = new Uint8Array(total);
  let next = 0;
  for (const c of sorted) {
    const ext = c.extended;
    if (!ext || ext.totalLength !== total || ext.offset !== next || next + c.length > total) {
      throw new UnreadableMetadataError("inconsistent extended XMP chunks");
    }
    joined.set(bytes.subarray(c.offset, c.offset + c.length), next);
    next += c.length;
  }
  if (next !== total) throw new UnreadableMetadataError("incomplete extended XMP");
  return joined;
}

export type LocationCheck = { hasLocation: boolean; unreadable: string[] };

export function checkLocation(bytes: Uint8Array, format: ImageFormat): LocationCheck {
  const scan = scanMetadata(bytes, format);
  const hasLocation =
    scan.blocks.some((b) => b.kind === "exif" && exifHasGps(bytes, b)) ||
    xmpHasGps(bytes, scan.blocks.filter((b) => b.kind === "xmp"));
  return { hasLocation, unreadable: scan.unreadable };
}
