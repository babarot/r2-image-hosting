// Removes one public URL from Cloudflare's cache, so a deleted image stops being served from the
// edge. Browsers and other caches that already have it keep it until it expires.
export type PurgeCache = (env: Env, url: string) => Promise<"purged" | "not configured">;

export const purgeWithApi: PurgeCache = async (env, url) => {
  const zone = env.PUBLIC_ZONE_ID;
  const token = env.CACHE_PURGE_TOKEN;
  if (!zone || !token) return "not configured";
  const res = await fetch(`https://api.cloudflare.com/client/v4/zones/${zone}/purge_cache`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ files: [url] }),
  });
  if (!res.ok) throw new Error(`cache purge failed with ${res.status}`);
  return "purged";
};
