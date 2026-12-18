#!/usr/bin/env node

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Request, Response } from "express";
import { loadConfig } from "./config.js";
import { audit } from "./audit.js";
import { sanitizeError, maskUrl } from "./sanitize.js";
import {
  VERSION,
  createTechnitiumMcpRuntime,
} from "./create-server.js";

function mcpMethodNotAllowed(_req: Request, res: Response): void {
  res.writeHead(405).end(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed." },
      id: null,
    })
  );
}

async function runStdio(): Promise<void> {
  const config = loadConfig();
  const runtime = createTechnitiumMcpRuntime(config);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    audit.logShutdown(signal);
    await runtime.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  const transport = new StdioServerTransport();
  audit.logStartup(VERSION, maskUrl(config.url));
  await runtime.server.connect(transport);
}

async function runHttp(): Promise<void> {
  const config = loadConfig();
  const host = process.env.MCP_HTTP_HOST ?? "0.0.0.0";
  const port = Number(process.env.MCP_HTTP_PORT ?? "3000");
  const mcpPath = process.env.MCP_HTTP_PATH ?? "/mcp";
  const allowedHosts = process.env.MCP_ALLOWED_HOSTS
    ?.split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  const app = createMcpExpressApp({ host, allowedHosts });

  app.get("/health", (_req, res) => {
    res.status(200).json({ ok: true, version: VERSION });
  });

  app.post(mcpPath, async (req, res) => {
    const runtime = createTechnitiumMcpRuntime(config);
    try {
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      await runtime.server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      res.on("close", () => {
        void transport.close();
        void runtime.close();
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      audit.logSecurity("http_request_error", sanitizeError(message));
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  app.get(mcpPath, mcpMethodNotAllowed);
  app.delete(mcpPath, mcpMethodNotAllowed);

  await new Promise<void>((resolve, reject) => {
    const listener = app.listen(port, host, (error?: Error) => {
      if (error) {
        reject(error);
        return;
      }
      audit.logStartup(VERSION, maskUrl(config.url));
      audit.logSecurity(
        "http_listen",
        `MCP HTTP on ${host}:${port}${mcpPath}`
      );
      resolve();
    });

    const shutdown = async (signal: string) => {
      audit.logShutdown(signal);
      await new Promise<void>((closeResolve) => {
        listener.close(() => closeResolve());
      });
      process.exit(0);
    };

    process.on("SIGINT", () => void shutdown("SIGINT"));
    process.on("SIGTERM", () => void shutdown("SIGTERM"));
  });
}

async function main(): Promise<void> {
  const transportMode = (process.env.MCP_TRANSPORT ?? "stdio").toLowerCase();
  if (transportMode === "http") {
    await runHttp();
    return;
  }
  if (transportMode !== "stdio") {
    throw new Error(
      `Invalid MCP_TRANSPORT="${process.env.MCP_TRANSPORT}" (use "stdio" or "http")`
    );
  }
  await runStdio();
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  audit.logSecurity("fatal_error", sanitizeError(message));
  process.exit(1);
});