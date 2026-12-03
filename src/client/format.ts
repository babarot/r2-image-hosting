import type { Asset } from "./api";

export type CopyFormat = "markdown" | "plain" | "img" | "picture";

export const copyFormats: { id: CopyFormat; label: string }[] = [
  { id: "markdown", label: "Markdown" },
  { id: "plain", label: "URL" },
  { id: "img", label: "<img>" },
  { id: "picture", label: "<picture>" },
];

export function formatLabel(format: CopyFormat): string {
  return copyFormats.find((f) => f.id === format)?.label ?? format;
}

// Alt text from the file name without its extension, with the characters Markdown or HTML
// would read as syntax escaped.
function altText(filename: string): string {
  return filename.replace(/\.[^.]+$/, "");
}

function escapeMarkdown(text: string): string {
  return text.replace(/[[\]\\]/g, "\\$&");
}

function escapeAttribute(text: string): string {
  return text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);
}

export function formatAsset(asset: Pick<Asset, "filename" | "url">, format: CopyFormat): string {
  const alt = altText(asset.filename);
  switch (format) {
    case "plain":
      return asset.url;
    case "img":
      return `<img alt="${escapeAttribute(alt)}" src="${asset.url}" width="600">`;
    case "picture":
      return `<picture>\n  <source media="(prefers-color-scheme: dark)" srcset="${asset.url}">\n  <img alt="${escapeAttribute(alt)}" src="${asset.url}" width="600">\n</picture>`;
    default:
      return `![${escapeMarkdown(alt)}](${asset.url})`;
  }
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function formatKind(contentType: string): string {
  return (contentType.split("/")[1] ?? contentType).toUpperCase().replace("JPEG", "JPG");
}

export function formatDate(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function formatAgo(iso: string, now = Date.now()): string {
  const seconds = (now - new Date(iso).getTime()) / 1000;
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  const days = Math.floor(seconds / 86400);
  return days < 30 ? `${days}d ago` : formatDate(iso).slice(0, 10);
}
