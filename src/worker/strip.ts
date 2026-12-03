import { crc32 } from "./crc32";
import type { ImageFormat } from "./formats";
import {
  joinExtendedXmp,
  locationName,
  type MetadataBlock,
  scanMetadata,
  UnreadableMetadataError,
  xmpTextHasGps,
} from "./metadata";

// Removes location data from an image without changing its length, so no offset in the file
// moves. Returns a copy; the input is left as it was. Throws UnreadableMetadataError when the
// location data cannot be removed with certainty, and the image must not be published then.
export function removeLocation(
  input: Uint8Array,
  format: ImageFormat,
): { bytes: Uint8Array; removed: boolean } {
  const bytes = new Uint8Array(input);
  const scan = scanMetadata(bytes, format);
  if (scan.unreadable.length > 0) {
    throw new UnreadableMetadataError(scan.unreadable[0]);
  }

  const edited = new Set<number>();
  let removed = false;
  for (const block of scan.blocks) {
    if (block.kind === "exif") assertGpsOnlyInIfd0(bytes, block);
  }
  for (const block of scan.blocks) {
    if (block.kind === "exif" && removeExifGps(bytes, block)) {
      removed = true;
      if (block.pngChunk !== undefined) edited.add(block.pngChunk);
    }
  }

  const xmpBlocks = scan.blocks.filter((b) => b.kind === "xmp");
  for (const block of xmpBlocks.filter((b) => !b.extended)) {
    const text = bytes.subarray(block.offset, block.offset + block.length);
    const ranges = xmlGpsRanges(text);
    for (const [from, to] of ranges) text.fill(0x20, from, to);
    if (ranges.length > 0) removed = true;
    if (ranges.length > 0 && block.pngChunk !== undefined) edited.add(block.pngChunk);
  }
  for (const chunks of groupExtended(xmpBlocks)) {
    if (removeExtendedXmpGps(bytes, chunks)) removed = true;
  }

  for (const chunk of edited) updatePngCrc(bytes, chunk);

  // Check the result the way the upload check does, so a case the removal missed is refused.
  assertNoLocation(bytes, format);
  return { bytes, removed };
}

function assertNoLocation(bytes: Uint8Array, format: ImageFormat) {
  const scan = scanMetadata(bytes, format);
  const xmpBlocks = scan.blocks.filter((b) => b.kind === "xmp");
  const left =
    scan.blocks.some((b) => b.kind === "exif" && gpsEntry(bytes, b) !== undefined) ||
    xmpBlocks.some(
      (b) => !b.extended && xmlGpsRanges(bytes.subarray(b.offset, b.offset + b.length)).length > 0,
    ) ||
    groupExtended(xmpBlocks).some((chunks) => xmlGpsRanges(joinExtendedXmp(bytes, chunks)).length > 0);
  if (left) throw new UnreadableMetadataError("location data is left after removing it");
}

function groupExtended(blocks: MetadataBlock[]): MetadataBlock[][] {
  const byGuid = new Map<string, MetadataBlock[]>();
  for (const b of blocks) {
    if (b.extended) byGuid.set(b.extended.guid, [...(byGuid.get(b.extended.guid) ?? []), b]);
  }
  return [...byGuid.values()];
}

// Finds the GPS ranges on the joined extended XMP and blanks them in the chunks they fall in.
function removeExtendedXmpGps(bytes: Uint8Array, chunks: MetadataBlock[]): boolean {
  const joined = joinExtendedXmp(bytes, chunks);
  const ranges = xmlGpsRanges(joined);
  for (const [from, to] of ranges) {
    for (const c of chunks) {
      const start = c.extended?.offset ?? 0;
      const lo = Math.max(from, start);
      const hi = Math.min(to, start + c.length);
      if (lo < hi) bytes.fill(0x20, c.offset + (lo - start), c.offset + (hi - start));
    }
  }
  return ranges.length > 0;
}

function updatePngCrc(bytes: Uint8Array, chunk: number) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const length = view.getUint32(chunk);
  const crc = crc32(bytes.subarray(chunk + 4, chunk + 8 + length));
  view.setUint32(chunk + 8 + length, crc);
}

// --- Exif -------------------------------------------------------------------------------

const gpsInfoTag = 0x8825;
const typeSizes: Record<number, number> = {
  1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4,
};

type Tiff = {
  view: DataView;
  le: boolean;
  length: number;
  u16: (o: number) => number;
  u32: (o: number) => number;
  need: (o: number, n: number) => void;
};

