import { useEffect, useRef } from "react";
import type { Asset } from "./api";

type Props = { asset: Asset; retry: boolean; onConfirm: () => void; onCancel: () => void };

export function DeleteDialog({ asset, retry, onConfirm, onCancel }: Props) {
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    cancelRef.current?.focus();
    const escape = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [onCancel]);

  return (
    <div className="overlay" onClick={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="delete-title">
        <h2 id="delete-title">{retry ? "Finish deleting" : "Delete image"}</h2>
        <div>
          <b>{asset.filename}</b>
        </div>
        <div className="warnbox">
          Every page that embeds this URL will show a broken image. This cannot be undone.
        </div>
        <code>{asset.url}</code>
        <div className="actions">
          <button type="button" className="btn" ref={cancelRef} onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="btn danger" onClick={onConfirm}>
            Delete
          </button>
        </div>
      </div>
    </div>
  );
}
