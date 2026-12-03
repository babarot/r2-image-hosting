import { useEffect, useRef, useState } from "react";
import type { Asset } from "./api";
import {
  type CopyFormat,
  copyFormats,
  formatAgo,
  formatAsset,
  formatDate,
  formatKind,
  formatLabel,
  formatSize,
} from "./format";
import { CopyButton } from "./CopyButton";

type Props = {
  asset: Asset;
  format: CopyFormat;
  // Copying from the menu also makes that format the default of every copy button.
  onFormat: (format: CopyFormat) => void;
  onRename: (asset: Asset, filename: string) => Promise<void>;
  onDelete: (asset: Asset) => void;
};

export function AssetCard({ asset, format, onFormat, onRename, onDelete }: Props) {
  const [renaming, setRenaming] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLSpanElement>(null);
  // Set when Escape cancels a rename, so the blur that follows does not save the draft.
  const cancelled = useRef(false);

  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const escape = (e: KeyboardEvent) => e.key === "Escape" && setMenuOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", escape);
    };
  }, [menuOpen]);

  const finishRename = async (value: string | null) => {
    if (cancelled.current) {
      cancelled.current = false;
      setRenaming(false);
      return;
    }
    setRenaming(false);
    const name = value?.trim();
    if (name && name !== asset.filename) await onRename(asset, name);
  };

  return (
    <div className="card">
      <img className="thumb checker" src={asset.url} alt={asset.filename} loading="lazy" />
      <div className="card-body">
        {renaming ? (
          <input
            className="rename"
            defaultValue={asset.filename}
            aria-label="New name"
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            onBlur={(e) => finishRename(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
              if (e.key === "Escape") {
                cancelled.current = true;
                setRenaming(false);
              }
            }}
          />
        ) : (
          <button type="button" className="fname" title="Click to rename" onClick={() => setRenaming(true)}>
            {asset.filename}
          </button>
        )}
        <div className="meta">
          <span>
            {formatKind(asset.contentType)} · {formatSize(asset.sizeBytes)}
          </span>
          <span title={formatDate(asset.createdAt)}>{formatAgo(asset.createdAt)}</span>
        </div>
        <div className="card-actions">
          <CopyButton
            className="btn primary copy"
            text={formatAsset(asset, format)}
            label={`Copy ${formatLabel(format)}`}
          />
          <span className="menu-wrap" ref={menuRef}>
            <button
              type="button"
              className="btn icon"
              aria-label="More actions"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((open) => !open)}
            >
              ⋯
            </button>
            {menuOpen && (
              <div className="menu" role="menu">
                <div className="label">Copy as</div>
                {copyFormats.map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={f.id === format}
                    onClick={() => {
                      navigator.clipboard.writeText(formatAsset(asset, f.id)).then(() => onFormat(f.id));
                      setMenuOpen(false);
                    }}
                  >
                    <span className="check">{f.id === format ? "✓" : ""}</span>
                    {f.label}
                  </button>
                ))}
                <hr />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setRenaming(true);
                    setMenuOpen(false);
                  }}
                >
                  Rename
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    window.open(asset.url, "_blank", "noopener");
                    setMenuOpen(false);
                  }}
                >
                  Open in new tab
                </button>
                <hr />
                <button
                  type="button"
                  role="menuitem"
                  className="danger"
                  onClick={() => {
                    setMenuOpen(false);
                    onDelete(asset);
                  }}
                >
                  Delete…
                </button>
              </div>
            )}
          </span>
        </div>
      </div>
    </div>
  );
}