function openTiff(bytes: Uint8Array, block: MetadataBlock): Tiff {
  if (block.length < 8) throw new UnreadableMetadataError("Exif data too short for TIFF");
  const view = new DataView(bytes.buffer, bytes.byteOffset + block.offset, block.length);
  const need = (o: number, n: number) => {
    if (o < 0 || n < 0 || o + n > block.length) {
      throw new UnreadableMetadataError("Exif data runs past its block");
    }
  };
  const order = String.fromCharCode(view.getUint8(0), view.getUint8(1));
  if (order !== "II" && order !== "MM") throw new UnreadableMetadataError("unknown TIFF byte order");
  const le = order === "II";
  const u16 = (o: number) => (need(o, 2), view.getUint16(o, le));
  const u32 = (o: number) => (need(o, 4), view.getUint32(o, le));
  if (u16(2) !== 42) throw new UnreadableMetadataError("not TIFF data");
  return { view, le, length: block.length, u16, u32, need };
}

// The index of the GPSInfo entry in IFD0, if there is one.
function gpsEntry(bytes: Uint8Array, block: MetadataBlock): number | undefined {
  const t = openTiff(bytes, block);
  const ifd0 = t.u32(4);
  const count = t.u16(ifd0);
  for (let i = 0; i < count; i++) {
    if (t.u16(ifd0 + 2 + i * 12) === gpsInfoTag) return i;
  }
  return undefined;
}

const exifIfdTag = 0x8769;
const interopIfdTag = 0xa005;
const xmpInTiffTag = 0x02bc;

// The standard puts the GPSInfo entry in IFD0 only, which is where it is removed. Readers such as
// exiftool also follow one found in IFD1 or in the Exif and interoperability IFDs, and read XMP
// stored inside Exif; such files are refused instead of handled.
function assertGpsOnlyInIfd0(bytes: Uint8Array, block: MetadataBlock) {
  const t = openTiff(bytes, block);
  const seen = new Set<number>();
  const visit = (ifd: number, isIfd0: boolean) => {
    if (ifd === 0) return;
    if (seen.has(ifd) || seen.size > 16) throw new UnreadableMetadataError("looping Exif IFDs");
    seen.add(ifd);
    const count = t.u16(ifd);
    t.need(ifd + 2, count * 12 + 4);
    for (let i = 0; i < count; i++) {
      const entry = ifd + 2 + i * 12;
      const tag = t.u16(entry);
      if (tag === xmpInTiffTag) throw new UnreadableMetadataError("XMP inside Exif");
      if (tag === gpsInfoTag && !isIfd0) throw new UnreadableMetadataError("GPSInfo outside IFD0");
      if (tag === exifIfdTag || tag === interopIfdTag) visit(t.u32(entry + 8), false);
    }
  };
  // IFD0 and the IFDs chained after it (IFD1 holds the thumbnail)
  let ifd = t.u32(4);
  let first = true;
  while (ifd !== 0) {
    visit(ifd, first);
    first = false;
    ifd = t.u32(ifd + 2 + t.u16(ifd) * 12);
  }
}

// Zero-fills the GPS IFD and every value it points to, then takes the GPSInfo entry out of IFD0
// by moving the later entries and the next-IFD offset up. The freed 12 bytes become zeros,
// which TIFF allows as unused space. All ranges are worked out before anything is written, and a
// value that overlaps the TIFF header, IFD0 or the GPS IFD is refused: zeroing it first could
// hide the entries that point to the coordinates.
function removeExifGps(bytes: Uint8Array, block: MetadataBlock): boolean {
  const index = gpsEntry(bytes, block);
  if (index === undefined) return false;
  const t = openTiff(bytes, block);

  const ifd0 = t.u32(4);
  const count = t.u16(ifd0);
  const ifd0Range: [number, number] = [ifd0, ifd0 + 2 + count * 12 + 4];
  const gpsIfd = t.u32(ifd0 + 2 + index * 12 + 8);
  const gpsCount = t.u16(gpsIfd);
  const gpsRange: [number, number] = [gpsIfd, gpsIfd + 2 + gpsCount * 12 + 4];
  t.need(gpsRange[0], gpsRange[1] - gpsRange[0]);
  t.need(ifd0Range[0], ifd0Range[1] - ifd0Range[0]);
  const structure: [number, number][] = [[0, 8], ifd0Range, gpsRange];
  const overlaps = (a: [number, number], b: [number, number]) => a[0] < b[1] && b[0] < a[1];
  if (overlaps(ifd0Range, gpsRange)) throw new UnreadableMetadataError("GPS IFD overlaps IFD0");

  const values: [number, number][] = [];
  for (let i = 0; i < gpsCount; i++) {
    const entry = gpsIfd + 2 + i * 12;
    const typeSize = typeSizes[t.u16(entry + 2)];
    if (typeSize === undefined) throw new UnreadableMetadataError("unknown Exif value type");
    const size = typeSize * t.u32(entry + 4);
    if (size <= 4) continue;
    const range: [number, number] = [t.u32(entry + 8), t.u32(entry + 8) + size];
    t.need(range[0], size);
    if (structure.some((s) => overlaps(range, s))) {
      throw new UnreadableMetadataError("a GPS value overlaps the Exif structure");
    }
    values.push(range);
  }

  for (const [from, to] of [...values, gpsRange]) {
    bytes.fill(0, block.offset + from, block.offset + to);
  }

  // Move the entries after GPSInfo and the next-IFD offset up by one entry.
  const at = block.offset + ifd0 + 2 + index * 12;
  const tail = block.offset + ifd0Range[1];
  bytes.copyWithin(at, at + 12, tail);
  bytes.fill(0, tail - 12, tail);
  t.view.setUint16(ifd0, count - 1, t.le);
  return true;
}

