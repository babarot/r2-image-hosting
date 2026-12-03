# ADR-001: AI clients upload through a remote MCP server with one-time upload URLs

## Status

Accepted

## Context

People who deploy r2-image-hosting want to ask an AI client (Claude Code, Codex, claude.ai) to upload an image and put the returned URL in what they are writing, without leaving the conversation. The AI needs to know where the service is and how to upload, and it needs a credential.

The forces at the time:

- A credential pasted into a conversation is sent to the AI provider and kept in logs. The deployer should not have to handle a secret at all.
- The admin host is behind a Cloudflare Access self-hosted application. Clients that come from the provider's servers (claude.ai) or from a shell without a browser session cannot pass it.
- Arguments of an MCP tool call are written by the model. Sending a local image through them means having the model print it as base64, which is not practical for images of a few megabytes, and a remote MCP server cannot read the client's files.
- R2 presigned URLs can be used any number of times until they expire, cannot cap the size, and bypass the Worker, so the upload would skip location stripping and deduplication.
- The MCP authorization spec (revision 2026-07-28) has clients discover an OAuth authorization server from a 401 and sign the user in with the client holding and refreshing the token, as with connectors.
- A spike on a separate Worker confirmed that Claude Code, Codex and claude.ai all sign in this way through Access for SaaS, call a tool, and (in Claude Code) upload a local file with curl to a URL the tool returned. All three registered through Client ID Metadata Documents (CIMD). The MCP TypeScript SDK and `@cloudflare/workers-oauth-provider` were enough; no Durable Objects were needed.

## Decision

- AI clients reach the service through a remote MCP server served by the same Worker on a hostname of its own. That hostname is not behind the admin host's Access application, and it serves only the MCP endpoint, the OAuth endpoints and the upload endpoint. The admin UI and `/api` are never served on it, and the MCP, OAuth and upload endpoints are never served on the admin host.
- Every request reaches the Worker before static assets, and the Worker routes by hostname. Static assets are served only on the admin host.
- The Worker is the OAuth authorization server. Its authorization endpoint is behind a Cloudflare Access self-hosted application of its own, so who may connect is decided by an Access policy, the same way as for the admin UI, and the Worker verifies the Access token again. Only a person (an Access token with an email) can authorize a client; a service token cannot.
- No unauthenticated request writes to or deletes from the OAuth state store. Everything that stores state before the user is known (consent, a client registration, a cached copy of a client metadata document) either sits behind Access or is not done. The token endpoint cannot sit behind Access, so the Worker screens it before the OAuth library sees it: it answers only clients that a signed-in person has authorized, and it does not accept client assertions or client secrets. The store is on a free tier whose daily writes and deletes anyone could otherwise use up, which would stop token issuance and refresh for everyone.
- Clients register only through CIMD. Dynamic Client Registration is not offered.
- Authorization codes are sent only to redirect URIs on an allowlist: loopback addresses and the callback of claude.ai by default, and others the deployer adds in the settings. A CIMD document is published by whoever controls its domain, so it can name any redirect URI.
- Every authorization shows the Worker's own consent page after Access and before a code is issued. It names the client, its publisher's domain and where access will be sent, and it is bound to the browser and cannot be framed. Consent is never remembered or skipped: with CIMD every claude.ai user presents the same client, so a remembered consent would let anyone who adds this server to their own claude.ai account obtain a token by getting the owner to open an authorization link.
- Image bytes never travel through MCP. A tool issues an upload URL that works once and expires soon, and the client sends the file to it with an ordinary HTTP request. The Worker issues these URLs and receives the upload itself, and the upload goes through the same checks and processing as an upload from the admin UI (format checks, location stripping, deduplication). R2 presigned URLs are not used.
- A token issued to an MCP client can only upload. Deleting and renaming stay in the admin UI: a deletion cannot be undone and breaks the image in every page that uses its URL, which is too much to leave to a model's mistake.
- MCP is optional. A deployment without its settings serves only the admin UI, as before.

## Alternatives

- A Cloudflare Access service token in environment variables, with curl: works today, but every deployer has to create and store a secret by hand, and the token can also delete.
- Distributing a skill, or handing the AI a URL that documents the API, each time: tells the AI how to upload but does not solve the credential.
- Access Managed OAuth, where Access itself is the authorization server: least code, but it was in open beta, its tokens are opaque to the Worker, and the upload endpoint would need a separate bypass application. Not tried in the spike.
- Sending the image as a tool argument: rejected for size and because a remote server cannot read local files.
- R2 presigned upload URLs: rejected because they are reusable until expiry, cannot cap the size, and skip the Worker's processing.
- Dynamic Client Registration: rejected because its endpoint lets anyone write to the OAuth state store without authentication. Claude Code, Codex and claude.ai all registered through CIMD in the spike.
- Signing in through Access for SaaS (OIDC) as an upstream provider, with the authorization endpoint open: it worked in the spike, but the consent and the upstream sign-in have to be stored before the user is known, which is an unauthenticated write to the OAuth state store. Rate limiting the endpoint would not close it, since a limit per address does not hold against many addresses.

## Consequences

- An MCP-enabled deployment needs a second hostname, a KV namespace for the OAuth state and a second Access self-hosted application on the authorization endpoint of that hostname. The setup has to be documented for deployers.
- The user sees a consent page on every new connection.
- The consent page cannot tell a flow the owner started from one an attacker started through their own claude.ai account: both show the same client and redirect. The last defense is the owner declining a connection they did not start, so the page must say so, and it must not be made to remember consent.
- A client that cannot use CIMD cannot connect. A client whose metadata document's host is down cannot sign in or refresh until it is back, since no copy is kept.
- Removing someone from the Access policy stops new sign-ins but not tokens already issued; their refresh tokens keep working until they expire, so revoking access needs its own documented step.
- The upload endpoint has no authentication other than the upload URL itself. Issued URLs must stay single-use and short-lived, and the size must be checked before the body is read.
- A client uploads only from where it can run an HTTP request: Claude Code and Codex from the user's machine, claude.ai from its code execution environment, where attached files are available. A client that can call tools but cannot run commands cannot upload.

## Not decided here

- The MCP hostname of a given deployment.
- Tools other than issuing an upload URL, such as listing or searching images.
- Whether to add a tool that uploads from a public URL.
