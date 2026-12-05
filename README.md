# r2-image-hosting

Host images for READMEs, blog posts and technical articles on your own Cloudflare account.

Images are served straight from an R2 bucket on a custom domain, so serving them does not depend on the Worker, D1 or the admin UI. Uploading and managing them goes through a small admin UI and an HTTP API on another host, protected by Cloudflare Access.

## Development

```console
$ npm ci
$ npm run dev     # creates wrangler.jsonc from wrangler.example.jsonc on the first run
$ npm test
```

`wrangler.jsonc` holds the values of your deployment (bucket, database id, hosts) and is not committed. Edit it after the first run.

## Deploying

You need a Cloudflare account with two domains on it, or two hosts on one: a public domain the images are served from, and a host for the admin UI.

1. Create the R2 bucket and connect the public domain to it as a custom domain (R2 > the bucket > Settings > Custom Domains):

   ```console
   $ npx wrangler r2 bucket create my-images
   ```

2. Create the D1 database. The deploy applies its migrations.

   ```console
   $ npx wrangler d1 create my-images-db
   ```

3. In Cloudflare Zero Trust, add a self-hosted Access application for the admin host, with a policy that allows you, and note its AUD tag. To call the API with curl, also allow a service token in its policy.

4. Fork this repository (or use it as a template), create a `production` environment in it, and set the values below: the identifying ones as environment secrets, the rest as environment variables. Add `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` as secrets too. The token needs only these permissions, on your account:

   | Scope | Permission | Used for |
   |---|---|---|
   | Account | Workers Scripts: Edit | uploading the Worker with its bindings and attaching its custom domains (no zone permission is needed for that) |
   | Account | D1: Edit | applying the migrations |

   Creating the bucket, the database, the KV namespace and the Access applications is done once by you, not by CI, so the token needs no permission for R2, KV or Access.

5. Push to `main`. CI tests, renders the config, applies the migrations and deploys. The Worker takes the admin host as its custom domain.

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

Deleting an image purges it from Cloudflare's cache, which needs `PUBLIC_ZONE_ID` and a Worker secret `CACHE_PURGE_TOKEN` (an API token with the Zone permission Cache Purge: Purge on the public domain's zone only, set with `wrangler secret put`). Images are cached for a year, so without them a deleted image can still be served from the edge: deleting then removes the object but keeps the asset as `deleting` (listed with `GET /api/assets?status=deleting`) and answers 202, and deleting it again after the purge is set up finishes the job. Until it finishes, uploading the same image again is refused with 409.

The CI workflow deploys from `main` in the `production` environment. `ADMIN_HOST`, `D1_DATABASE_ID`, `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are secrets of it, so the logs mask them, together with `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`; the other values are variables.

To deploy from your own machine instead, export the same values and run `npm run config:render`, `npx wrangler d1 migrations apply <D1_DATABASE_NAME> --remote` and `npm run build && npx wrangler deploy`.

## Uploading from AI clients (MCP)

Optionally, the same Worker serves a remote MCP server on a host of its own, so that Claude Code, Codex, claude.ai and other MCP clients can upload images for you. You ask the AI to upload an image; it calls the `create_upload` tool, sends the file to the one-time URL the tool returns, and gets back the public URL and Markdown. The client signs you in with OAuth the first time, so no token is pasted anywhere. Tokens can only upload: deleting and renaming stay in the admin UI. The reasons behind this design are in [ADR-001](docs/adr/001-ai-clients-upload-through-a-remote-mcp-server.md).

### Setting it up

1. Create a KV namespace for the OAuth state:

   ```console
   $ npx wrangler kv namespace create my-images-oauth
   ```

2. In Cloudflare Zero Trust, add a self-hosted Access application whose destination is only the authorization endpoint of the MCP host, `<MCP_HOST>/authorize`, with a policy that allows the people who may connect. The rest of the MCP host must stay outside Access. Note its AUD tag.

3. Set these besides the variables above, then deploy:

   | Variable | Example |
   |---|---|
   | `MCP_HOST` | `mcp.example.com`, neither the admin host nor the public domain |
   | `OAUTH_KV_ID` | the id from step 1 (a secret in CI) |
   | `ACCESS_MCP_AUD` | the AUD tag from step 2 (a secret in CI) |
   | `MCP_REDIRECT_ALLOWLIST` | optional: more redirect URIs clients may use, comma separated |

   Without `MCP_HOST` nothing of this is deployed. Clients may be sent the authorization code only on loopback addresses and claude.ai's callback, unless you add others to `MCP_REDIRECT_ALLOWLIST`.

### Connecting a client

The server URL is `https://<MCP_HOST>/mcp`.

```console
$ claude mcp add --transport http -s user my-images https://mcp.example.com/mcp
$ codex mcp add my-images --url https://mcp.example.com/mcp && codex mcp login my-images
```

In claude.ai, add it as a custom connector. On the first connection the browser goes through Access, then a consent page that names the client and where access will be sent. Deny it if you did not just start connecting that client yourself.

Clients must support Client ID Metadata Documents; there is no dynamic client registration.

### Revoking access

Removing someone from the Access policy stops new sign-ins, but clients that already connected keep refreshing their tokens. To end those too, delete the person's grants and tokens from the OAuth KV namespace (the key layout is that of `@cloudflare/workers-oauth-provider`):

```console
$ { npx wrangler kv key list --namespace-id <OAUTH_KV_ID> --remote --prefix "grant:someone@example.com:"; \
    npx wrangler kv key list --namespace-id <OAUTH_KV_ID> --remote --prefix "token:someone@example.com:"; } \
  | jq -s 'add | map(.name)' > keys.json
$ npx wrangler kv bulk delete --namespace-id <OAUTH_KV_ID> --remote keys.json
```

## License

[MIT](LICENSE)
