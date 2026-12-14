window.__ModuleLoader__.load({
	id: "weir-harness",
	chunk: "client.chain-editor.js",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let react_jsx_runtime = require("react/jsx-runtime");
		let primitives = require("@deepseek-ai/dsh-client-ui-primitives");
		const rowStyle = { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", padding: "10px 0" };
		const labelGroupStyle = { display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 };
		const labelStyle = { fontSize: "var(--dsw-font-s-14-font-size)", fontWeight: 500, lineHeight: "var(--dsw-font-s-14-line-height)" };
		const hintStyle = { fontSize: "var(--dsw-font-xxs-12-font-size)", lineHeight: "var(--dsw-font-xxs-12-line-height)", color: "var(--dsw-alias-label-secondary)" };
		const controlsStyle = { display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 };
		const resetStyle = { background: "none", border: "none", cursor: "pointer", fontSize: "var(--dsw-font-xxs-12-font-size)", textDecoration: "underline", color: "var(--dsw-alias-label-secondary)" };
		const chainPanelStyle = { display: "flex", flexDirection: "column", gap: "12px", padding: "12px", border: "0.5px solid var(--dsw-alias-border-l2)", borderRadius: "var(--dsw-radius-md)", background: "var(--dsw-alias-bg-layer-3)", marginTop: "8px" };
		const chainRungStyle = { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" };
		const chainButtonStyle = { background: "none", border: "none", cursor: "pointer", fontSize: "var(--dsw-font-xxs-12-font-size)", color: "var(--dsw-alias-label-secondary)", textDecoration: "underline" };
		const chainSaveStyle = { background: "var(--dsw-alias-state-business-primary)", border: "none", cursor: "pointer", color: "var(--dsw-alias-label-on-color)", borderRadius: "var(--dsw-radius-sm)", padding: "4px 14px", fontSize: "var(--dsw-font-xs-13-font-size)" };

		// The picker loads independently. Keep a missing or broken selection editable
		// in place, using the same three fields for routing and Taste.
		function renderSelection(modelPicker, value, onChange, t, disabled, label) {
			const { ModelPickerField, ModelPickerBoundary } = modelPicker ?? {};
			const fallback = react_jsx_runtime.jsx("div", { className: "weir-ui-actions weir-route-fields",
				children: [["provider", "tasteChainProvider"], ["model", "tasteChainModel"], ["reasoningEffort", "tasteChainEffort"]].map(([key, name]) =>
					react_jsx_runtime.jsxs("label", { className: "weir-ui-field", children: [
						t(name), react_jsx_runtime.jsx("input", { type: "text", value: value[key], disabled, onChange: event => onChange({ [key]: event.target.value }) })
					] }, key))
			});
			return ModelPickerField && ModelPickerBoundary ? react_jsx_runtime.jsx(ModelPickerBoundary, { fallback,
				children: react_jsx_runtime.jsx(ModelPickerField, { value, onChange, t, disabled, label })
			}) : fallback;
		}

		function ChainEditorField(props) {
			const { model, modelPicker, t, disabled, rows = model.CHAIN_CATEGORIES, field = "delegateCategoryChains",
				rowLabelPrefix = "chainCategory_", panelHintKey = "chainPanelHint" } = props;
			const [staged, setStaged] = react.useState(null);
			const nextId = react.useRef(0);
			const panelId = react.useId();
			const editRef = react.useRef(null);
			const panelRef = react.useRef(null);
			const open = staged !== null;
			const restoreFocus = react.useRef(false);
			react.useEffect(() => {
				if (open) panelRef.current?.focus({ preventScroll: true });
				else if (restoreFocus.current) editRef.current?.focus();
				restoreFocus.current = open;
			}, [open]);
			const parsed = model.jsonToChains(props.text);
			const problem = value => !value.provider.trim() ? (value.model.trim() ? "chainMissingProvider" : "chainMissingBoth")
				: !value.model.trim() ? "chainMissingModel" : null;
			const configured = rows.filter(row => parsed[row]?.some(value => !problem(value))).length;
			const incomplete = open && rows.some(row => staged[row].some(problem));
			const identify = value => ({ id: ++nextId.current, ...value });
			const openEditor = () => {
				if (disabled || staged) return;
				setStaged(Object.fromEntries(rows.map(row => [row, (parsed[row] ?? []).map(identify)])));
			};
			const close = () => setStaged(null);
			const apply = () => {
				if (disabled || incomplete) return;
				props.edit(field, model.chainsToJson(staged, rows));
				close();
			};
			const updateRow = (row, update) => setStaged(current => current && ({ ...current, [row]: update(current[row]) }));
			const add = row => {
				const entry = identify({ provider: "", model: "", reasoningEffort: "" });
				updateRow(row, entries => [...entries, entry]);
			};
			const button = (key, onClick, options = {}) => react_jsx_runtime.jsx("button", {
				type: "button", className: "weir-ui-button", disabled, onClick, ...options, children: t(key)
			});
			const renderRow = row => {
				const name = t(`${rowLabelPrefix}${row}`);
				const empty = staged[row].length === 0;
				const addLabel = empty ? "modelEmpty" : "chainAddRung";
				return react_jsx_runtime.jsxs("div", { className: "weir-route-row", role: "group", "aria-label": name, children: [
					react_jsx_runtime.jsxs("div", { className: "weir-route-head", children: [
						react_jsx_runtime.jsxs("div", { className: "weir-route-copy", children: [
							react_jsx_runtime.jsxs("div", { className: "weir-ui-actions", children: [
								react_jsx_runtime.jsx("strong", { children: name }),
								empty && react_jsx_runtime.jsx("span", { className: "weir-ui-caption", children: t(field === "delegateAgentChains" ? "chainCaller" : "chainSession") })
							] }),
							react_jsx_runtime.jsx("span", { className: "weir-ui-caption", children: t(`${rowLabelPrefix}${row}_desc`) })
						] }),
						react_jsx_runtime.jsxs("div", { className: "weir-ui-actions weir-route-actions", children: [
							!empty && button("chainClear", () => updateRow(row, () => []), { "data-variant": "ghost", "aria-label": `${t("chainClear")} · ${name}` }),
							button(addLabel, () => add(row), { "aria-label": `${t(addLabel)} · ${name}` })
						] })
					] }),
					staged[row].map(({ id, ...value }, index) => {
						const priority = index === 0 ? t("chainPrimary") : t("chainFallback", { n: index });
						const label = `${name} · ${priority}`;
						const error = problem(value);
						const change = patch => updateRow(row, entries => entries.map(entry => entry.id === id ? { ...entry, ...patch } : entry));
						const remove = () => updateRow(row, entries => entries.filter(entry => entry.id !== id));
						return react_jsx_runtime.jsxs("div", { className: "weir-route-rung", role: "group", "aria-label": label, children: [
							react_jsx_runtime.jsx("span", { className: "weir-route-priority", children: priority }),
							react_jsx_runtime.jsxs("div", { className: "weir-route-selection", children: [
								renderSelection(modelPicker, value, change, t, disabled, label),
								error && react_jsx_runtime.jsx("span", { role: "status", className: "weir-ui-caption weir-route-error", children: t(error) })
							] }),
							button("chainRemove", remove, { "data-variant": "ghost", "aria-label": `${t("chainRemove")} · ${label}` })
						] }, id);
					})
				] }, row);
			};
			return react_jsx_runtime.jsxs("div", { className: "weir-ui-scope weir-route", children: [
				react_jsx_runtime.jsxs("div", { className: "weir-route-head", children: [
					react_jsx_runtime.jsxs("div", { className: "weir-route-copy", children: [
						react_jsx_runtime.jsxs("div", { className: "weir-ui-actions", children: [
							react_jsx_runtime.jsx("strong", { className: "weir-route-title", children: t(field) }),
							!open && react_jsx_runtime.jsx("span", { className: "weir-route-count", children: t("chainConfigured", { n: configured, total: rows.length }) })
						] }),
						react_jsx_runtime.jsx("span", { className: "weir-ui-caption", children: t(open ? panelHintKey : `${field}Hint`) })
					] }),
					react_jsx_runtime.jsxs("div", { className: "weir-ui-actions weir-route-actions", children: [
						props.overridden && react_jsx_runtime.jsx(primitives.Tag, { tone: "accent", children: t("overridden") }),
						props.overridden && button("reset", () => { close(); props.onReset(); }, { "data-variant": "ghost" }),
						button("chainEdit", openEditor, { ref: editRef, disabled: disabled || open, "aria-expanded": open,
							"aria-controls": open ? panelId : undefined, "aria-label": `${t("chainEdit")} · ${t(field)}` })
					] })
				] }),
				open && react_jsx_runtime.jsxs("div", { className: "weir-route-panel", role: "group", id: panelId, ref: panelRef,
					tabIndex: -1, "aria-label": t(field), children: [
						rows.map(renderRow),
						react_jsx_runtime.jsxs("div", { className: "weir-route-head weir-route-footer", children: [
							react_jsx_runtime.jsx("span", { className: "weir-ui-caption", children: t("chainDraftHint") }),
							react_jsx_runtime.jsxs("div", { className: "weir-ui-actions weir-route-actions", children: [
								button("chainCancel", close, { disabled: false, "data-variant": "ghost" }),
								button("chainApply", apply, { disabled: disabled || incomplete })
							] })
						] })
					]
				})
			] });
		}

		function TasteChainEditorField({ field = "tasteSidecarChain", text, overridden, edit, onReset, t, disabled, modelPicker, parseSidecarChain, serializeSidecarChain }) {
			const [rungs, setRungs] = react.useState(null);
			const button = (label, onClick, props = {}) => react_jsx_runtime.jsx("button", {
				type: "button", disabled, style: chainButtonStyle, onClick, ...props, children: t(label)
			});
			const missing = rungs?.some(rung => !rung.provider.trim() || !rung.model.trim());
			return react_jsx_runtime.jsxs("div", { children: [
				react_jsx_runtime.jsxs("div", { style: { ...rowStyle, flexWrap: "wrap" }, children: [
					react_jsx_runtime.jsxs("div", { style: labelGroupStyle, children: [
						react_jsx_runtime.jsx("span", { style: labelStyle, children: t(field) }),
						react_jsx_runtime.jsx("span", { style: hintStyle, children: t(`${field}Hint`) })
					] }),
					react_jsx_runtime.jsxs("div", { style: controlsStyle, children: [
						button("chainEdit", () => setRungs(parseSidecarChain(text)), { "aria-expanded": rungs !== null, disabled: disabled || rungs !== null }),
						overridden ? react_jsx_runtime.jsx(primitives.Tag, { tone: "accent", children: t("overridden") }) : null,
						overridden ? button("reset", () => { setRungs(null); onReset(); }, { style: resetStyle }) : null
					] })
				] }),
				rungs === null ? null : react_jsx_runtime.jsxs("div", { style: chainPanelStyle, children: [
					...rungs.map((rung, index) => {
						const update = patch => setRungs(current => current.map((item, at) => at === index ? { ...item, ...patch } : item));
						return react_jsx_runtime.jsxs("div", { style: { ...chainRungStyle, flexWrap: "wrap" }, children: [
							renderSelection(modelPicker, rung, update, t, disabled),
							button("chainRemove", () => setRungs(current => current.filter((_, at) => at !== index)))
						] }, index);
					}),
					react_jsx_runtime.jsxs("div", { style: { display: "flex", flexWrap: "wrap", gap: "12px" }, children: [
						button("chainAddRung", () => setRungs(current => [...current, { provider: "", model: "", reasoningEffort: "" }])),
						rungs.length ? button("chainClear", () => setRungs([])) : null,
					] }),
					missing ? react_jsx_runtime.jsx("span", { role: "status", style: hintStyle, children: t("tasteChainIncomplete") }) : null,
					react_jsx_runtime.jsxs("div", { style: { display: "flex", justifyContent: "flex-end", gap: "12px" }, children: [
						button("chainCancel", () => setRungs(null), { disabled: false }),
						button("chainSave", () => { edit(field, serializeSidecarChain(rungs)); setRungs(null); }, { disabled: disabled || missing === true, style: chainSaveStyle }),
					] })
				] })
			] });
		}
		exports.TasteChainEditorField = TasteChainEditorField;
		exports.ChainEditorField = ChainEditorField;
		return module.exports;
	}
});
