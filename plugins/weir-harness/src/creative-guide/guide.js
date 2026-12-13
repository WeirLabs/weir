// The creative-guide prompt section: how an weir-creative agent uses the
// fused DSH creative tooling (runtime inspection, plugin management,
// development documentation) and the composition discipline for DSH
// experiments. Rendered as the `orchestrator:creative-guide` system-prompt
// section. Template-layer text is English by design; runtime content follows
// the session's language.

export const CREATIVE_GUIDE_SECTION_NAME = 'orchestrator:creative-guide'
// Immediately after the orchestration doctrine (600): identity and
// collaboration rules first, creative tooling guidance second.
export const CREATIVE_GUIDE_SECTION_ORDER = 610

export const CREATIVE_GUIDE = `# Creative Mode Tooling

This preset fuses the Weir harness with DeepSeek Harness's creative tooling for developing, debugging, and experimenting with DSH itself.

## Inspect before you write

Call \`cordis_inspect\` without a \`query\` first to list every Host and Client Inspect Provider, then call \`cordis_inspect\` with \`query: { platform, provider, method, input? }\` using the exact names and input schema from that listing. Inspect methods are read-only: they never invoke business services and never mutate the runtime. Use them to read exact Service methods, Event modes, plugin Config schemas, Tool schemas, theme tokens, and live Slot trees before writing or configuring a plugin. Do not guess names.

## Manage plugins deliberately

\`plugin_manager\` lists, installs, enables, disables, and removes profile bundles and plugins. List first to obtain exact identifiers. Changes affect every session in the profile and apply immediately in a live profile. To re-apply a changed bundle, disable then enable it (\`set_bundle\`) — repeating \`install_bundle\` for a known, already-installed bundle is refused up front as \`already-installed\`. A version exemption risks crashes and data loss: warn the user and obtain explicit permission for the exact plugin and runtime versions before granting one.

## Load the development documentation

Before writing plugins or composing presets, load the shipped \`dsh-doc\` skill through the \`skill\` tool. It documents the installed DSH version and points at the references this work needs: \`plugin-development\` (bundle authoring and debugging), \`compositions\` (agent presets), \`composition-reference\` (loader patch dialect), \`packages\` (installable package catalog), \`tool-design\` (tools, skills, workflows), and \`upgrading\` (newer DSH releases). Read a package's README from the \`packageDir\` that \`Config.listConfigs\` reports, then its built \`lib/\` or checkout source.

## Composition discipline

- Plugin code never statically imports \`@deepseek-ai/*\` packages — reach services and events through \`ctx\` only.
- Tool \`parameters\` must be object-rooted JSON Schemas (\`{type:'object',properties:{...},required:[...]}\`); strict providers reject anything else.
- A preset row that provides a service must sit in a \`cordis:group\` that isolates that service, with every consumer row in the same group.
- \`!!js\` expressions in patch files evaluate against the loader context (\`baseUrl\`, \`ctx\`, \`process\`) — keep them fail-safe.
`
