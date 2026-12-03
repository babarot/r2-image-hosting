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
  // For a PNG chunk: where the chunk starts, so its CRC can be recomputed after an edit
  pngChunk?: number;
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
  let end = scanJpegImage(r, 0, result);
  // Phones put more images (MPF) after the first one, each with its own metadata; anything else
  // after the end, such as the video of a motion photo, is checked by its content.
  while (end < r.bytes.length) {
    if (r.bytes[end] === 0xff && r.bytes[end + 1] === 0xd8 && r.bytes[end + 2] === 0xff) {
      end = scanJpegImage(r, end, result);
    } else {
      checkTrailing(r, end, "JPEG", result);
      break;
    }
  }
  return result;
}

// Reads the segments of the JPEG image at start up to its EOI, skipping the entropy-coded data
// after each SOS (APPn segments may come after a scan in progressive files). Returns the offset
// just past the EOI.
function scanJpegImage(r: Reader, start: number, result: MetadataScan): number {
  let o = start + 2;
  while (true) {
    if (r.u8(o) !== 0xff) throw new UnreadableMetadataError("broken JPEG marker");
    const marker = r.u8(o + 1);
    if (marker === 0xff) {
      o += 1; // fill byte
      continue;
    }
    if (marker === 0xd9) return o + 2;
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      o += 2;
      continue;
    }
    const length = r.u16be(o + 2);
    if (length < 2) throw new UnreadableMetadataError("broken JPEG segment");
    const data = o + 4;
    const dataLength = length - 2;
    r.need(data, dataLength);
    if (marker === 0xe1) readApp1(r, data, dataLength, result);
    o = data + dataLength;
    if (marker === 0xda) o = skipEntropyCodedData(r, o);
  }
}

// In entropy-coded data, 0xFF is followed only by 0x00 (stuffing) or a restart marker, so the
// next other 0xFF xx is the next marker.
function skipEntropyCodedData(r: Reader, from: number): number {
  let o = from;
  while (true) {
    const ff = r.bytes.indexOf(0xff, o);
    if (ff < 0 || ff + 1 >= r.bytes.length) throw new UnreadableMetadataError("JPEG without an end");
    const next = r.bytes[ff + 1];
    if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
      o = ff + 2;
    } else {
      return ff;
    }
  }
}

function readApp1(r: Reader, data: number, dataLength: number, result: MetadataScan) {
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

// Data after the end of the image is not read as metadata. If it looks like it carries some (a
// video, Exif, XMP, location names), the file is refused rather than published with it.
function checkTrailing(r: Reader, from: number, label: string, result: MetadataScan) {
  const rest = new TextDecoder("latin1").decode(r.bytes.subarray(from)).replace(/\0/g, "");
  if (/ftyp|Exif|ns\.adobe\.com|gps|latitude|longitude|\u00a9xyz/i.test(rest)) {
    result.unreadable.push(`data after the end of the ${label} image`);
  }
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
      result.blocks.push({ kind: "exif", offset: data, length, pngChunk: o });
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
          result.blocks.push({ kind: "xmp", offset: t, length: data + length - t, pngChunk: o });
        }
      } else if (isMetadata) {
        // ImageMagick's "Raw profile type exif" and other encodings
        result.unreadable.push(`${keyword} in a PNG ${type} chunk`);
      }
    } else if (type === "IEND") {
      checkTrailing(r, data + length + 4, "PNG", result);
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
  checkTrailing(r, end, "WebP", result);
  return result;
}

// The first index at or after from where seq starts, or -1. It jumps between occurrences of the
// first byte with indexOf instead of comparing at every position, which matters for a GIF of
// several megabytes.
function find(bytes: Uint8Array, seq: Uint8Array, from: number): number {
  for (let o = bytes.indexOf(seq[0], from); o >= 0 && o + seq.length <= bytes.length; o = bytes.indexOf(seq[0], o + 1)) {
    let k = 1;
    while (k < seq.length && bytes[o + k] === seq[k]) k++;
    if (k === seq.length) return o;
  }
  return -1;
}

const gifXmpMarker = new Uint8Array([0x21, 0xff, 0x0b, ...new TextEncoder().encode("XMP DataXMP")]);
const gifXmpTrailer = new Uint8Array([0x01, 0xff, 0xfe, 0xfd, 0xfc]);

function scanGif(r: Reader): MetadataScan {
  const result: MetadataScan = { blocks: [], unreadable: [] };
  // XMP lives in an application extension. Its text is written as is, not in sub-blocks, and is
  // followed by a 258-byte "magic trailer" (0x01, 0xFF down to 0x00, then 0x00) that lets GIF
  // readers skip it. The text is everything up to the trailer.
  for (let o = find(r.bytes, gifXmpMarker, 0); o >= 0; o = find(r.bytes, gifXmpMarker, o)) {
    const start = o + gifXmpMarker.length;
    const end = find(r.bytes, gifXmpTrailer, start);
    if (end < 0) throw new UnreadableMetadataError("GIF XMP without its trailer");
    result.blocks.push({ kind: "xmp", offset: start, length: end - start });
    o = end;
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

// Names of XMP properties that may hold a location: GPSLatitude, DJI's GpsLatitude, or a plain
// Latitude in a vendor schema. Matching more than needed only removes more metadata.
export const locationName = /gps|latitude|longitude/i;

// Whether XMP text may name a location property. XML does not allow character references in
// names, so a name is always spelled out; NULs are dropped first so UTF-16 and UTF-32 match too.
export function xmpTextHasGps(bytes: Uint8Array): boolean {
  const text = new TextDecoder("latin1").decode(bytes).replace(/\0/g, "");
  return locationName.test(text);
}

// Joins the chunks of one extended XMP, refusing chunks that disagree on the full length, leave
// a gap or overlap.
export function joinExtendedXmp(bytes: Uint8Array, chunks: MetadataBlock[]): Uint8Array {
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
