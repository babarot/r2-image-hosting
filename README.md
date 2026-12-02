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
