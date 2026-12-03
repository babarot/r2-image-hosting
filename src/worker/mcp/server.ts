// The MCP endpoint (docs/adr/001). Stateless: a server is built per request, and the only tool
// issues a one-time upload URL, since image bytes never travel through MCP.
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { McpProps } from "./authorize";
import { issueTicket, ticketLifetimeMs } from "./tickets";

export type McpAuth = { token: string; clientId?: string; scope: string[] };

export async function handleMcp(req: Request, env: Env, props: McpProps, auth: McpAuth): Promise<Response> {
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: env.APP_NAME, version: "1.0.0" });
      server.registerTool(
        "create_upload",
        {
          description:
            `Upload an image to ${env.APP_NAME}. Returns a URL that accepts one upload within ` +
            `${ticketLifetimeMs / 60000} minutes, and the curl command to send a local file to it. ` +
            "The response of that request has the public URL and Markdown of the image.",
          inputSchema: z.object({}),
        },
        async () => {
          const token = await issueTicket(env.DB, props.email);
          const url = `https://${env.MCP_HOST}/upload/${token}`;
          return {
            content: [
              {
                type: "text",
                text: [
                  `Upload URL (one use, expires in ${ticketLifetimeMs / 60000} minutes): ${url}`,
                  "Send the image as multipart/form-data in the field 'file':",
                  `curl -fsS -F 'file=@<path-to-image>' '${url}'`,
                  "The JSON response has `url` (the public URL) and `markdown`; use them where the image goes.",
                  "If it fails, call create_upload again for a new URL.",
                ].join("\n"),
              },
            ],
          };
        },
      );
      return server;
    },
    { legacy: "stateless" },
  );
  return handler.fetch(req, { authInfo: { token: auth.token, clientId: auth.clientId ?? "", scopes: auth.scope } });
}
