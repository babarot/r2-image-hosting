export type Asset = {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  createdAt: string;
  url: string;
  markdown: string;
};

export type UploadResult = Asset & { locationRemoved?: boolean };

export type Page = { assets: Asset[]; nextCursor: string | null };

export type DeleteResult = { finished: boolean; cache: "purged" | "not configured"; url: string };

// Thrown when Cloudflare Access sends the request to its sign-in page: the session has expired.
export class SessionExpiredError extends Error {
  constructor() {
    super("The session has expired. Reload the page to sign in again.");
  }
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  // Access answers an expired session with a redirect to its sign-in page on another origin;
  // following it would fail with a CORS error, so look at it instead.
  const res = await fetch(path, { ...init, redirect: "manual", credentials: "same-origin" });
  if (res.type === "opaqueredirect" || res.status === 401) throw new SessionExpiredError();
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new ApiError(res.status, body.error ?? `request failed with ${res.status}`);
  return { status: res.status, body };
}

export async function getConfig(): Promise<{ appName: string; publicBaseUrl: string }> {
  return (await call<{ appName: string; publicBaseUrl: string }>("/api/config")).body;
}

export async function listAssets(params: {
  q?: string;
  cursor?: string | null;
  status?: "ready" | "deleting";
  limit?: number;
}): Promise<Page> {
  const search = new URLSearchParams();
  if (params.q) search.set("q", params.q);
  if (params.cursor) search.set("cursor", params.cursor);
  if (params.status) search.set("status", params.status);
  if (params.limit) search.set("limit", String(params.limit));
  return (await call<Page>(`/api/assets?${search}`)).body;
}

export async function renameAsset(id: string, filename: string): Promise<Asset> {
  const res = await call<Asset>(`/api/assets/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filename }),
  });
  return res.body;
}

export async function deleteAsset(id: string): Promise<{ status: number; body: DeleteResult }> {
  return call<DeleteResult>(`/api/assets/${encodeURIComponent(id)}`, { method: "DELETE" });
}

// Uploads with XMLHttpRequest, since fetch cannot report upload progress.
export function uploadAsset(
  file: File,
  onProgress: (fraction: number) => void,
): Promise<{ status: number; body: UploadResult }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/assets");
    xhr.responseType = "json";
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      // An expired session ends at the Access sign-in page instead of the API.
      if (xhr.responseURL && new URL(xhr.responseURL).pathname !== "/api/assets") {
        reject(new SessionExpiredError());
        return;
      }
      const body = xhr.response ?? {};
      if (xhr.status === 401) reject(new SessionExpiredError());
      else if (xhr.status >= 400) reject(new ApiError(xhr.status, body.error ?? `upload failed with ${xhr.status}`));
      else resolve({ status: xhr.status, body });
    };
    // An expired session redirects the upload to the Access sign-in page on another origin, which
    // fails like a network error; ask the API whether the session is still there.
    xhr.onerror = () => {
      fetch("/api/health", { redirect: "manual", credentials: "same-origin" })
        .then((res) =>
          reject(
            res.type === "opaqueredirect" || res.status === 401
              ? new SessionExpiredError()
              : new ApiError(0, "the upload could not reach the server"),
          ),
        )
        .catch(() => reject(new ApiError(0, "the upload could not reach the server")));
    };
    const form = new FormData();
    form.append("file", file);
    xhr.send(form);
  });
}
