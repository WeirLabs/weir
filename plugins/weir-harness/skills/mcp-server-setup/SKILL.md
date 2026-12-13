---
name: mcp-server-setup
description: "Install, add, or configure a new MCP server with credential-safe preview, exact Host confirmation, strict discovery, and separate session Apply. Do not use for merely calling or discussing an existing MCP tool."
metadata:
  short-description: Credential-safe MCP server installation
---

# MCP Server Setup

Use this workflow for genuine requests to install, add, or configure a new MCP
server. It is not a tool-repair or general MCP discussion workflow.

## Choose the setup path

- **First-party connectors:** For Feishu, WeCom, DingTalk, Tencent Meeting,
  Notion, Tencent Docs, or Linear, check DSH's `official-plugins` skill or the
  **DSH Plugins -> Connectors** catalog first. Use the one-click install and
  account connection workflow. Let the user complete OAuth in the browser.
  Once connected, return to Weir's capability manager to **Select** and **Apply**.
- **Custom servers:** In both Classic Weir and Official Connectors modes, use
  `mcp_install` for a new `stdio` or `streamable-http` server. The Host chooses
  the backend. Do not infer the mode from tool visibility. Delegated callers
  must refer setup to the parent Orchestrator.
- **Browser OAuth, edits, or removal in Official Connectors mode:** Use
  **DSH Plugins -> Connectors**. Do not reinstall a row to change it or try
  to automate interactive sign-in.

## Credential and authority boundaries

- Do not propose legacy SSE, adoption of unmanaged servers, or custom OAuth
  flows through `mcp_install`.
- Never ask the user to paste a token, password, private endpoint, or other
  secret into chat. Use an existing DSH credential reference such as
  `{ "ref": "GITHUB_TOKEN" }`. A reference may include a non-secret `prefix`.
- Every environment or HTTP-header value on this tool surface is a credential
  reference. Mark each sensitive stdio argument with a reference object instead
  of placing its value in a plain argument string.
- Any URL containing userinfo, a query, or a fragment is sensitive. Supply the
  whole URL through a credential reference; do not put it in the plan.
- Installation never selects the server, changes a default, or Applies a
  capability set. Do not imply that a mounted server is already authorized.

## 1. Establish the plan

Read the server author's current documentation when it is available. Identify
the transport, executable or endpoint, non-secret arguments, required credential
references, working directory, and relevant timeout/reconnect options. Keep the
plan within the `mcp_install` schema. Unknown fields and cross-transport fields
are rejected.

For stdio, `command` and non-secret `args` describe the process. For
`streamable-http`, use `url` and credential-referenced `headers`; stdio fields
are forbidden. `failOnStartupError` is not configurable: initial mounting is
always strict. Discovering zero tools is still a valid result. In Official
Connectors mode, optionally specify `toolLoading: "eager" | "on-demand"`.
This field does not change Classic loading behavior.

Example stdio plan shape (references, not secrets):

```json
{
  "action": "preview",
  "plan": {
    "identity": "github",
    "label": "GitHub",
    "transport": "stdio",
    "command": "npx",
    "args": ["-y", "@example/mcp-server", { "ref": "MCP_CLI_TOKEN" }],
    "env": { "GITHUB_TOKEN": { "ref": "GITHUB_TOKEN" } }
  }
}
```

Example HTTP plan shape:

```json
{
  "action": "preview",
  "plan": {
    "identity": "private-docs",
    "transport": "streamable-http",
    "url": { "ref": "PRIVATE_MCP_URL" },
    "headers": {
      "Authorization": { "ref": "PRIVATE_MCP_TOKEN", "prefix": "Bearer " }
    }
  }
}
```

## 2. Preview before installation

Call `mcp_install` with `action: "preview"` and the plan. Check the bounded
redacted plan, digest, target conflicts, namespace conflicts, capabilities, and
validation outcome. Preview does not start a process, contact the server, write
credentials or configuration, or change selection. Correct the plan and preview
again when necessary.

`mcp_install` is single-server and fresh-identity only. Do not use it to edit,
restart, remove, batch-import, or set a default. In Classic mode, use Weir's management
UI or `/capabilities` MCP commands for those operations. For official rows,
use DSH Plugins -> Connectors.

## 3. Let the Host obtain approval

After a clean preview, call `mcp_install` with `action: "install"` and the same
plan. The Host displays the exact redacted plan, the target backend, its digest, and process or
network effects. Only the user can approve that card. There is no `confirmed`
argument; chat text, custom answers, and extra selections are not approval.

Cancellation, close, timeout, missing confirmation support, delegated callers,
ownership or mode changes, plan changes, registry changes, and namespace changes stop
before probe or write. Report the outcome and request a fresh preview when
required; never fabricate approval or retry an unchanged conflict in a loop.

## 4. Interpret the actual outcome

In **Classic mode**, the Host probes before registering in the local Weir
registry. A failed probe creates no entry. A successful strict mount reports
identity, incarnation, generation, and discovery.

In **Official Connectors mode**, the Host inserts an official
`@deepseek-ai/dsh-mcp-manager/server` row (`mcp-server-<serverName>`) using
`${credential:...}` templates, then runs `mcpManager.probe`. It attempts to
remove that row if the probe fails. It never writes to Weir's local registry.

- `mounted`: report the backend, server name, and discovery summary. This
  verifies discovery, not session authorization.
- `probe-failed`: correct the configuration and preview again. For an official
  row, verify `rolledBack: true` and `saved: false` before reporting removal.
- `cleanup-failed` / `cleanup-unknown`: do not retry with the same name. If an
  official row remains (`saved: true`, `rolledBack: false`), give its ID and
  direct the user to remove it in **DSH Plugins -> Connectors**. Otherwise
  follow the reported recovery action.
- `saved-degraded`: Classic configuration was saved but strict mounting failed.
  This is not installation success; offer Edit, Test, or Restart.
- `owner-changed` or `indeterminate`: check actual state in the target backend.
  Do not assume rollback or zero effects.

Do not run an arbitrary discovered tool as an installation test. Discovery and
the reported mount outcome are the evidence.

## 5. Keep authorization separate

After a mounted result, direct the user to the separate **Select for this
session** action and explicit **Apply**. Installation and the optional
new-session default are independent of the current draft and accepted sets.
In Classic mode, editing or restarting preserves the registration incarnation; removing and
re-adding the same identity creates a new one and requires reauthorization.

Credential rotation takes effect on the next explicit probe or restart, not as
a claimed live reconnect. Local credential storage avoids registry/profile and
transcript disclosure; it is not an isolation boundary against a same-UID agent.
