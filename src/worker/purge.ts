// Removes a public URL from Cloudflare's cache, so a deleted image stops being served from the
// edge. Browsers and other caches that already have it keep it until it expires.
export type PurgeCache = (env: Env, url: string) => Promise<"purged" | "not configured">;

// Purges the exact URL, and the host-and-path prefix so copies cached under the same URL with a
// query string go too. Both are sent until the prefix purge is confirmed to cover the file
// itself; each must succeed.
export const purgeWithApi: PurgeCache = async (env, url) => {
  const zone = env.PUBLIC_ZONE_ID;
  const token = env.CACHE_PURGE_TOKEN;
  if (!zone || !token) return "not configured";
  const prefix = url.replace(/^https?:\/\//, "");
  for (const body of [{ files: [url] }, { prefixes: [prefix] }]) {
    const res = await fetch(`https://api.cloudflare.com/client/v4/zones/${zone}/purge_cache`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    // The API can answer 200 with success: false in the body.
    const result = await res.json<{ success?: boolean }>().catch(() => ({ success: false }));
    if (!res.ok || result.success !== true) {
      throw new Error(`cache purge failed with ${res.status}`);
    }
  }
  return "purged";
};
