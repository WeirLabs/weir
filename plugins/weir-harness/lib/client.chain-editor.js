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
		// The model picker is a sibling package-local chunk supplied by the
		// composition root as the `modelPicker` prop (same-package sync require
		// is impossible here); absent means its chunk is still in flight or its
		// load failed, which degrades each rung to a hint instead of breaking the
		// editor's other work.
		// Model-chains editor with the lane list as a PROP: the category lanes
		// are the default (no row props → the pre-generalization category
		// behaviour, byte-identical); the curated-agent lanes pass their own
		// rows, settings field, and dictionary-key stems. The chain model trio
		// (client.chain-model.js) and `t` arrive via props. Style constants are
		// verbatim copies of the settings-page constants this editor uses
		// (same-package sync require is impossible in the ModuleLoader).
		const rowStyle = { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", padding: "10px 0" };
		const labelGroupStyle = { display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 };
		const labelStyle = { fontSize: "var(--dsw-font-s-14-font-size)", fontWeight: 500, lineHeight: "var(--dsw-font-s-14-line-height)" };
		const hintStyle = { fontSize: "var(--dsw-font-xxs-12-font-size)", lineHeight: "var(--dsw-font-xxs-12-line-height)", color: "var(--dsw-alias-label-secondary)" };
		const controlsStyle = { display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 };
		const resetStyle = { background: "none", border: "none", cursor: "pointer", fontSize: "var(--dsw-font-xxs-12-font-size)", textDecoration: "underline", color: "var(--dsw-alias-label-secondary)" };
		const chainPanelStyle = { display: "flex", flexDirection: "column", gap: "12px", padding: "12px", border: "0.5px solid var(--dsw-alias-border-l2)", borderRadius: "var(--dsw-radius-md)", background: "var(--dsw-alias-bg-layer-3)", marginTop: "8px" };
		const chainCategoryStyle = { fontSize: "var(--dsw-font-xs-13-font-size)", fontWeight: 600, lineHeight: "var(--dsw-font-xs-13-line-height)" };
		const chainDescStyle = { fontSize: "var(--dsw-font-xxs-12-font-size)", lineHeight: "var(--dsw-font-xxs-12-line-height)", color: "var(--dsw-alias-label-secondary)" };
		const chainRungStyle = { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" };
		const chainButtonStyle = { background: "none", border: "none", cursor: "pointer", fontSize: "var(--dsw-font-xxs-12-font-size)", color: "var(--dsw-alias-label-secondary)", textDecoration: "underline" };
		const chainSaveStyle = { background: "var(--dsw-alias-state-business-primary)", border: "none", cursor: "pointer", color: "var(--dsw-alias-label-on-color)", borderRadius: "var(--dsw-radius-sm)", padding: "4px 14px", fontSize: "var(--dsw-font-xs-13-font-size)" };
		// DERIVED FROM lib/client.chain-model.js (chainsToJson): the same JSON
		// synthesis generalized over a lane (row) parameter so non-category
		// lanes (curated agents) serialize too — the model chunk is a frozen
		// zero-dependency chunk, so the row-parameterized form lives here.
		// Category-lane parity with the model original is pinned behaviourally
		// in test/client-chain-editor.test.js.
		function chainsToJson(rows, chains) {
			const out = {};
			for (const row of rows) {
				const rungs = (chains?.[row] ?? []).filter((rung) => rung.provider && rung.model).map((rung) => ({
					provider: rung.provider,
					model: rung.model,
					...(rung.reasoningEffort ? { reasoningEffort: rung.reasoningEffort } : {})
				}));
				if (rungs.length > 0) out[row] = rungs;
			}
			return JSON.stringify(out, null, 2);
		}
		/** Visual editor for one model-chains map: pick models per lane, JSON synthesized on save. */
		function ChainEditorField(props) {
			const model = props.model;
			const picker = props.modelPicker;
			// Lane parameterization: which lanes render, which settings field
			// the synthesized JSON is written to, and which dictionary stems
			// label the rows — the defaults are exactly the category treatment.
			const rows = props.rows ?? model.CHAIN_CATEGORIES;
			const field = props.field ?? "delegateCategoryChains";
			const rowLabelPrefix = props.rowLabelPrefix ?? "chainCategory_";
			const panelHintKey = props.panelHintKey ?? "chainPanelHint";
			const [open, setOpen] = react.useState(false);
			const [staged, setStaged] = react.useState(null);
			const openEditor = () => {
				// The model chunk's parser normalizes rungs and carries every
				// stored lane verbatim (unknown keys included); keep only this
				// editor's lanes.
				const parsed = model.jsonToChains(props.text);
				setStaged(Object.fromEntries(rows.map((row) => [row, parsed[row] ?? []])));
				setOpen(true);
			};
			const save = () => {
				props.edit(field, chainsToJson(rows, staged));
				setOpen(false);
				setStaged(null);
			};
			const cancel = () => {
				setOpen(false);
				setStaged(null);
			};
			const updateRung = (row, index, rung) => setStaged((current) => ({
				...current,
				[row]: (current?.[row] ?? []).map((entry, at) => at === index ? { ...entry, ...rung } : entry)
			}));
			const addRung = (row) => setStaged((current) => ({
				...current,
				[row]: [...(current?.[row] ?? []), { provider: "", model: "", reasoningEffort: "" }]
			}));
			const removeRung = (row, index) => setStaged((current) => ({
				...current,
				[row]: (current?.[row] ?? []).filter((entry, at) => at !== index)
			}));
			const clearRow = (row) => setStaged((current) => ({ ...current, [row]: [] }));
			return react_jsx_runtime.jsxs("div", { style: { display: "flex", flexDirection: "column", gap: "4px" }, children: [
				react_jsx_runtime.jsxs("div", { style: rowStyle, children: [
					react_jsx_runtime.jsxs("div", { style: labelGroupStyle, children: [
						react_jsx_runtime.jsx("span", { style: labelStyle, children: props.t(field) }),
						react_jsx_runtime.jsx("span", { style: hintStyle, children: props.t(`${field}Hint`) })
					] }),
					react_jsx_runtime.jsxs("div", { style: { display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "4px" }, children: [
						react_jsx_runtime.jsx("button", { type: "button", style: chainButtonStyle, disabled: props.disabled, onClick: openEditor, children: props.t("chainEdit") }),
						props.overridden ? react_jsx_runtime.jsxs("div", { style: controlsStyle, children: [
							react_jsx_runtime.jsx(primitives.Tag, { tone: "accent", children: props.t("overridden") }),
							react_jsx_runtime.jsx("button", { type: "button", style: resetStyle, onClick: props.onReset, children: props.t("reset") })
						] }) : null
					] })
				] }),
				open && staged !== null ? react_jsx_runtime.jsxs("div", { style: chainPanelStyle, children: [
					react_jsx_runtime.jsx("span", { style: hintStyle, children: props.t(panelHintKey) }),
					...rows.map((row) => {
						const rungs = staged[row] ?? [];
						return react_jsx_runtime.jsxs("div", { key: row, children: [
							react_jsx_runtime.jsxs("div", { children: [
								react_jsx_runtime.jsx("span", { style: chainCategoryStyle, children: props.t(`${rowLabelPrefix}${row}`) }),
								" ",
								react_jsx_runtime.jsx("span", { style: chainDescStyle, children: props.t(`${rowLabelPrefix}${row}_desc`) })
							] }),
							...rungs.map((rung, index) => react_jsx_runtime.jsxs("div", { style: chainRungStyle, key: index, children: [
								picker === void 0 || picker === null ? react_jsx_runtime.jsx("span", { style: hintStyle, children: props.t("pickerUnavailable") }) : react_jsx_runtime.jsx(picker.ModelPickerField, {
									value: rung,
									onChange: (selection) => updateRung(row, index, selection),
									getSession: () => props.getSession(),
									t: props.t,
									disabled: props.disabled
								}),
								react_jsx_runtime.jsx("button", { type: "button", style: chainButtonStyle, disabled: props.disabled, onClick: () => removeRung(row, index), children: props.t("chainRemove") })
							] })),
							react_jsx_runtime.jsxs("div", { style: { display: "flex", gap: "12px" }, children: [
								react_jsx_runtime.jsx("button", { type: "button", style: chainButtonStyle, disabled: props.disabled, onClick: () => addRung(row), children: `+ ${props.t("chainAddRung")}` }),
								rungs.length > 0 ? react_jsx_runtime.jsx("button", { type: "button", style: chainButtonStyle, disabled: props.disabled, onClick: () => clearRow(row), children: props.t("chainClear") }) : null
							] })
						] });
					}),
					react_jsx_runtime.jsxs("div", { style: { display: "flex", justifyContent: "flex-end", gap: "12px" }, children: [
						react_jsx_runtime.jsx("button", { type: "button", style: chainButtonStyle, onClick: cancel, children: props.t("chainCancel") }),
						react_jsx_runtime.jsx("button", { type: "button", style: chainSaveStyle, disabled: props.disabled, onClick: save, children: props.t("chainSave") })
					] })
				] }) : null
			] });
		}
		function TasteChainEditorField({ field = "tasteSidecarChain", text, overridden, edit, onReset, getSession, t, disabled, modelPicker, parseSidecarChain, serializeSidecarChain }) {
			const [rungs, setRungs] = react.useState(null);
			const { ModelPickerField, ModelPickerBoundary } = modelPicker ?? {};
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
						const fallback = react_jsx_runtime.jsx("div", { style: { display: "flex", flexWrap: "wrap", gap: "8px", minWidth: 0 },
							children: [["provider", "tasteChainProvider"], ["model", "tasteChainModel"], ["reasoningEffort", "tasteChainEffort"]].map(([key, label]) =>
								react_jsx_runtime.jsxs("label", { className: "weir-da-field", children: [
									t(label), react_jsx_runtime.jsx("input", { type: "text", value: rung[key], disabled, onChange: event => update({ [key]: event.target.value }) })
								] }, key))
						});
						return react_jsx_runtime.jsxs("div", { style: { ...chainRungStyle, flexWrap: "wrap" }, children: [
							ModelPickerField && ModelPickerBoundary ? react_jsx_runtime.jsx(ModelPickerBoundary, { fallback,
								children: react_jsx_runtime.jsx(ModelPickerField, { value: rung, onChange: update, getSession, t, disabled })
							}) : fallback,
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
