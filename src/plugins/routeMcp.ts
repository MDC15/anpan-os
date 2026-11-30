import { Elysia } from "elysia";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { authGuard } from "./authGuard";
import { buildMcpServer, MAX_WAIT_SECONDS, type ApiCall } from "../lib/mcp-tools";

/**
 * POST /api/mcp — the Model Context Protocol endpoint, for AI agents (Claude Code, and MCP
 * clients generally) to manage stacks through anpan-os. See lib/mcp-tools for the tools.
 *
 * Streamable HTTP, stateless, answered as JSON: each request gets a fresh server holding
 * nothing between calls, so there are no sessions to keep or expire. GET (a server-to-client
 * event stream) and DELETE (ending a session) are therefore 405, as the protocol asks of a
 * server that offers neither.
 *
 * An API key is required (`Authorization: Bearer anpan_…`); a browser session is refused.
 * The tools call the API in-process with that same key, through `dispatch`, so each is held
 * to the key's scope, logged under the key, and bound by the same checks as the route.
 *
 * @param dispatch - Handles a request with the whole app, as if it had arrived over HTTP.
 */
export function mcpPlugin(jwtSecret: string, dispatch: (request: Request) => Promise<Response>) {
  const version = process.env.APP_VERSION ?? "dev";
  return new Elysia({ prefix: "/api/mcp" })
    .use(authGuard(jwtSecret))
    .post("/", async ({ request, apiKey, set, server }) => {
      if (!apiKey) {
        set.status = 401;
        set.headers["www-authenticate"] = 'Bearer realm="anpan-os"';
        return { error: "MCP needs an API key: Authorization: Bearer anpan_… (Account → API keys)" };
      }
      const authorization = request.headers.get("authorization")!;
      const call: ApiCall = async (method, path, body) => {
        const res = await dispatch(new Request(`http://localhost${path}`, {
          method,
          headers: {
            authorization,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }));
        const text = await res.text();
        let parsed: unknown = text;
        if ((res.headers.get("content-type") ?? "").includes("application/json")) {
          try { parsed = JSON.parse(text); } catch { /* keep the text */ }
        }
        return { status: res.status, body: parsed };
      };

      // The answer is sent only when the tool returns, and a job tool may wait for its job
      // first. Bun closes a connection idle for 30 s (Elysia's default), which would cut off
      // the longer waits: this request gets the longest wait plus room to answer.
      server?.timeout(request, MAX_WAIT_SECONDS + 30);

      const mcp = buildMcpServer(apiKey.scope, version, call);
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      try {
        await mcp.connect(transport);
        return await transport.handleRequest(request);
      } finally {
        await mcp.close();
      }
    }, {
      // The transport reads the body itself.
      parse: "none",
      detail: { summary: "Model Context Protocol endpoint for AI agents (Streamable HTTP, JSON responses)" },
    })
    .get("/", ({ set }) => {
      set.status = 405;
      set.headers.allow = "POST";
      return { error: "This MCP server answers POST only: it is stateless and offers no event stream" };
    })
    .delete("/", ({ set }) => {
      set.status = 405;
      set.headers.allow = "POST";
      return { error: "This MCP server keeps no sessions to end" };
    });
}
