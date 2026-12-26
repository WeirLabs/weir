window.__ModuleLoader__.load({
	id: "weir-harness",
	chunk: "client.model-picker.js",
	factory: (require) => {
		let react = require("react");
		let react_jsx_runtime = require("react/jsx-runtime");
		// Reusable composer-style model picker: one trigger showing
		// "model · effort", expanding into a two-level menu (provider-grouped
		// model list / reasoning-effort list). Self-contained catalog loading
		// (lazy + backoff retries + manual retry) over the caller-provided
		// catalog reader, and a React error boundary so a picker failure
		// renders the caller's fallback instead of blanking the page.
		//
		// Package-local chunk (client-module-chunking): the picker was a
		// separate `weir-model-picker` package until it turned out to be
		// undeliverable — a bundle patch can only mount packages the profile can
		// resolve, that package was private and never published, so every
		// registry install lost it and the row failed to import. It is now one
		// more chunk of this package, pulled by the composition root through
		// `require.async` with its own arrival state, so a picker failure still
		// degrades only the surfaces that show a picker.
		// The entry supplies the shared UI after installing its stylesheet.
		return { createModelPicker };

		function createModelPicker({ Menu, MenuItem }, readCatalog) {
			// Share concurrent mounts only. A later editor must see provider changes.
			let inflight, running = 0;
			async function fetchCatalog() {
				// Retiring a picker cannot cancel the host RPC. Reserve one retry.
				if (running >= 2) throw new Error("Catalog busy");
				running++;
				try { return await readCatalog(); }
				finally { running--; }
			}
			function loadCatalog() {
				if (!inflight) {
					const round = inflight = { users: 0 };
					const deadline = new Promise((_, reject) => {
						round.timer = setTimeout(() => reject(new Error("Catalog unavailable")), 10000);
					});
					round.result = Promise.race([deadline, Promise.resolve().then(fetchCatalog)]).then(response => {
						const groups = response?.value?.groups;
						const hasId = item => typeof item?.id === "string" && item.id.trim();
						if (!response?.ok || !Array.isArray(groups) || !groups.every(group =>
							hasId(group) && Array.isArray(group.models) && group.models.every(hasId)
						)) throw new Error("Invalid model catalog");
						const available = groups.filter(group => group.models.length);
						if (!available.length && response.value.failures?.length) throw new Error("No provider responded");
						return available;
					}).finally(() => {
						clearTimeout(round.timer);
						if (inflight === round) inflight = undefined;
					});
				}
				inflight.users++;
				return inflight;
			}
			return { ModelPickerField, ModelPickerBoundary: class extends react.Component {
				state = { failed: false };
				static getDerivedStateFromError() {
					return { failed: true };
				}
				componentDidCatch(error) {
					console.error("weir-model-picker contained:", error);
				}
				render() {
					return this.state.failed ? this.props.fallback : this.props.children;
				}
			} };

			function ModelPickerField(props) {
				const { value, onChange, t, disabled = false } = props;
				const [open, setOpen] = react.useState(false);
				const [pane, setPane] = react.useState("root");
				const triggerRef = react.useRef(null);
				const [catalog, setCatalog] = react.useState({ status: "idle", groups: [] });
				const retries = react.useRef(0);
				react.useEffect(() => {
					if (catalog.status === "error" && retries.current < 4) {
						const timer = setTimeout(() => {
							retries.current++;
							setCatalog({ status: "idle", groups: [] });
						}, 2000 * 2 ** retries.current);
						return () => clearTimeout(timer);
					}
					if (catalog.status !== "idle") return;
					let active = true;
					const round = loadCatalog();
					round.result.then(groups => {
						if (active) setCatalog({ status: "ready", groups });
					}, () => {
						if (active) setCatalog({ status: "error", groups: [] });
					});
					return () => {
						active = false;
						if (--round.users === 0 && inflight === round) {
							clearTimeout(round.timer);
							inflight = undefined;
						}
					};
				}, [catalog.status]);
				const close = () => {
					setOpen(false);
					setPane("root");
				};
				const choose = selection => {
					triggerRef.current?.focus({ preventScroll: true });
					close();
					onChange(selection);
				};
				const groups = catalog.groups;
				const models = groups.flatMap((group) => group.models.map((model) => ({ group, model })));
				const provider = (value?.provider ?? "").trim();
				const model = (value?.model ?? "").trim();
				const effort = (value?.reasoningEffort ?? "").trim();
				const current = models.find((entry) => entry.group.id === provider && entry.model.id === model);
				const reasoning = current?.model.reasoning;
				const effortChoices = reasoning === undefined ? [] : [
					...(reasoning.defaultEffort === undefined ? [{ id: "", label: t("effortProviderDefault") }] : []),
					...(reasoning.efforts ?? []).map((entry) => ({ id: entry.id, label: entry.name }))
				];
				const modelLabel = current?.model.name ?? (provider || model ? `${provider}/${model}` : t("modelEmpty"));
				const effortLabel = reasoning === undefined ? "" : effortChoices.find((choice) => choice.id === effort)?.label ?? (effort || t("effortProviderDefault"));
				const menuRow = (item, key) => react_jsx_runtime.jsxs(MenuItem, {
					selected: item.checked, checked: item.checked, onSelect: item.onSelect, children: [
						react_jsx_runtime.jsx("span", { children: item.label }),
						item.checked || item.chevron ? react_jsx_runtime.jsx("span", { className: "weir-ui-menu-mark", "aria-hidden": true, children: item.checked ? "✓" : "›" }) : null
					]
				}, key);
				const canOpen = groups.length > 0;
				const pending = catalog.status === "idle" || catalog.status === "loading";
				const status = canOpen ? "" : t(pending ? "catalogLoading" : catalog.status === "error" ? "catalogFailed" : "catalogEmpty");
				const label = provider || model || canOpen ? `${modelLabel}${effortLabel ? ` · ${effortLabel}` : ""}` : status;
				return react_jsx_runtime.jsxs("div", { className: "weir-ui-picker", children: [
					react_jsx_runtime.jsxs("button", {
						ref: triggerRef,
						type: "button",
						className: "weir-ui-picker-trigger",
						"data-catalog-status": status ? catalog.status : undefined,
						disabled: disabled || pending,
						title: label,
						"aria-label": [props.label, label, status !== label && status].filter(Boolean).join(" · "),
						"aria-haspopup": canOpen ? "menu" : undefined,
						"aria-expanded": canOpen ? open : undefined,
						onClick: event => {
							if (open) {
								event.currentTarget.focus({ preventScroll: true });
								close();
								return;
							}
							if (!canOpen) {
								retries.current = 0;
								setCatalog({ status: "idle", groups: [] });
								return;
							}
							setOpen(true);
						},
						children: [
							react_jsx_runtime.jsx("span", { className: "weir-ui-picker-label", "aria-live": "polite", children: label }),
							canOpen ? react_jsx_runtime.jsx("svg", { className: "weir-ui-picker-chevron", "aria-hidden": true, width: 12, height: 12, viewBox: "0 0 12 12", fill: "none", children: react_jsx_runtime.jsx("path", { d: "M3 4.5L6 7.5L9 4.5", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round" }) })
								: label !== status && react_jsx_runtime.jsx("span", { className: "weir-ui-caption", role: "status", children: status })
						]
					}),
					open ? react_jsx_runtime.jsx(Menu, { open, anchorRef: triggerRef, onClose: close, focusKey: `${pane}:${catalog.status}`, label: pane === "effort" ? t("pickerEffort") : t("pickerModel"), modelPicker: true, children: pane === "root" ? [
						menuRow({ label: t("pickerModel"), chevron: true, onSelect: () => setPane("model") }, "model"),
						effortChoices.length > 0 && menuRow({ label: t("pickerEffort"), chevron: true, onSelect: () => setPane("effort") }, "effort")
					] : pane === "model" ? groups.flatMap((group) => [
						react_jsx_runtime.jsx("div", { className: "weir-ui-menu-heading", children: group.name ?? group.id }, `header:${group.id}`),
						...group.models.map((entry) => menuRow({
							label: entry.name ?? entry.id,
							checked: provider === group.id && model === entry.id,
							onSelect: () => choose({ provider: group.id, model: entry.id, reasoningEffort: entry.reasoning?.defaultEffort ?? "" })
						}, `model:${group.id}/${entry.id}`))
					]) : effortChoices.map((choice) => menuRow({
						label: choice.label,
						checked: choice.id === "" ? !effort : effort === choice.id,
						onSelect: () => choose({ provider, model, reasoningEffort: choice.id })
					}, `effort:${choice.id}`)) }) : null
				] });
			}
		}
	}
});
