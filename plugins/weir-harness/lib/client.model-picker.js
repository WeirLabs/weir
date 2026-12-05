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
		// session RPC accessor, and a React error boundary so a picker failure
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
		// The host awaits chunk exports. Resolve the UI dependency before exposing
		// the picker to either arrival path; never synchronously require a sibling
		// chunk or rely on the stylesheet preloader to have finished first. Resolve
		// on each import so a failed dependency transport can be retried.
		let picker;
		return {
			then(resolve, reject) {
				return require.async("./client.decision-ui.js").then(ui => picker ??= createPicker(ui)).then(resolve, reject);
			}
		};

		function createPicker({ Menu, MenuItem }) {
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
				const { value, onChange, getSession, t, disabled = false } = props;
				const [open, setOpen] = react.useState(false);
				const [pane, setPane] = react.useState("root");
				const triggerRef = react.useRef(null);
				const [catalog, setCatalog] = react.useState({ status: "idle", groups: [] });
				const inflightRef = react.useRef(null);
				const retriesRef = react.useRef(0);
				const timerRef = react.useRef(void 0);
				const loadCatalog = react.useCallback(() => {
					if (catalog.status === "ready" || inflightRef.current !== null) return;
					setCatalog((current) => ({ ...current, status: "loading" }));
					const session = getSession();
					if (session === undefined || session === null) {
						setCatalog({ status: "error", groups: [] });
						scheduleRetry();
						return;
					}
					inflightRef.current = session.modelCatalog().then((response) => {
						inflightRef.current = null;
						if (response.ok) {
							setCatalog({ status: "ready", groups: response.value.groups ?? [] });
							retriesRef.current = 0;
						} else {
							setCatalog({ status: "error", groups: [] });
							scheduleRetry();
						}
					}).catch(() => {
						inflightRef.current = null;
						setCatalog({ status: "error", groups: [] });
						scheduleRetry();
					});
				}, [catalog.status, getSession]);
				const scheduleRetry = react.useCallback(() => {
					if (timerRef.current !== void 0 || retriesRef.current >= 4) return;
					const delay = 2000 * 2 ** retriesRef.current;
					retriesRef.current += 1;
					timerRef.current = setTimeout(() => {
						timerRef.current = void 0;
						setCatalog((current) => current.status === "error" ? { ...current, status: "idle" } : current);
					}, delay);
				}, []);
				const retry = react.useCallback(() => {
					if (timerRef.current !== void 0) {
						clearTimeout(timerRef.current);
						timerRef.current = void 0;
					}
					retriesRef.current = 0;
					setCatalog({ status: "idle", groups: [] });
				}, []);
				// lazy load on mount and after manual retry
				react.useEffect(() => {
					loadCatalog();
				}, [loadCatalog]);
				react.useEffect(() => () => {
					if (timerRef.current !== void 0) clearTimeout(timerRef.current);
				}, []);
				const close = () => {
					setOpen(false);
					setPane("root");
				};
				const choose = selection => {
					triggerRef.current?.focus({ preventScroll: true });
					close();
					onChange(selection);
				};
				const groups = catalog.status === "ready" ? catalog.groups.filter((group) => group.models?.length > 0) : [];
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
				const label = catalog.status === "ready" ? `${modelLabel}${effortLabel ? ` · ${effortLabel}` : ""}` : catalog.status === "error" ? (provider || model ? modelLabel : t("catalogFailed")) : t("catalogLoading");
				return react_jsx_runtime.jsxs("div", { className: "weir-da-selector", children: [
					react_jsx_runtime.jsxs("button", {
						ref: triggerRef,
						type: "button",
						className: "weir-ui-picker-trigger",
						disabled,
						"aria-haspopup": "menu",
						"aria-expanded": open,
						onClick: event => {
							if (open) {
								event.currentTarget.focus({ preventScroll: true });
								close();
								return;
							}
							if (catalog.status === "error") retry();
							setOpen(true);
						},
						children: [
							react_jsx_runtime.jsx("span", { className: "weir-ui-picker-label", children: label }),
							react_jsx_runtime.jsx("svg", { className: "weir-ui-picker-chevron", "aria-hidden": true, width: 12, height: 12, viewBox: "0 0 12 12", fill: "none", children: react_jsx_runtime.jsx("path", { d: "M3 4.5L6 7.5L9 4.5", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round" }) })
						]
					}),
					open ? react_jsx_runtime.jsx(Menu, { open, anchorRef: triggerRef, onClose: close, focusKey: `${pane}:${catalog.status}`, label: pane === "effort" ? t("pickerEffort") : t("pickerModel"), modelPicker: true, children: pane === "root" ? [
						menuRow({ label: t("pickerModel"), chevron: true, onSelect: () => setPane("model") }, "model"),
						menuRow({ label: t("pickerEffort"), chevron: true, onSelect: () => setPane("effort") }, "effort")
					] : pane === "model" ? groups.flatMap((group) => [
						react_jsx_runtime.jsx("div", { className: "weir-ui-menu-heading", children: group.id }, `header:${group.id}`),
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
