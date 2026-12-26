window.__ModuleLoader__.load({
	id: "weir-harness",
	chunk: "client.lsp-panel.js",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let react_jsx_runtime = require("react/jsx-runtime");
		let primitives = require("@deepseek-ai/dsh-client-ui-primitives");
		// LSP service manager panel: status over the catalog + one-click
		// install + custom servers, talking to the host over the composition
		// root's HTTP channel adapter (props.channel: (endpoint, payload?) =>
		// Promise<{ ok: true, value } | { ok: false, error }>, never rejecting;
		// "/api/weir-lsp/*"). The lsp model trio (client.lsp-model.js) and
		// `t` arrive via props. Style constants are verbatim copies of the
		// settings-page constants this panel uses (same-package sync require
		// is impossible in the ModuleLoader).
		const labelStyle = { fontSize: "var(--dsw-font-s-14-font-size)", fontWeight: 500, lineHeight: "var(--dsw-font-s-14-line-height)" };
		const hintStyle = { fontSize: "var(--dsw-font-xxs-12-font-size)", lineHeight: "var(--dsw-font-xxs-12-line-height)", color: "var(--dsw-alias-label-secondary)" };
		const controlsStyle = { display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 };
		const chainPanelStyle = { display: "flex", flexDirection: "column", gap: "12px", padding: "12px", border: "0.5px solid var(--dsw-alias-border-l2)", borderRadius: "var(--dsw-radius-md)", background: "var(--dsw-alias-bg-layer-3)", marginTop: "8px" };
		const chainCategoryStyle = { fontSize: "var(--dsw-font-xs-13-font-size)", fontWeight: 600, lineHeight: "var(--dsw-font-xs-13-line-height)" };
		const chainDescStyle = { fontSize: "var(--dsw-font-xxs-12-font-size)", lineHeight: "var(--dsw-font-xxs-12-line-height)", color: "var(--dsw-alias-label-secondary)" };
		const chainButtonStyle = { background: "none", border: "none", cursor: "pointer", fontSize: "var(--dsw-font-xxs-12-font-size)", color: "var(--dsw-alias-label-secondary)", textDecoration: "underline" };
		const chainSaveStyle = { background: "var(--dsw-alias-state-business-primary)", border: "none", cursor: "pointer", color: "var(--dsw-alias-label-on-color)", borderRadius: "var(--dsw-radius-sm)", padding: "4px 14px", fontSize: "var(--dsw-font-xs-13-font-size)" };
		const rowStyle = { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", padding: "10px 0" };
		const labelGroupStyle = { display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 };
		const resetStyle = { background: "none", border: "none", cursor: "pointer", fontSize: "var(--dsw-font-xxs-12-font-size)", textDecoration: "underline", color: "var(--dsw-alias-label-secondary)" };
		const errorStyle = { fontSize: "var(--dsw-font-xxs-12-font-size)", lineHeight: "var(--dsw-font-xxs-12-line-height)", color: "var(--dsw-alias-state-error-primary)" };
		/** Error boundary isolating the LSP manager panel from the settings page. */
		class LspManagerBoundary extends react.Component {
			constructor(props) {
				super(props);
				this.state = { failed: false };
			}
			static getDerivedStateFromError() {
				return { failed: true };
			}
			render() {
				if (this.state.failed) {
					return react_jsx_runtime.jsx("div", { style: hintStyle, children: this.props.t?.("lspManagerFailed") ?? "LSP manager failed" });
				}
				return this.props.children;
			}
		}
		const lspServerRowStyle = { ...chainPanelStyle, flexDirection: "row", flexWrap: "wrap", overflowWrap: "anywhere", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", padding: "10px 12px" };
		const lspDot = (on) => ({ width: "7px", height: "7px", borderRadius: "50%", display: "inline-block", background: on ? "var(--dsw-alias-state-business-primary)" : "var(--dsw-alias-label-tertiary)" });
		const lspInputStyle = { background: "var(--dsw-alias-bg-layer-3)", border: "0.5px solid var(--dsw-alias-border-l2)", borderRadius: "var(--dsw-radius-sm)", padding: "4px 8px", fontSize: "var(--dsw-font-xs-13-font-size)", minWidth: 0 };
		/** LSP service manager: status over the catalog + one-click install + custom servers. */
		function LspManagerField(props) {
			const model = props.model;
			const [open, setOpen] = react.useState(false);
			const [view, setView] = react.useState(null);
			const [confirming, setConfirming] = react.useState(null);
			const [busy, setBusy] = react.useState(null);
			const [result, setResult] = react.useState(null);
			const [customDraft, setCustomDraft] = react.useState({ family: "", command: "", args: "", installCommand: "" });
			const t = props.t;
			const canEdit = typeof props.edit === "function";
			const customEntries = model.jsonToLspServers(props.serversText);
			// Malformed stored JSON (robash precedent): the hint is visible but
			// the panel still opens with an empty custom map and saving
			// overwrites the malformed value — the field is never trapped.
			const serversInvalid = model.lspServersJsonValid(props.serversText) === false;
			const [requests] = react.useState({});
			const cancel = () => {
				clearTimeout(requests.timer);
				requests.read?.abort();
				requests.read = null;
			};
			const stopInstall = () => {
				clearTimeout(requests.installTimer);
				requests.install?.abort();
				requests.install = null;
			};
			react.useEffect(() => () => { cancel(); stopInstall(); }, []);
			const load = async () => {
				cancel();
				const read = requests.read = new AbortController();
				setView({ status: "loading" });
				requests.timer = setTimeout(() => {
					cancel();
					setView({ status: "error" });
				}, 30000);
				let servers;
				try {
					const response = await props.channel("api/weir-lsp/status", undefined, { signal: read.signal });
					if (response?.ok === true) servers = response.value?.servers;
				} catch {}
				if (read.signal.aborted) return;
				clearTimeout(requests.timer);
				const valid = Array.isArray(servers) && servers.every(row => typeof row?.family === "string" && typeof row.installed === "boolean");
				setView(valid ? { status: "ready", servers } : { status: "error" });
			};
			const toggle = () => {
				const next = !open;
				setOpen(next);
				setConfirming(null);
				if (next) load();
				else {
					cancel();
					if (requests.install) {
						stopInstall();
						setResult({ family: busy, error: t("lspManagerUnknown") });
						setBusy(null);
					}
				}
			};
			const runInstall = async (family) => {
				if (requests.install || !requests.read || props.disabled) return;
				const install = requests.install = new AbortController();
				setConfirming(null);
				setBusy(family);
				setResult(null);
				const unknown = () => {
					stopInstall();
					setBusy(null);
					setResult({ family, error: t("lspManagerUnknown") });
				};
				requests.installTimer = setTimeout(unknown, 610000);
				let receipt;
				try {
					const reply = await props.channel("api/weir-lsp/install", { family }, { signal: install.signal });
					if (reply?.ok === true) receipt = reply.value;
				} catch {}
				if (install.signal.aborted) return;
				if (!Number.isInteger(receipt?.exitCode) || receipt.timedOut !== false || typeof receipt.output !== "string") return unknown();
				clearTimeout(requests.installTimer);
				requests.install = null;
				setBusy(null);
				setResult({ family, output: receipt.output, exitCode: receipt.exitCode });
				load();
			};
			const addCustomServer = () => {
				const family = customDraft.family.trim();
				const command = customDraft.command.trim();
				if (!family || !command) return;
				const install = model.splitInstallCommand(customDraft.installCommand);
				const next = {
					...customEntries,
					[family]: {
						command,
						...(customDraft.args.trim() ? { args: customDraft.args.trim().split(/\s+/).filter(Boolean) } : {}),
						...(install ? { install } : {}),
						...(install ? { installHint: customDraft.installCommand.trim() } : {}),
					},
				};
				props.edit("lspServers", model.lspServersToJson(next));
				setCustomDraft({ family: "", command: "", args: "", installCommand: "" });
			};
			const removeCustomServer = (family) => {
				const next = { ...customEntries };
				delete next[family];
				props.edit("lspServers", model.lspServersToJson(next));
				load();
			};
			const statusOf = (family) => (view?.status === "ready" ? view.servers.find((server) => server.family === family) : undefined);
			const serverRow = (server) => {
				const label = t(`lspFamily_${server.family}`);
				if (confirming === server.family) {
					return react_jsx_runtime.jsxs("div", { style: lspServerRowStyle, key: server.family, children: [
						react_jsx_runtime.jsx("span", { style: labelStyle, children: label }),
						react_jsx_runtime.jsxs("div", { style: { display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "4px" }, children: [
							react_jsx_runtime.jsx("code", { style: hintStyle, children: server.installCommand || server.installHint }),
							server.installerAvailable === false ? react_jsx_runtime.jsx("span", { style: hintStyle, children: t("lspManagerInstallerMissing") }) : null,
							react_jsx_runtime.jsxs("div", { style: controlsStyle, children: [
								react_jsx_runtime.jsx("button", { type: "button", style: chainSaveStyle, disabled: server.installerAvailable === false, onClick: () => runInstall(server.family), children: t("lspManagerConfirmInstall") }),
								react_jsx_runtime.jsx("button", { type: "button", style: chainButtonStyle, onClick: () => setConfirming(null), children: t("lspManagerCancel") })
							] })
						] })
					] });
				}
				const isBusy = busy === server.family;
				return react_jsx_runtime.jsxs("div", { style: lspServerRowStyle, key: server.family, children: [
					react_jsx_runtime.jsxs("span", { style: { display: "inline-flex", alignItems: "center", gap: "6px" }, children: [
						react_jsx_runtime.jsx("span", { style: lspDot(server.installed), "aria-hidden": true }),
						react_jsx_runtime.jsx("span", { style: labelStyle, children: label })
					] }),
					react_jsx_runtime.jsxs("div", { style: { display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "2px" }, children: [
						react_jsx_runtime.jsx("span", { style: hintStyle, children: server.installed ? (server.version ?? t("lspManagerInstalled")) : t("lspManagerMissing") }),
						!server.installed && server.installCommand ? react_jsx_runtime.jsx("button", { type: "button", style: chainButtonStyle, disabled: busy !== null || result?.error && result.family === server.family, onClick: () => setConfirming(server.family), children: isBusy ? t("lspManagerInstalling") : t("lspManagerInstall") }) : null
					] })
				] });
			};
			const customRow = (family, entry) => {
				const host = statusOf(family);
				return react_jsx_runtime.jsxs("div", { style: lspServerRowStyle, key: family, children: [
					react_jsx_runtime.jsxs("span", { style: { display: "inline-flex", alignItems: "center", gap: "6px" }, children: [
						react_jsx_runtime.jsx("span", { style: lspDot(host ? host.installed : false), "aria-hidden": true }),
						react_jsx_runtime.jsx("span", { style: labelStyle, children: family }),
						react_jsx_runtime.jsx("span", { style: hintStyle, children: entry.command })
					] }),
					react_jsx_runtime.jsxs("div", { style: { display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "2px" }, children: [
						react_jsx_runtime.jsx("span", { style: hintStyle, children: host ? (host.installed ? t("lspManagerInstalled") : t("lspManagerMissing")) : t("lspManagerPendingStatus") }),
						react_jsx_runtime.jsx("button", { type: "button", style: chainButtonStyle, onClick: () => removeCustomServer(family), children: t("lspManagerRemove") })
					] })
				] });
			};
			const customSection = () => {
				if (!canEdit) return null;
				return react_jsx_runtime.jsxs("div", { key: "custom-form", style: { ...chainPanelStyle, gap: "8px" }, children: [
					react_jsx_runtime.jsxs("div", { children: [
						react_jsx_runtime.jsx("span", { style: chainCategoryStyle, children: t("lspManagerCustom") }),
						" ",
						react_jsx_runtime.jsx("span", { style: chainDescStyle, children: t("lspManagerCustomHint") })
					] }),
					...Object.entries(customEntries).map(([family, entry]) => customRow(family, entry)),
					react_jsx_runtime.jsxs("div", { style: { display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }, children: [
						react_jsx_runtime.jsx("input", { type: "text", style: lspInputStyle, placeholder: t("lspManagerFamily"), value: customDraft.family, onChange: (event) => setCustomDraft({ ...customDraft, family: event.target.value }) }),
						react_jsx_runtime.jsx("input", { type: "text", style: lspInputStyle, placeholder: t("lspManagerCommand"), value: customDraft.command, onChange: (event) => setCustomDraft({ ...customDraft, command: event.target.value }) }),
						react_jsx_runtime.jsx("input", { type: "text", style: lspInputStyle, placeholder: t("lspManagerArgs"), value: customDraft.args, onChange: (event) => setCustomDraft({ ...customDraft, args: event.target.value }) }),
						react_jsx_runtime.jsx("input", { type: "text", style: lspInputStyle, placeholder: t("lspManagerInstallCmd"), value: customDraft.installCommand, onChange: (event) => setCustomDraft({ ...customDraft, installCommand: event.target.value }) }),
						react_jsx_runtime.jsx("button", { type: "button", style: chainSaveStyle, disabled: !customDraft.family.trim() || !customDraft.command.trim(), onClick: addCustomServer, children: t("lspManagerAddServer") })
					] })
				] });
			};
			const panelBody = () => {
				if (view === null) return null;
				const rows = (view.servers ?? []).map(serverRow);
				if (!rows.length) rows.push(react_jsx_runtime.jsx("span", { role: "status", style: hintStyle,
					children: t(view.status === "error" ? "lspManagerUnavailable" : view.status === "loading" ? "lspManagerLoading" : "lspManagerEmpty") }));
				if (view.status === "error") rows.push(react_jsx_runtime.jsx("button", { type: "button", style: chainButtonStyle, onClick: load, children: t("lspManagerRetry") }));
				return react_jsx_runtime.jsxs("div", { children: [
					...rows,
					result ? react_jsx_runtime.jsxs("div", { role: result.error ? "alert" : "status", style: { ...chainPanelStyle, gap: "6px" }, children: [
						react_jsx_runtime.jsx("span", { style: labelStyle, children: `${t(`lspFamily_${result.family}`)} — ${result.error ?? `${t("lspManagerExitCode")} ${result.exitCode ?? "?"}${result.timedOut ? ` ${t("lspManagerTimedOut")}` : ""}`}` }),
						result.error ? react_jsx_runtime.jsx("button", { type: "button", style: chainButtonStyle, onClick: () => { setResult(null); load(); }, children: t("lspManagerVerify") }) : result.output ? react_jsx_runtime.jsx("pre", { style: { ...hintStyle, whiteSpace: "pre-wrap", maxHeight: "160px", overflow: "auto" }, children: result.output }) : null
					] }) : null,
					customSection()
				] });
			};
			return react_jsx_runtime.jsxs("div", { style: { display: "flex", flexDirection: "column", gap: "4px" }, children: [
				react_jsx_runtime.jsxs("div", { style: rowStyle, children: [
					react_jsx_runtime.jsxs("div", { style: labelGroupStyle, children: [
						react_jsx_runtime.jsx("span", { style: labelStyle, children: t("lspManager") }),
						react_jsx_runtime.jsx("span", { style: hintStyle, children: t("lspManagerHint") })
					] }),
					react_jsx_runtime.jsxs("div", { style: { display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "4px" }, children: [
						react_jsx_runtime.jsx("button", { type: "button", style: chainButtonStyle, disabled: props.disabled, onClick: toggle, children: open ? t("chainCancel") : t("chainEdit") }),
						serversInvalid ? react_jsx_runtime.jsx("span", { style: errorStyle, children: t("lspManagerInvalidJson") }) : null,
						props.overridden ? react_jsx_runtime.jsxs("div", { style: controlsStyle, children: [
							react_jsx_runtime.jsx(primitives.Tag, { tone: "accent", children: t("overridden") }),
							react_jsx_runtime.jsx("button", { type: "button", style: resetStyle, disabled: props.disabled, onClick: props.onReset, children: t("reset") })
						] }) : null
					] })
				] }),
				open ? react_jsx_runtime.jsx(LspManagerBoundary, { t, children: panelBody() }) : null
			] });
		}
		exports.LspManagerBoundary = LspManagerBoundary;
		exports.LspManagerField = LspManagerField;
		return module.exports;
	}
});
