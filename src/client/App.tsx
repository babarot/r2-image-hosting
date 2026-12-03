import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  type Asset,
  deleteAsset,
  getConfig,
  listAssets,
  renameAsset,
  SessionExpiredError,
  uploadAsset,
} from "./api";
import { AssetCard } from "./AssetCard";
import { DeleteDialog } from "./DeleteDialog";
import { type CopyFormat, copyFormats } from "./format";
import { type Upload, UploadPanel } from "./UploadPanel";

const pageSize = 48;
const accepted = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif"]);

type Toast = { id: number; text: string; kind: "ok" | "warn" | "error" };

function storedFormat(): CopyFormat {
  try {
    const value = localStorage.getItem("copyFormat");
    if (copyFormats.some((f) => f.id === value)) return value as CopyFormat;
  } catch {}
  return "markdown";
}

const UploadIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 16V4" />
    <path d="m6 10 6-6 6 6" />
    <path d="M4 20h16" />
  </svg>
);

export function App() {
  const [appName, setAppName] = useState("");
  const [format, setFormat] = useState<CopyFormat>(storedFormat);
  const [query, setQuery] = useState("");
  const [assets, setAssets] = useState<Asset[]>([]);
  // The cursor of the next page, with the search it belongs to, so it is never used for another search.
  const [pager, setPager] = useState<{ cursor: string | null; query: string }>({ cursor: null, query: "" });
  const [loadingMore, setLoadingMore] = useState(false);
  // Set when loading the next page fails; it is not retried on its own until the user asks.
  const [moreFailed, setMoreFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [stopped, setStopped] = useState<Asset[]>([]);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [deleting, setDeleting] = useState<{ asset: Asset; retry: boolean } | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [dragging, setDragging] = useState(false);
  const [sessionExpired, setSessionExpired] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const requestId = useRef(0);
  const sentinel = useRef<HTMLDivElement>(null);

  const toast = useCallback((text: string, kind: Toast["kind"] = "ok") => {
    const id = Date.now() + Math.random();
    setToasts((list) => [{ id, text, kind }, ...list]);
    setTimeout(() => setToasts((list) => list.filter((t) => t.id !== id)), kind === "ok" ? 2500 : 8000);
  }, []);

  const handleError = useCallback(
    (e: unknown) => {
      if (e instanceof SessionExpiredError) setSessionExpired(true);
      else toast(e instanceof Error ? e.message : String(e), "error");
    },
    [toast],
  );

  useEffect(() => {
    getConfig()
      .then((config) => {
        setAppName(config.appName);
        document.title = config.appName;
      })
      .catch(handleError);
  }, [handleError]);

  useEffect(() => {
    try {
      localStorage.setItem("copyFormat", format);
    } catch {}
  }, [format]);

  // Loads the first page for the current query; a later query wins over an earlier one.
  const reload = useCallback(async () => {
    const id = ++requestId.current;
    setLoading(true);
    setPager((p) => ({ ...p, cursor: null }));
    setMoreFailed(false);
    try {
      const [page, stoppedPage] = await Promise.all([
        listAssets({ q: query, limit: pageSize }),
        listAssets({ status: "deleting", limit: 100 }),
      ]);
      if (id !== requestId.current) return;
      setAssets(page.assets);
      setPager({ cursor: page.nextCursor, query });
      setStopped(stoppedPage.assets);
    } catch (e) {
      handleError(e);
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, [query, handleError]);

  useEffect(() => {
    const timer = setTimeout(reload, 250);
    return () => clearTimeout(timer);
  }, [reload]);

  const loadMore = useCallback(async () => {
    const { cursor, query: pageQuery } = pager;
    if (!cursor || loadingMore) return;
    const id = requestId.current;
    setLoadingMore(true);
    try {
      const page = await listAssets({ q: pageQuery, cursor, limit: pageSize });
      // A new search started meanwhile; its first page replaces the list.
      if (id !== requestId.current) return;
      setAssets((list) => [...list, ...page.assets]);
      setPager({ cursor: page.nextCursor, query: pageQuery });
    } catch (e) {
      if (id === requestId.current) setMoreFailed(true);
      handleError(e);
    } finally {
      setLoadingMore(false);
    }
  }, [pager, loadingMore, handleError]);

  // Loads the next page when the end of the list comes near the bottom of the screen. The observer
  // is set up again after each load, and reports at once if the end is still in view.
  useEffect(() => {
    const target = sentinel.current;
    if (!target || !pager.cursor || loadingMore || moreFailed) return;
    const observer = new IntersectionObserver((entries) => entries[0]?.isIntersecting && loadMore(), {
      rootMargin: "600px 0px",
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [pager.cursor, loadingMore, moreFailed, loadMore]);

  const upload = useCallback(
    (files: File[]) => {
      for (const file of files) {
        if (!accepted.has(file.type)) {
          toast(`${file.name || "The pasted file"} is not a JPEG, PNG, GIF, WebP or AVIF image.`, "error");
          continue;
        }
        const key = `${Date.now()}-${Math.random()}`;
        const entry: Upload = {
          key,
          name: file.name || "pasted image",
          size: file.size,
          preview: URL.createObjectURL(file),
          progress: 0,
          state: "uploading",
        };
        const update = (patch: Partial<Upload>) =>
          setUploads((list) => list.map((u) => (u.key === key ? { ...u, ...patch } : u)));
        setUploads((list) => [entry, ...list]);
        uploadAsset(file, (progress) => update({ progress }))
          .then(({ status, body }) => {
            update({ state: "done", status, result: body, progress: 1 });
            reload();
          })
          .catch((e) => {
            if (e instanceof SessionExpiredError) setSessionExpired(true);
            update({
              state: "error",
              status: e instanceof ApiError ? e.status : undefined,
              error: e instanceof Error ? e.message : String(e),
            });
          });
      }
    },
    [reload, toast],
  );

  // Drop anywhere on the page, or paste with ⌘V.
  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes("Files") ?? false;
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth++;
      setDragging(true);
    };
    const over = (e: DragEvent) => hasFiles(e) && e.preventDefault();
    const leave = () => {
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
      upload([...(e.dataTransfer?.files ?? [])]);
    };
    const paste = (e: ClipboardEvent) => {
      // Pasting into the search or rename field is typing, not an upload.
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, [contenteditable]")) return;
      const files = [...(e.clipboardData?.files ?? [])];
      if (files.length > 0) {
        e.preventDefault();
        upload(files);
      }
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    window.addEventListener("paste", paste);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
      window.removeEventListener("paste", paste);
    };
  }, [upload]);

  const rename = async (asset: Asset, filename: string) => {
    try {
      const updated = await renameAsset(asset.id, filename);
      setAssets((list) => list.map((a) => (a.id === updated.id ? updated : a)));
      toast("Renamed. The URL stays the same.");
    } catch (e) {
      handleError(e);
    }
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    const { asset } = deleting;
    setDeleting(null);
    try {
      const { status } = await deleteAsset(asset.id);
      if (status === 202) {
        toast(
          "Deleted from storage, but the cache purge is not set up, so the image may still be served from the edge. It is kept under “Deletion not finished”.",
          "warn",
        );
      } else {
        toast("Deleted, and purged from the cache.");
      }
    } catch (e) {
      if (e instanceof ApiError) toast(`Deletion stopped (${e.status}): ${e.message}. You can delete it again.`, "error");
      else handleError(e);
    }
    reload();
  };

  const clearUploads = () =>
    setUploads((list) => {
      for (const u of list) if (u.state !== "uploading") URL.revokeObjectURL(u.preview);
      return list.filter((u) => u.state === "uploading");
    });

  return (
    <>
      <div className="page">
        <header className="topbar">
          <div className="brand">{appName}</div>
          <div className="top-actions">
            <button type="button" className="btn primary" onClick={() => fileInput.current?.click()}>
              Upload
            </button>
          </div>
        </header>
        <input
          ref={fileInput}
          type="file"
          multiple
          accept="image/jpeg,image/png,image/gif,image/webp,image/avif"
          hidden
          onChange={(e) => {
            upload([...(e.currentTarget.files ?? [])]);
            e.currentTarget.value = "";
          }}
        />

        {sessionExpired && (
          <div className="session" role="alert">
            <span>Your session has expired.</span>
            <button type="button" className="btn primary" onClick={() => location.reload()}>
              Sign in again
            </button>
          </div>
        )}

        {stopped.length > 0 && (
          <section className="stopped">
            <h2>Deletion not finished ({stopped.length})</h2>
            <p>
              These are gone from storage but may still be served from Cloudflare's cache. Set up the cache purge, then
              delete them again.
            </p>
            {stopped.map((a) => (
              <div className="stopped-item" key={a.id}>
                <span>{a.filename}</span>
                <code>{a.url}</code>
                <button type="button" className="btn" onClick={() => setDeleting({ asset: a, retry: true })}>
                  Delete again
                </button>
              </div>
            ))}
          </section>
        )}

        <div className="section-head">
          <span className="eyebrow">Images</span>
        </div>
        <div className="toolbar">
          <input
            className="search"
            type="search"
            placeholder="Search by file name"
            aria-label="Search by file name"
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
          />
        </div>

        {loading && assets.length === 0 ? (
          <div className="grid" aria-busy="true">
            {Array.from({ length: 6 }, (_, i) => (
              <div className="skeleton" key={i} />
            ))}
          </div>
        ) : assets.length === 0 ? (
          query ? (
            <div className="empty">No images match “{query}”.</div>
          ) : (
            <div className="empty-drop">
              <span className="icon-box">
                <UploadIcon />
              </span>
              <div className="title">Upload your first image</div>
              <div>Drop it here or paste with ⌘V. JPEG, PNG, GIF, WebP or AVIF up to 10 MiB. Location data is removed.</div>
              <button type="button" className="btn primary" onClick={() => fileInput.current?.click()}>
                Choose files
              </button>
            </div>
          )
        ) : (
          <div className="grid">
            {assets.map((a) => (
              <AssetCard
                key={a.id}
                asset={a}
                format={format}
                onFormat={(f) => {
                  setFormat(f);
                  toast(`Copied as ${copyFormats.find((c) => c.id === f)?.label}. New copies use this format.`);
                }}
                onRename={rename}
                onDelete={(asset) => setDeleting({ asset, retry: false })}
              />
            ))}
          </div>
        )}
        {pager.cursor && assets.length > 0 && (
          <div className="more" ref={sentinel} aria-live="polite">
            {loadingMore ? (
              "Loading…"
            ) : moreFailed ? (
              <>
                Could not load more images.{" "}
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setMoreFailed(false);
                    loadMore();
                  }}
                >
                  Retry
                </button>
              </>
            ) : (
              ""
            )}
          </div>
        )}
      </div>

      <UploadPanel uploads={uploads} format={format} onClear={clearUploads} />

      {deleting && (
        <DeleteDialog
          asset={deleting.asset}
          retry={deleting.retry}
          onConfirm={confirmDelete}
          onCancel={() => setDeleting(null)}
        />
      )}

      {dragging && (
        <div className="droppage">
          <div>Drop to upload</div>
        </div>
      )}

      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind === "ok" ? "" : t.kind}`}>
            {t.text}
          </div>
        ))}
      </div>
    </>
  );
}
