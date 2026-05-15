#!/usr/bin/env node

const ACCESS_ID = env("PROBE_MCP_ACCESS_ID", "LITERACY_MCP_ACCESS_ID");
const SESSION_ID = env("PROBE_MCP_SESSION_ID", "LITERACY_MCP_SESSION_ID");
const DEFAULT_TOOL = env("PROBE_MCP_TOOL", "LITERACY_MCP_TOOL") ?? "generic";
const APP_VERSION = "probe-mcp-bridge/0.1.0";
const TOOL_VALUES = new Set(["generic", "cursor", "claude_desktop", "cline"]);

let buffer = Buffer.alloc(0);
let framing = null;

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  drain();
});

process.stdin.on("error", (error) => {
  log(`stdin error: ${error.message}`);
});

process.on("uncaughtException", (error) => {
  log(`uncaught exception: ${error instanceof Error ? error.message : String(error)}`);
});

function drain() {
  while (true) {
    if (framing === null) {
      const detected = detectFraming(buffer);
      if (detected === null) return;
      framing = detected;
    }

    const consumed = framing === "lsp" ? drainLsp() : drainNdjson();
    if (!consumed) return;
  }
}

function detectFraming(buf) {
  let i = 0;
  while (i < buf.length) {
    const c = buf[i];
    if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) break;
    i += 1;
  }
  if (i >= buf.length) return null;
  if (buf[i] === 0x7b) return "ndjson";
  const head = buf.slice(i, Math.min(i + 16, buf.length)).toString("utf8").toLowerCase();
  if (head.startsWith("content-length")) return "lsp";
  if (head.length >= 16) return "ndjson";
  return null;
}

function drainLsp() {
  const headerEnd = buffer.indexOf("\r\n\r\n");
  if (headerEnd === -1) return false;

  const header = buffer.slice(0, headerEnd).toString("utf8");
  const match = /content-length:\s*(\d+)/i.exec(header);
  if (!match) {
    buffer = buffer.slice(headerEnd + 4);
    return true;
  }

  const length = Number(match[1]);
  const bodyStart = headerEnd + 4;
  const bodyEnd = bodyStart + length;
  if (buffer.length < bodyEnd) return false;

  const body = buffer.slice(bodyStart, bodyEnd).toString("utf8");
  buffer = buffer.slice(bodyEnd);

  try {
    void handle(JSON.parse(body));
  } catch (error) {
    log(`invalid request: ${error instanceof Error ? error.message : error}`);
  }
  return true;
}

function drainNdjson() {
  const newlineIdx = buffer.indexOf(0x0a);
  if (newlineIdx === -1) return false;

  const line = buffer.slice(0, newlineIdx).toString("utf8").trim();
  buffer = buffer.slice(newlineIdx + 1);
  if (line.length === 0) return true;

  try {
    void handle(JSON.parse(line));
  } catch (error) {
    log(`invalid request: ${error instanceof Error ? error.message : error}`);
  }
  return true;
}

async function handle(message) {
  if (!message || typeof message !== "object") return;

  if (message.method === "notifications/initialized") return;
  if (!("id" in message)) return;

  switch (message.method) {
    case "initialize":
      return respond(message.id, {
        protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: {
          name: "cofa-probe-mcp-import",
          version: "0.1.0",
        },
      });
    case "tools/list":
      return respond(message.id, { tools: toolDefinitions() });
    case "tools/call":
      return callTool(message);
    default:
      return respond(message.id, {});
  }
}

function toolDefinitions() {
  return [
    {
      name: "probe_mcp_ping",
      description: "Check that the current COFA Probe session accepts MCP imports.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: "probe_import_transcript",
      description:
        "Import the current MCP client transcript into the current COFA Probe session.",
      inputSchema: {
        type: "object",
        properties: {
          transcript: {
            type: "string",
            description:
              "Plain text transcript. Lines like 'user: ...' and 'assistant: ...' are parsed into chat events.",
          },
          sourcePathHash: {
            type: "string",
            description: "Optional source id/hash used for duplicate tracing.",
          },
          tool: toolSchema("Optional tool override for this import."),
        },
        required: ["transcript"],
        additionalProperties: false,
      },
    },
    {
      name: "probe_import_raw",
      description:
        "Import a raw JSON, JSONL, or text log into the current COFA Probe session.",
      inputSchema: {
        type: "object",
        properties: {
          content: {
            type: "string",
            description: "Raw log content to upload.",
          },
          contentType: {
            type: "string",
            enum: ["application/json", "application/x-ndjson", "text/plain"],
            description: "MIME type for the raw content.",
          },
          sourcePathHash: {
            type: "string",
            description: "Optional source id/hash used for duplicate tracing.",
          },
          tool: toolSchema("Optional tool override for this import."),
        },
        required: ["content", "contentType"],
        additionalProperties: false,
      },
    },
  ];
}

