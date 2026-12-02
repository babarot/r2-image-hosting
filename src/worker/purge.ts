// Removes a public URL from Cloudflare's cache, so a deleted image stops being served from the
// edge. It purges by prefix, not by the exact URL, so copies cached under the same URL with a
// query string go too. Browsers and other caches that already have it keep it until it expires.
export type PurgeCache = (env: Env, url: string) => Promise<"purged" | "not configured">;

export const purgeWithApi: PurgeCache = async (env, url) => {
  const zone = env.PUBLIC_ZONE_ID;
  const token = env.CACHE_PURGE_TOKEN;
  if (!zone || !token) return "not configured";
  const res = await fetch(`https://api.cloudflare.com/client/v4/zones/${zone}/purge_cache`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    // A prefix is the host and path without the scheme
    body: JSON.stringify({ prefixes: [url.replace(/^https?:\/\//, "")] }),
  });
  if (!res.ok) throw new Error(`cache purge failed with ${res.status}`);
  return "purged";
};
