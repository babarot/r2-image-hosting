# r2-image-hosting

Host images for READMEs, blog posts and technical articles on your own Cloudflare account.

Images are served straight from an R2 bucket on a custom domain, so serving them does not depend on the Worker, D1 or the admin UI. Uploading and managing them goes through a small admin UI and an HTTP API on another host, protected by Cloudflare Access.

This is in early development.

## Development

```console
$ npm ci
$ npm run dev     # creates wrangler.jsonc from wrangler.example.jsonc on the first run
$ npm test
```

`wrangler.jsonc` holds the values of your deployment (bucket, database id, hosts) and is not committed. Edit it after the first run.

## Deploying

`wrangler.jsonc` is made from `wrangler.example.jsonc` by `npm run config:render`, which reads these environment variables. It refuses to write the config while a value is missing, `PUBLIC_BASE_URL` is a placeholder, or `ADMIN_HOST` is the public domain or inside it:

| Variable | Example |
|---|---|
| `WORKER_NAME` | `my-images` |
| `ADMIN_HOST` | `images-admin.example.com` (protected by Cloudflare Access) |
| `D1_DATABASE_NAME` / `D1_DATABASE_ID` | from `wrangler d1 create` |
| `R2_BUCKET_NAME` | from `wrangler r2 bucket create` |
| `APP_NAME` | shown in the admin UI |
| `PUBLIC_BASE_URL` | `https://img.example.com`, the bucket's custom domain |
| `ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` | your team domain and the Access application's AUD tag |
| `PUBLIC_ZONE_ID` | optional: the zone id of the public domain |

Deleting an image purges it from Cloudflare's cache, which needs `PUBLIC_ZONE_ID` and a Worker secret `CACHE_PURGE_TOKEN` (an API token allowed to purge that zone's cache, set with `wrangler secret put`). Images are cached for a year, so without them a deleted image can still be served from the edge: deleting then removes the object but keeps the asset as `deleting` (listed with `GET /api/assets?status=deleting`) and answers 202, and deleting it again after the purge is set up finishes the job. Until it finishes, uploading the same image again is refused with 409.

The CI workflow deploys from `main` in the `production` environment. `ADMIN_HOST`, `D1_DATABASE_ID`, `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are secrets of it, so the logs mask them, together with `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`; the other values are variables.
