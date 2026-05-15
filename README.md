# COFA Probe MCP Bridge

stdio MCP bridge for importing AI tool transcripts into COFA Probe.

## MCP Host Config

```json
{
  "mcpServers": {
    "cofa-probe": {
      "command": "npx",
      "args": ["-y", "@cofa-probe/mcp-bridge@latest"],
      "env": {
        "PROBE_MCP_BASE_URL": "https://cofa-probe-dev.krafton.ai",
        "PROBE_MCP_ACCESS_ID": "cand_...",
        "PROBE_MCP_SESSION_ID": "..."
      }
    }
  }
}
```

## Tools

- `probe_mcp_ping`: checks whether the configured session accepts MCP imports.
- `probe_import_transcript`: imports a plain text transcript.
- `probe_import_raw`: imports JSON, JSONL, or text raw logs.

The bridge uploads content to `/api/mcp/import`. It does not read the host app's
full conversation database by itself; MCP hosts must call one of the import tools
with the transcript or raw log content.

`PROBE_MCP_BASE_URL` is required and must use HTTPS.

`PROBE_MCP_TOOL` is optional. Leave it unset for the generic MCP host parser, or
set it to `cursor`, `claude_desktop`, or `cline` only when uploading one of those
app-specific raw log formats.