function toolSchema(description) {
  return {
    type: "string",
    enum: [...TOOL_VALUES],
    description,
  };
}

async function callTool(message) {
  const name = message.params?.name;
  const args = message.params?.arguments ?? {};

  try {
    if (name === "probe_mcp_ping") {
      const data = await postJson("/api/mcp/ping", basePayload(args.tool));
      return respondTool(message.id, JSON.stringify(data, null, 2));
    }

    if (name === "probe_import_transcript") {
      if (typeof args.transcript !== "string" || !args.transcript.trim()) {
        throw new Error("transcript is required");
      }
      const data = await importRaw({
        content: args.transcript,
        contentType: "text/plain",
        sourcePathHash: sourcePathHash(args.sourcePathHash, "transcript"),
        tool: args.tool,
      });
      return respondTool(message.id, JSON.stringify(data, null, 2));
    }

    if (name === "probe_import_raw") {
      if (typeof args.content !== "string" || !args.content.trim()) {
        throw new Error("content is required");
      }
      if (typeof args.contentType !== "string" || !args.contentType.trim()) {
        throw new Error("contentType is required");
      }
      const data = await importRaw({
        content: args.content,
        contentType: args.contentType,
        sourcePathHash: sourcePathHash(args.sourcePathHash, "raw"),
        tool: args.tool,
      });
      return respondTool(message.id, JSON.stringify(data, null, 2));
    }

    throw new Error(`unknown tool: ${name}`);
  } catch (error) {
    return respondTool(
      message.id,
      error instanceof Error ? error.message : String(error),
      true,
    );
  }
}

async function importRaw(input) {
  const payload = {
    ...basePayload(input.tool),
    raw: {
      contentBase64: Buffer.from(input.content, "utf8").toString("base64"),
      contentType: input.contentType,
      sourcePathHash: input.sourcePathHash,
    },
  };
  return postJson("/api/mcp/import", payload);
}

function basePayload(toolOverride) {
  if (!ACCESS_ID || !SESSION_ID) {
    throw new Error(
      "PROBE_MCP_ACCESS_ID and PROBE_MCP_SESSION_ID are required",
    );
  }

  const tool = normalizeTool(toolOverride ?? DEFAULT_TOOL);
  return {
    accessId: ACCESS_ID,
    sessionId: SESSION_ID,
    tool,
    appVersion: APP_VERSION,
  };
}

function normalizeTool(value) {
  if (typeof value !== "string" || !TOOL_VALUES.has(value)) {
    throw new Error(
      `tool must be one of ${[...TOOL_VALUES].join(", ")}`,
    );
  }
  return value;
}

function sourcePathHash(value, prefix) {
  return typeof value === "string" && value.trim()
    ? value
    : `${prefix}-${Date.now()}`;
}

async function postJson(path, payload) {
  const response = await fetch(new URL(path, baseUrl()), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!response.ok) {
    throw new Error(
      `HTTP ${response.status} ${response.statusText}: ${
        typeof data === "string" ? data : JSON.stringify(data)
      }`,
    );
  }
  return data;
}

function respondTool(id, text, isError = false) {
  return respond(id, {
    content: [{ type: "text", text }],
    isError,
  });
}

function respond(id, result) {
  write({ jsonrpc: "2.0", id, result });
}

function write(message) {
  const json = JSON.stringify(message);
  if (framing === "lsp") {
    process.stdout.write(`Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`);
  } else {
    process.stdout.write(json + "\n");
  }
}

function env(primary, fallback) {
  return process.env[primary] ?? process.env[fallback];
}

function baseUrl() {
  const value = env("PROBE_MCP_BASE_URL", "LITERACY_MCP_BASE_URL");
  if (!value) {
    throw new Error("PROBE_MCP_BASE_URL is required");
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("PROBE_MCP_BASE_URL must be a valid URL");
  }

  const isLocal = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal)) {
    throw new Error("PROBE_MCP_BASE_URL must use https (http allowed only for localhost)");
  }

  return url;
}

function log(message) {
  process.stderr.write(`[cofa-probe-mcp] ${message}\n`);
}
