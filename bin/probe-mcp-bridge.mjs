#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { homedir } from "node:os";
import tls from "node:tls";

const ACCESS_ID = env("PROBE_MCP_ACCESS_ID", "LITERACY_MCP_ACCESS_ID");
const SESSION_ID = env("PROBE_MCP_SESSION_ID", "LITERACY_MCP_SESSION_ID");
const DEFAULT_TOOL = env("PROBE_MCP_TOOL", "LITERACY_MCP_TOOL") ?? "generic";
const APP_VERSION = "probe-mcp-bridge/0.1.2";
const TOOL_VALUES = new Set(["generic", "cursor", "claude_desktop", "cline"]);

let buffer = Buffer.alloc(0);
let framing = null;
let trustedCaCache = null;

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
          version: "0.1.2",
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
      name: "probe_import_messages",
      description:
        "Import AI conversation messages into the current COFA Probe session. Every message MUST include its original ISO-8601 timestamp; do not send plain text transcripts.",
      inputSchema: {
        type: "object",
        properties: {
          messages: {
            type: "array",
            minItems: 1,
            description:
              "Ordered conversation messages. Include only messages that have an original timestamp.",
            items: {
              type: "object",
              properties: {
                role: {
                  type: "string",
                  enum: ["user", "assistant", "system", "tool"],
                },
                text: {
                  type: "string",
                  description: "Message text.",
                },
                timestamp: {
                  type: "string",
                  description:
                    "Original message time as an ISO-8601 timestamp, for example 2026-05-15T05:46:05.000Z.",
                },
                modelId: {
                  type: "string",
                  description: "Optional model id for assistant messages.",
                },
              },
              required: ["role", "text", "timestamp"],
              additionalProperties: false,
            },
          },
          externalThreadId: {
            type: "string",
            description: "Optional source conversation/thread id.",
          },
          sourcePathHash: {
            type: "string",
            description: "Optional source id/hash used for duplicate tracing.",
          },
          tool: toolSchema("Optional tool override for this import."),
        },
        required: ["messages"],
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

    if (name === "probe_import_messages") {
      const messages = normalizeMessages(args.messages);
      const data = await importRaw({
        content: JSON.stringify(await calibratedPayload({
          externalThreadId: stringOrUndefined(args.externalThreadId),
          messages,
          tool: args.tool,
        })),
        contentType: "application/json",
        sourcePathHash: sourcePathHash(args.sourcePathHash, "messages"),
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

async function calibratedPayload(input) {
  const calibration = await calibrateClock(input.tool);
  return {
    externalThreadId: input.externalThreadId,
    clockCalibration: calibration,
    messages: input.messages.map((message) => ({
      ...message,
      originalTimestamp: message.timestamp,
      timestamp: new Date(
        Date.parse(message.timestamp) + calibration.estimatedOffsetMs,
      ).toISOString(),
    })),
  };
}

async function calibrateClock(toolOverride) {
  const clientStartedAtMs = Date.now();
  const ping = await postJson("/api/mcp/ping", basePayload(toolOverride));
  const clientFinishedAtMs = Date.now();
  const serverCheckedAt = ping?.mcp?.checkedAt;
  const serverCheckedAtMs = Date.parse(serverCheckedAt);
  if (typeof serverCheckedAt !== "string" || Number.isNaN(serverCheckedAtMs)) {
    throw new Error("probe_mcp_ping did not return a valid server checkedAt timestamp");
  }

  const roundTripMs = clientFinishedAtMs - clientStartedAtMs;
  const clientMidpointMs = clientStartedAtMs + Math.floor(roundTripMs / 2);
  return {
    method: "ping-midpoint-v1",
    clientStartedAt: new Date(clientStartedAtMs).toISOString(),
    clientFinishedAt: new Date(clientFinishedAtMs).toISOString(),
    clientMidpointAt: new Date(clientMidpointMs).toISOString(),
    serverCheckedAt,
    roundTripMs,
    estimatedOffsetMs: serverCheckedAtMs - clientMidpointMs,
  };
}

function normalizeMessages(value) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("messages must be a non-empty array");
  }

  return value.map((message, index) => {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      throw new Error(`messages[${index}] must be an object`);
    }
    const role = normalizeRole(message.role, index);
    const text = stringOrUndefined(message.text)?.trim();
    if (!text) {
      throw new Error(`messages[${index}].text is required`);
    }
    const timestamp = stringOrUndefined(message.timestamp);
    if (!timestamp || Number.isNaN(Date.parse(timestamp))) {
      throw new Error(`messages[${index}].timestamp must be a valid ISO-8601 timestamp`);
    }
    return {
      role,
      text,
      timestamp: new Date(timestamp).toISOString(),
      modelId: stringOrUndefined(message.modelId),
    };
  });
}

function normalizeRole(value, index) {
  if (typeof value !== "string") {
    throw new Error(`messages[${index}].role is required`);
  }
  if (["user", "assistant", "system", "tool"].includes(value)) {
    return value;
  }
  throw new Error(`messages[${index}].role must be one of user, assistant, system, tool`);
}

function stringOrUndefined(value) {
  return typeof value === "string" && value.trim() ? value : undefined;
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
  const response = await requestJson(new URL(path, baseUrl()), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const text = response.body;
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new Error(
      `HTTP ${response.statusCode} ${response.statusMessage}: ${
        typeof data === "string" ? data : JSON.stringify(data)
      }`,
    );
  }
  return data;
}

function requestJson(url, input) {
  return new Promise((resolve, reject) => {
    const body = input.body ?? "";
    const headers = {
      ...input.headers,
      "content-length": Buffer.byteLength(body),
    };
    const client = url.protocol === "http:" ? http : https;
    const request = client.request(
      url,
      {
        method: input.method,
        headers,
        ca: url.protocol === "https:" ? trustedCa() : undefined,
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            statusCode: response.statusCode ?? 0,
            statusMessage: response.statusMessage ?? "",
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );

    request.setTimeout(30_000, () => {
      request.destroy(new Error("request timed out"));
    });
    request.on("error", reject);
    request.end(body);
  });
}

function trustedCa() {
  if (trustedCaCache !== null) return trustedCaCache;

  const certs = new Set(tls.rootCertificates);
  for (const pem of extraCaBlocks()) {
    certs.add(pem);
  }
  trustedCaCache = [...certs];
  return trustedCaCache;
}

function extraCaBlocks() {
  const blocks = [];
  const explicitPath = env("PROBE_MCP_CA_CERTS", "NODE_EXTRA_CA_CERTS");
  if (explicitPath) {
    blocks.push(...readPemBlocks(explicitPath));
  }
  if (process.platform === "darwin") {
    blocks.push(...macosKeychainCerts());
  }
  return blocks;
}

function readPemBlocks(path) {
  try {
    return splitPemCertificates(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
}

function macosKeychainCerts() {
  const keychains = [
    "/System/Library/Keychains/SystemRootCertificates.keychain",
    "/Library/Keychains/System.keychain",
    `${homedir()}/Library/Keychains/login.keychain-db`,
  ].filter((path) => existsSync(path));

  if (keychains.length === 0) return [];

  try {
    const output = execFileSync(
      "/usr/bin/security",
      ["find-certificate", "-a", "-p", ...keychains],
      {
        encoding: "utf8",
        maxBuffer: 20 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5_000,
      },
    );
    return splitPemCertificates(output);
  } catch {
    return [];
  }
}

function splitPemCertificates(value) {
  return value.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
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
