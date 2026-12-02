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

`wrangler.jsonc` is made from `wrangler.example.jsonc` by `npm run config:render`, which reads these environment variables and refuses to write the config while `PUBLIC_BASE_URL` is a placeholder or Access is unset:

| Variable | Example |
|---|---|
| `WORKER_NAME` | `my-images` |
| `ADMIN_HOST` | `images-admin.example.com` (protected by Cloudflare Access) |
| `D1_DATABASE_NAME` / `D1_DATABASE_ID` | from `wrangler d1 create` |
| `R2_BUCKET_NAME` | from `wrangler r2 bucket create` |
| `APP_NAME` | shown in the admin UI |
| `PUBLIC_BASE_URL` | `https://img.example.com`, the bucket's custom domain |
| `ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` | your team domain and the Access application's AUD tag |

The CI workflow deploys from `main` with these as variables of the `production` environment, and `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` as its secrets.