// --- XMP --------------------------------------------------------------------------------

const localName = (qname: string) => qname.slice(qname.indexOf(":") + 1);

// Finds the location properties in XMP text as XML: elements and attributes whose local name
// contains gps, latitude or longitude. Only markup is read, never text content, so data such as an embedded base64
// thumbnail is not touched. Returns ranges to blank with spaces, which keeps the XML well-formed:
// a whole element, or a whole name="value" inside a start tag.
export function xmlGpsRanges(text: Uint8Array): [number, number][] {
  if (text.includes(0)) {
    // UTF-16 or UTF-32 text cannot be blanked byte by byte; refuse it only if it names GPS.
    if (xmpTextHasGps(text)) throw new UnreadableMetadataError("XMP in UTF-16 or UTF-32");
    return [];
  }
  const s = new TextDecoder("latin1").decode(text);
  const ranges: [number, number][] = [];
  const stack: { name: string; gpsStart?: number }[] = [];
  let i = 0;
  while (true) {
    const lt = s.indexOf("<", i);
    if (lt < 0) break;
    if (s.startsWith("<!--", lt)) {
      i = endOf(s, "-->", lt);
      continue;
    }
    if (s.startsWith("<![CDATA[", lt)) {
      i = endOf(s, "]]>", lt);
      continue;
    }
    if (s.startsWith("<?", lt)) {
      i = endOf(s, "?>", lt);
      continue;
    }
    if (s.startsWith("<!", lt)) {
      i = endOf(s, ">", lt);
      continue;
    }
    const gt = tagEnd(s, lt);
    if (s[lt + 1] === "/") {
      const name = s.slice(lt + 2, gt - 1).trim();
      const open = stack.pop();
      if (!open || open.name !== name) throw new UnreadableMetadataError("XMP is not well-formed");
      if (open.gpsStart !== undefined) ranges.push([open.gpsStart, gt]);
      i = gt;
      continue;
    }
    const selfClosing = s[gt - 2] === "/";
    const body = s.slice(lt + 1, selfClosing ? gt - 2 : gt - 1);
    const name = body.match(/^[^\s/>]+/)?.[0] ?? "";
    if (!name) throw new UnreadableMetadataError("XMP is not well-formed");
    const insideGps = stack.some((e) => e.gpsStart !== undefined);
    const isGps = locationName.test(localName(name));
    if (!insideGps) {
      if (isGps) {
        if (selfClosing) ranges.push([lt, gt]);
      } else {
        for (const [from, to] of gpsAttributes(body, lt + 1 + name.length, name.length)) {
          ranges.push([from, to]);
        }
      }
    }
    if (!selfClosing) stack.push({ name, gpsStart: isGps && !insideGps ? lt : undefined });
    i = gt;
  }
  if (stack.length > 0) throw new UnreadableMetadataError("XMP is not well-formed");
  return ranges;
}

function endOf(s: string, marker: string, from: number): number {
  const at = s.indexOf(marker, from);
  if (at < 0) throw new UnreadableMetadataError("XMP is not well-formed");
  return at + marker.length;
}

// The index just past the ">" that ends the tag at lt, skipping ">" inside quoted values.
function tagEnd(s: string, lt: number): number {
  let quote = "";
  for (let i = lt + 1; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === "<") {
      break;
    } else if (c === ">") {
      return i + 1;
    }
  }
  throw new UnreadableMetadataError("XMP is not well-formed");
}

// The ranges of name="value" attributes with a GPS local name in a start tag's body, given
// where the attributes begin in the whole text.
function gpsAttributes(body: string, base: number, skip: number): [number, number][] {
  const ranges: [number, number][] = [];
  const attr = /\s*([^\s=]+)\s*=\s*("[^"]*"|'[^']*')/y;
  let i = skip;
  while (i < body.length) {
    if (/\s/.test(body[i]) && body.slice(i).trim() === "") break;
    attr.lastIndex = i;
    const m = attr.exec(body);
    if (!m) throw new UnreadableMetadataError("XMP is not well-formed");
    // Namespace declarations are kept even when their prefix reads like a location name.
    const isNamespace = m[1] === "xmlns" || m[1].startsWith("xmlns:");
    if (!isNamespace && locationName.test(localName(m[1]))) {
      const start = i + (m[0].length - m[0].trimStart().length);
      ranges.push([base - skip + start, base - skip + i + m[0].length]);
    }
    i += m[0].length;
  }
  return ranges;
}
