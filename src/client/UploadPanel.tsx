import { useState } from "react";
import type { UploadResult } from "./api";
import { CopyButton } from "./CopyButton";
import { type CopyFormat, formatAsset, formatKind, formatSize } from "./format";

export type Upload = {
  key: string;
  name: string;
  size: number;
  preview: string;
  progress: number;
  state: "uploading" | "done" | "error";
  status?: number;
  result?: UploadResult;
  error?: string;
};

type Props = { uploads: Upload[]; format: CopyFormat; onClear: () => void };

export function UploadPanel({ uploads, format, onClear }: Props) {
  const [collapsed, setCollapsed] = useState(false);
  if (uploads.length === 0) return null;

  const done = uploads.filter((u) => u.state === "done");
  const busy = uploads.filter((u) => u.state === "uploading").length;
  const failed = uploads.filter((u) => u.state === "error").length;
  const title = busy
    ? `Uploading ${done.length}/${uploads.length}`
    : `${done.length} uploaded${failed ? ` · ${failed} failed` : ""}`;

  return (
    <section className="uploads" aria-label="Uploads">
      <div className="uploads-head">
        <span className="title" aria-live="polite">
          {title}
        </span>
        {done.length > 1 && (
          <CopyButton
            text={done.map((u) => (u.result ? formatAsset(u.result, format) : "")).join("\n")}
            label="Copy all"
          />
        )}
        <button type="button" className="btn icon" onClick={onClear} disabled={busy > 0 && busy === uploads.length}>
          Clear
        </button>
        <button
          type="button"
          className="btn icon"
          aria-label={collapsed ? "Expand" : "Collapse"}
          onClick={() => setCollapsed((c) => !c)}
        >
          {collapsed ? "▴" : "▾"}
        </button>
      </div>
      {!collapsed &&
        uploads.map((u) => (
          <div className="upload" key={u.key}>
            <img src={u.preview} alt="" className="checker" />
            <div>
              <div className="name">{u.name}</div>
              <div className="meta">
                <span>
                  {u.result ? `${formatKind(u.result.contentType)} · ${formatSize(u.result.sizeBytes)}` : formatSize(u.size)}
                </span>
              </div>
              {u.state === "uploading" && (
                <>
                  <div className="bar">
                    <i style={{ width: `${Math.round(u.progress * 100)}%` }} />
                  </div>
                  <div className="note">{u.progress < 1 ? `${Math.round(u.progress * 100)}%` : "Processing…"}</div>
                </>
              )}
              {u.state === "error" && (
                <div className="note err">
                  Failed{u.status ? ` (${u.status})` : ""}: {u.error}
                </div>
              )}
              {u.state === "done" && u.result && (
                <>
                  <pre>{formatAsset(u.result, format)}</pre>
                  {u.status === 200 ? (
                    <div className="note warn">The same image was already uploaded; this is its URL.</div>
                  ) : u.result.locationRemoved ? (
                    <div className="note ok">Location data removed.</div>
                  ) : null}
                </>
              )}
            </div>
            <div>
              {u.state === "done" && u.result && (
                // The text it copies is shown next to it, so the short label is enough in the narrow panel
                <CopyButton className="btn primary" text={formatAsset(u.result, format)} label="Copy" />
              )}
            </div>
          </div>
        ))}
    </section>
  );
}
