import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { Config } from "./config.js";
import { TechnitiumClient } from "./client.js";
import { getAllTools } from "./tools/index.js";
import { audit } from "./audit.js";
import { RateLimiter } from "./rate-limit.js";
import { sanitizeError, sanitizeResponse } from "./sanitize.js";

export const VERSION = "1.2.4";

export type TechnitiumMcpRuntime = {
  server: Server;
  client: TechnitiumClient;
  close: () => Promise<void>;
};

export function createTechnitiumMcpRuntime(config: Config): TechnitiumMcpRuntime {
  const client = new TechnitiumClient(config);
  const allTools = getAllTools(client);

  const tools = config.readonly
    ? allTools.filter((t) => t.readonly)
    : allTools;

  if (config.readonly) {
    audit.logSecurity(
      "readonly_mode",
      `Exposing ${tools.length} of ${allTools.length} tools (write tools hidden)`
    );
  }

  const toolMap = new Map(tools.map((t) => [t.definition.name, t]));
  const rateLimiter = new RateLimiter();

  const server = new Server(
    { name: "technitium-mcp", version: VERSION },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => t.definition),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const tool = toolMap.get(name);

    if (!tool) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ error: `Unknown tool: ${name}` }),
          },
        ],
        isError: true,
      };
    }

    const rateCheck = rateLimiter.check(name);
    if (!rateCheck.allowed) {
      audit.logSecurity("rate_limited", `Tool ${name} rate limited`);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              error: "Rate limited",
              retryAfterMs: rateCheck.retryAfterMs,
            }),
          },
        ],
        isError: true,
      };
    }

    const startTime = Date.now();

    try {
      const rawResult = await tool.handler((args || {}) as Record<string, unknown>);

      let sanitized: string;
      try {
        const parsed = JSON.parse(rawResult);
        sanitized = JSON.stringify(sanitizeResponse(parsed), null, 2);
      } catch {
        sanitized = rawResult;
      }

      audit.logToolCall(
        name,
        (args || {}) as Record<string, unknown>,
        "success",
        Date.now() - startTime
      );

      return {
        content: [{ type: "text" as const, text: sanitized }],
      };
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      const message = sanitizeError(rawMessage);

      audit.logToolCall(
        name,
        (args || {}) as Record<string, unknown>,
        "error",
        Date.now() - startTime,
        message
      );

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ error: message }),
          },
        ],
        isError: true,
      };
    }
  });

  return {
    server,
    client,
    close: async () => {
      client.clearToken();
      await server.close();
    },
  };
}