window.__ModuleLoader__.load({
	id: "weir-harness",
	chunk: "client.blackboard-panel.js",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let react_jsx_runtime = require("react/jsx-runtime");
		// ---- Session blackboard panel (slice 2, tasks 2.3/2.4) ----
		// The right-sidebar board surface: the entry list grouped by entryType
		// with search + type filter, on-demand detail reads, and the full
		// arbitrated edit flow (apply → write/remove — never a bypass). The
		// write-token countdown runs while the authority is held; a contended
		// apply shows the holder and offers the client-side watch (poll apply
		// until the key frees, then notify in-panel). There is no server push
		// in this slice: the listing polls on an interval (paused while the
		// page is hidden); updatedAt and lineage changes drive detail staleness. Every list and
		// flow decision comes from the pure model chunk; this tree only paints
		// state. All hooks run before any derived work — no early returns.
		const ACCENT = "var(--dsw-alias-state-business-primary)";
		const ACCENT_HOVER = "var(--dsw-alias-button-info-hover)";
		const SUCCESS = "var(--dsw-alias-state-success-primary)";
		const WARN = "var(--dsw-alias-state-warn-primary)";
		const WARN_TEXT = "var(--dsw-alias-state-warn-label)";
		const DANGER = "var(--dsw-alias-state-error-primary)";
		const LABEL1 = "var(--dsw-alias-label-primary)";
		const LABEL2 = "var(--dsw-alias-label-secondary)";
		const MUTED = "var(--dsw-alias-label-tertiary)";
		const BORDER = "var(--dsw-alias-border-l2)";
		const BORDER_STRONG = "var(--dsw-alias-border-l3)";
		const HOVER_BG = "var(--dsw-alias-interactive-bg-hover)";
		const SKELETON = "var(--dsw-alias-bg-skeleton)";
		const CARD_BG = "var(--dsw-alias-bg-base)";
		const TRANSITION = "background-color 120ms ease, color 120ms ease, border-color 120ms ease";
		/** Soft tinted background (worktree-view recipe). */
		const tint = (color, percent) => `color-mix(in srgb, ${color} ${percent}%, transparent)`;
		// entryType → hue family: knowledge kinds read at a glance; unknown
		// types fall back to the neutral label hue.
		const TYPE_HUES = {
			map: "var(--dsw-alias-state-business-primary)",
			contract: SUCCESS,
			deadend: DANGER,
			wiring: WARN_TEXT,
			recipe: "var(--dsw-alias-label-deep-diving)",
			why: ACCENT,
		};
		const paint = (event, styles) => {
			const el = event?.currentTarget;
			if (el && el.style) Object.assign(el.style, styles);
		};
		// Focus ring follows focus-visible semantics: keyboard navigation paints
		// the outline, pointer interaction never does (a clicked button must not
		// keep a persistent highlight). Modality is tracked once per window.
		let keyboardModality = false;
		if (typeof window !== "undefined" && typeof window.addEventListener === "function" && !window.__weirBlackboardModality) {
			window.__weirBlackboardModality = true;
			window.addEventListener("keydown", (event) => { if (event.key === "Tab") keyboardModality = true; }, true);
			window.addEventListener("pointerdown", () => { keyboardModality = false; }, true);
		}
		const ring = {
			onFocus: (event) => { if (keyboardModality) paint(event, { outline: "2px solid var(--dsw-alias-state-business-primary)", outlineOffset: "1px" }); },
			onBlur: (event) => paint(event, { outline: "none", outlineOffset: "" }),
		};
		const hover = (over, out) => ({
			onMouseEnter: (event) => paint(event, { background: over }),
			onMouseLeave: (event) => paint(event, { background: out }),
		});
		const S = {
			frame: {
				display: "flex",
				flexDirection: "column",
				gap: "2px",
				height: "100%",
				minHeight: 0,
				boxSizing: "border-box",
				padding: "12px",
				fontSize: "var(--dsw-font-xxs-12-font-size)",
				color: LABEL1
			},
			header: {
				row: {
					display: "flex",
					gap: "6px",
					alignItems: "center",
					marginBottom: "8px",
					paddingBottom: "8px",
					borderBottom: "0.5px solid var(--dsw-alias-border-l1)",
					flex: "none"
				},
				title: { fontSize: "var(--dsw-font-xxs-12-font-size)", lineHeight: "var(--dsw-font-xxs-12-line-height)", fontWeight: 600, flex: "none" },
				summary: { fontSize: "var(--dsw-font-xxxs-11-font-size)", lineHeight: "var(--dsw-font-xxxs-11-line-height)", color: MUTED, whiteSpace: "nowrap", flex: "none", marginLeft: "2px" },
				spacer: { flex: "1 1 auto" },
				iconButton: {
					width: "22px",
					height: "22px",
					display: "inline-flex",
					alignItems: "center",
					justifyContent: "center",
					flex: "none",
					padding: 0,
					cursor: "pointer",
					background: "none",
					border: "none",
					borderRadius: "var(--dsw-radius-sm)",
					color: MUTED,
					transition: TRANSITION
				}
			},
			search: {
				wrap: { position: "relative", flex: "none", display: "flex", alignItems: "center", margin: "2px 0" },
				icon: { position: "absolute", left: "7px", display: "inline-flex", color: MUTED, pointerEvents: "none" },
				input: {
					width: "100%",
					boxSizing: "border-box",
					fontSize: "var(--dsw-font-xxs-12-font-size)",
					lineHeight: "16px",
					padding: "3px 8px 3px 24px",
					background: CARD_BG,
					border: `0.5px solid ${BORDER}`,
					borderRadius: "var(--dsw-radius-sm)",
					color: LABEL1,
					transition: TRANSITION
				}
			},
			chips: {
				row: { display: "flex", gap: "4px", alignItems: "center", flexWrap: "wrap", margin: "2px 0 4px", flex: "none" },
				chip: (active, hue) => ({
					fontSize: "var(--dsw-font-xxxs-11-font-size)",
					lineHeight: "14px",
					fontWeight: active ? 600 : 500,
					padding: "2px 8px",
					cursor: "pointer",
					border: `1px solid ${active ? (hue ?? ACCENT) : BORDER}`,
					borderRadius: "var(--dsw-radius-xl)",
					background: active ? tint(hue ?? ACCENT, 12) : "none",
					color: active ? (hue ?? ACCENT) : LABEL2,
					transition: TRANSITION
				})
			},
			list: {
				scroll: { flex: "1 1 auto", minHeight: 0, overflowY: "auto" },
				group: { marginBottom: "4px" },
				groupTitle: {
					position: "sticky",
					top: 0,
					zIndex: 1,
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					gap: "6px",
					fontSize: "var(--dsw-font-xxxs-11-font-size)",
					lineHeight: "var(--dsw-font-xxxs-11-line-height)",
					fontWeight: 600,
					color: LABEL2,
					padding: "3px 2px",
					margin: "6px 0 2px",
					background: "var(--dsw-alias-bg-layer-1)"
				},
				count: {
					fontSize: "var(--dsw-font-xxxs-11-font-size)",
					lineHeight: "var(--dsw-font-xxxs-11-line-height)",
					fontWeight: 600,
					color: MUTED,
					background: HOVER_BG,
					borderRadius: "var(--dsw-radius-xl)",
					padding: "0 6px",
					minWidth: "16px",
					textAlign: "center",
					flex: "none"
				},
				parentNote: {
					fontSize: "var(--dsw-font-xxxs-11-font-size)",
					lineHeight: "var(--dsw-font-xxxs-11-line-height)",
					color: MUTED,
					flex: "none",
					padding: "0 2px 4px"
				}
			},
			row: {
				base: {
					display: "flex",
					alignItems: "flex-start",
					gap: "8px",
					padding: "4px 6px",
					borderRadius: "var(--dsw-radius-sm)",
					cursor: "pointer",
					transition: TRANSITION
				},
				superseded: { color: LABEL2 },
				text: { display: "flex", flexDirection: "column", gap: "1px", minWidth: 0, flex: 1 },
				nameLine: { display: "flex", gap: "6px", alignItems: "center", minWidth: 0, flexWrap: "wrap" },
				name: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: 500 },
				desc: {
					fontSize: "var(--dsw-font-xxxs-11-font-size)",
					lineHeight: "var(--dsw-font-xxxs-11-line-height)",
					color: MUTED,
					overflow: "hidden",
					textOverflow: "ellipsis",
					whiteSpace: "nowrap"
				},
				meta: { fontSize: "var(--dsw-font-xxxs-11-font-size)", lineHeight: "var(--dsw-font-xxxs-11-line-height)", color: MUTED, flex: "none", marginTop: "1px" }
			},
			tag: {
				base: {
					fontSize: "var(--dsw-font-xxxs-11-font-size)",
					lineHeight: "var(--dsw-font-xxxs-11-line-height)",
					fontWeight: 600,
					padding: "0 5px",
					borderRadius: "var(--dsw-radius-sm)",
					border: "1px solid transparent",
					flex: "none",
					whiteSpace: "nowrap"
				},
				type: (entryType) => {
					const hue = TYPE_HUES[entryType] ?? MUTED;
					return { color: hue, border: `1px solid ${hue}`, background: tint(hue, 10) };
				},
				warn: { color: WARN_TEXT, border: `1px solid ${WARN}`, background: tint(WARN, 12) },
				neutral: { color: MUTED, border: `0.5px solid ${BORDER_STRONG}`, background: "none" },
				promoted: { color: SUCCESS, border: `1px solid ${SUCCESS}`, background: tint(SUCCESS, 10) }
			},
			detail: {
				block: { margin: "4px 0" },
				label: { fontSize: "var(--dsw-font-xxxs-11-font-size)", lineHeight: "var(--dsw-font-xxxs-11-line-height)", fontWeight: 600, color: LABEL2, padding: "0 2px 2px" },
				text: { fontSize: "var(--dsw-font-xxs-12-font-size)", lineHeight: "var(--dsw-font-xxs-12-line-height)", color: LABEL1, padding: "0 2px", whiteSpace: "pre-wrap", wordBreak: "break-word" },
				content: {
					margin: 0,
					padding: "8px 10px",
					fontSize: "var(--dsw-font-xxs-12-font-size)",
					lineHeight: "16px",
					whiteSpace: "pre-wrap",
					wordBreak: "break-word",
					maxHeight: "320px",
					overflow: "auto",
					border: `0.5px solid ${BORDER}`,
					borderRadius: "var(--dsw-radius-md)",
					background: "var(--dsw-alias-bg-layer-3)"
				},
				actions: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap", marginTop: "8px" },
				links: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" },
				link: { color: ACCENT, textDecoration: "underline", background: "none", border: 0, padding: "0 2px", font: "inherit", cursor: "pointer", overflowWrap: "anywhere", maxWidth: "100%" },
				banner: {
					display: "flex",
					gap: "6px",
					alignItems: "center",
					flexWrap: "wrap",
					fontSize: "var(--dsw-font-xxxs-11-font-size)",
					lineHeight: "16px",
					padding: "6px 8px",
					margin: "6px 0",
					borderRadius: "var(--dsw-radius-md)",
					border: `1px solid ${WARN}`,
					background: tint(WARN, 10),
					color: WARN_TEXT
				}
			},
			form: {
				box: { display: "flex", flexDirection: "column", gap: "6px", flex: "1 1 auto", minHeight: 0, overflowY: "auto" },
				input: {
					width: "100%",
					boxSizing: "border-box",
					fontSize: "var(--dsw-font-xxs-12-font-size)",
					lineHeight: "16px",
					padding: "4px 8px",
					background: CARD_BG,
					border: `0.5px solid ${BORDER}`,
					borderRadius: "var(--dsw-radius-sm)",
					color: LABEL1,
					transition: TRANSITION
				},
				area: {
					width: "100%",
					boxSizing: "border-box",
					fontSize: "var(--dsw-font-xxs-12-font-size)",
					lineHeight: "16px",
					padding: "4px 8px",
					background: CARD_BG,
					border: `0.5px solid ${BORDER}`,
					borderRadius: "var(--dsw-radius-sm)",
					color: LABEL1,
					minHeight: "96px",
					resize: "vertical",
					fontFamily: "inherit",
					transition: TRANSITION
				},
				select: {
					fontSize: "var(--dsw-font-xxs-12-font-size)",
					lineHeight: "16px",
					padding: "3px 6px",
					background: CARD_BG,
					border: `0.5px solid ${BORDER}`,
					borderRadius: "var(--dsw-radius-sm)",
					color: LABEL1,
					transition: TRANSITION
				},
				error: { fontSize: "var(--dsw-font-xxxs-11-font-size)", lineHeight: "var(--dsw-font-xxxs-11-line-height)", color: WARN_TEXT },
				actions: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap", flex: "none", marginTop: "2px" }
			},
			button: {
				primary: {
					fontSize: "var(--dsw-font-xxs-12-font-size)",
					lineHeight: "var(--dsw-font-xxs-12-line-height)",
					fontWeight: 600,
					padding: "3px 10px",
					cursor: "pointer",
					border: "none",
					borderRadius: "var(--dsw-radius-sm)",
					background: ACCENT,
					color: "var(--dsw-alias-bg-base)",
					transition: TRANSITION
				},
				ghost: {
					fontSize: "var(--dsw-font-xxs-12-font-size)",
					lineHeight: "16px",
					fontWeight: 500,
					padding: "3px 10px",
					cursor: "pointer",
					background: "none",
					border: `0.5px solid ${BORDER}`,
					borderRadius: "var(--dsw-radius-sm)",
					color: LABEL2,
					transition: TRANSITION
				},
				dangerGhost: {
					fontSize: "var(--dsw-font-xxs-12-font-size)",
					lineHeight: "16px",
					fontWeight: 500,
					padding: "3px 10px",
					cursor: "pointer",
					background: "none",
					border: `1px solid ${DANGER}`,
					borderRadius: "var(--dsw-radius-sm)",
					color: DANGER,
					transition: TRANSITION
				},
				disabled: { opacity: 0.5, cursor: "not-allowed" }
			},
			footer: {
				bar: {
					borderTop: `0.5px solid ${BORDER}`,
					marginTop: "8px",
					paddingTop: "8px",
					display: "flex",
					flex: "none",
					gap: "6px",
					alignItems: "center",
					flexWrap: "wrap"
				},
				chip: (hue) => ({
					fontSize: "var(--dsw-font-xxxs-11-font-size)",
					lineHeight: "16px",
					fontWeight: 600,
					padding: "1px 7px",
					borderRadius: "var(--dsw-radius-sm)",
					color: hue,
					background: tint(hue, 12),
					border: `1px solid ${hue}`,
					flex: "none",
					display: "inline-flex",
					gap: "4px",
					alignItems: "center"
				}),
				text: { fontSize: "var(--dsw-font-xxxs-11-font-size)", lineHeight: "var(--dsw-font-xxxs-11-line-height)", color: LABEL2, minWidth: 0 }
			},
			state: {
				wrap: {
					display: "flex",
					flexDirection: "column",
					alignItems: "center",
					textAlign: "center",
					gap: "6px",
					padding: "26px 16px",
					color: LABEL2,
					flex: "none"
				},
				icon: (hue) => ({
					width: "34px",
					height: "34px",
					borderRadius: "50%",
					display: "grid",
					placeItems: "center",
					color: hue,
					background: tint(hue, 10),
					flex: "none"
				}),
				title: { fontSize: "var(--dsw-font-xxs-12-font-size)", lineHeight: "var(--dsw-font-xxs-12-line-height)", fontWeight: 600, color: LABEL1 },
				desc: { fontSize: "var(--dsw-font-xxxs-11-font-size)", lineHeight: "var(--dsw-font-xxxs-11-line-height)", color: MUTED, maxWidth: "280px" },
				skeleton: { display: "flex", flexDirection: "column", gap: "8px" },
				skeletonRow: { display: "flex", alignItems: "center", gap: "8px", padding: "4px 6px" },
				bone: (width, height) => ({ width, height, borderRadius: "var(--dsw-radius-sm)", background: SKELETON, flex: "none" }),
				srOnly: {
					position: "absolute",
					width: "1px",
					height: "1px",
					padding: 0,
					margin: "-1px",
					overflow: "hidden",
					clip: "rect(0 0 0 0)",
					whiteSpace: "nowrap",
					border: 0
				}
			}
		};
		const ICON_PATHS = {
			search: [["circle", { cx: 7, cy: 7, r: 4.6 }], ["path", { d: "M10.6 10.6L14 14" }]],
			x: [["path", { d: "M4 4l8 8M12 4l-8 8" }]],
			back: [["path", { d: "M9.5 3.5L5 8l4.5 4.5" }], ["path", { d: "M5 8h9" }]],
			plus: [["path", { d: "M8 3v10M3 8h10" }]],
			refresh: [["path", { d: "M13.5 8a5.5 5.5 0 1 1-1.61-3.89" }], ["path", { d: "M13.7 2.2v2.4h-2.4" }]],
			clock: [["circle", { cx: 8, cy: 8, r: 5.6 }], ["path", { d: "M8 4.8V8l2.2 1.4" }]],
			bell: [["path", { d: "M8 2.4a3.6 3.6 0 0 0-3.6 3.6v2.4L3 10.4h10l-1.4-2V6A3.6 3.6 0 0 0 8 2.4z" }], ["path", { d: "M6.8 12.4a1.2 1.2 0 0 0 2.4 0" }]],
			trash: [["path", { d: "M3 4.4h10" }], ["path", { d: "M6.4 4.4V2.8h3.2v1.6" }], ["path", { d: "M4.4 4.4l.6 8.4h6l.6-8.4" }]],
			warn: [
				["path", { d: "M8 2.6l6 10.4H2l6-10.4z" }],
				["path", { d: "M8 6.6v3.2" }],
				["circle", { cx: 8, cy: 11.4, r: 0.7, fill: "currentColor", stroke: "none" }]
			],
			info: [
				["circle", { cx: 8, cy: 8, r: 5.6 }],
				["path", { d: "M8 7.4v3.4" }],
				["circle", { cx: 8, cy: 5.2, r: 0.7, fill: "currentColor", stroke: "none" }]
			],
			board: [
				["rect", { x: 2.2, y: 2.2, width: 4.8, height: 4.8, rx: 1, fill: "currentColor", stroke: "none" }],
				["rect", { x: 9, y: 2.2, width: 4.8, height: 4.8, rx: 1, fill: "currentColor", stroke: "none", opacity: 0.55 }],
				["rect", { x: 2.2, y: 9, width: 4.8, height: 4.8, rx: 1, fill: "currentColor", stroke: "none", opacity: 0.55 }],
				["rect", { x: 9, y: 9, width: 4.8, height: 4.8, rx: 1, fill: "currentColor", stroke: "none" }]
			],
			promote: [
				["path", { d: "M8 10.4V3.6" }],
				["path", { d: "M4.6 6.4L8 3l3.4 3.4" }],
				["path", { d: "M3 13.2h10" }]
			]
		};
		/** @param {{ name: string, size?: number }} props */
		function Icon(props) {
			const size = props.size ?? 12;
			return react_jsx_runtime.jsx("svg", {
				viewBox: "0 0 16 16",
				width: size,
				height: size,
				"aria-hidden": "true",
				focusable: "false",
				fill: "none",
				stroke: "currentColor",
				strokeWidth: 1.4,
				strokeLinecap: "round",
				strokeLinejoin: "round",
				style: { flex: "none", display: "block" },
				children: (ICON_PATHS[props.name] ?? []).map(([tag, attrs], index) => react_jsx_runtime.jsx(tag, attrs, index))
			});
		}
		/** Full empty/error state: icon disc + title + optional description. Hook-free. */
		function StatePanel(props) {
			const hue = props.color ?? MUTED;
			return react_jsx_runtime.jsxs("div", {
				style: S.state.wrap, role: "status",
				children: [
					react_jsx_runtime.jsx("span", { style: S.state.icon(hue), children: react_jsx_runtime.jsx(Icon, { name: props.icon ?? "info", size: 17 }) }),
					react_jsx_runtime.jsx("div", { style: S.state.title, children: props.title }),
					props.description ? react_jsx_runtime.jsx("div", { style: S.state.desc, children: props.description }) : null,
					props.action ?? null
				]
			});
		}
		// The gateway has no cancellation acknowledgement. Keep physical slots until
		// settlement, even across remounts. Only live observers retain callbacks.
		const carriers = new WeakMap();
		function flightsFor(call) {
			if (!carriers.has(call)) carriers.set(call, { reads: new Map(), writes: new Map(), panels: new Map() });
			return carriers.get(call);
		}
		function observe(view, id, run, publish, { fresh, grant, shared } = {}) {
			if (!view.active) return;
			const flights = view.flights.reads;
			let flight = flights.get(id);
			// Only a live subscriber can keep this list round open for joins.
			const join = shared && flight && !flight.invalidated &&
				Array.from(flight.listeners.values()).some(listener => !listener.stale);
			const waiting = !!flight && !join;
			if (!flight) {
				if (flights.size >= 32) return publish(null);
				flight = { listeners: new Map(), owner: grant ? view : null, key: grant };
				flights.set(id, flight);
				const finish = result => {
					flights.delete(id);
					for (const listener of flight.listeners.values()) {
						clearTimeout(listener.timer);
						if (listener.stale || flight.invalidated) listener.retry();
							else listener.publish(result);
					}
				};
				try { Promise.resolve(run()).then(finish, () => finish(null)); }
				catch { queueMicrotask(() => finish(null)); }
			} else if (grant && flight.owner !== view) {
				// Never transfer a grant from a previous visibility epoch.
				return publish(null);
			}
			const previous = flight.listeners.get(view);
			if (previous && !grant && !fresh) return;
			const retry = () => observe(view, id, run, publish, { shared });
			const listener = previous ?? {};
			// A manual action supersedes a watch. Reopened or invalidated reads
			// instead wait for the old slot to drain before one fresh read.
			listener.stale = waiting && !grant;
			listener.publish = publish;
			listener.retry = retry;
			if (!previous) listener.timer = setTimeout(() => {
				if (grant) {
					flight.owner = null;
					flight.listeners.delete(view);
				} else listener.stale = true;
				listener.publish(null);
			}, 10000);
			flight.listeners.set(view, listener);
		}
		function BlackboardPanel(props) {
			const model = props.model;
			// Echo-guard like the Badge: an unregistered dictionary entry surfaces
			// the in-code fallback, never the raw key. The host locale's second
			// parameter is an interpolation VARS object, never a fallback string —
			// templates interpolate at the call site with .replace.
			const t = (key, fallback) => {
				const value = typeof props.t === "function" ? props.t(key) : undefined;
				return typeof value === "string" && value !== key ? value : fallback;
			};
			const typeLabel = (entryType) => t(`blackboard.type.${entryType}`, entryType);
			const pollMs = Number.isFinite(props.pollMs) ? props.pollMs : 10000;
			const watchMs = Number.isFinite(props.watchMs) ? props.watchMs : 5000;
			const [board, setBoard] = react.useState(null);
			const [route, setRoute] = react.useState({ name: "list" });
			const [detail, setDetail] = react.useState(null);
			const [editor, setEditor] = react.useState(null);
			const [held, setHeld] = react.useState(null);
			const [watch, setWatch] = react.useState(null);
			const [contention, setContention] = react.useState(null);
			const [confirmDelete, setConfirmDelete] = react.useState(null);
			const [notice, setNotice] = react.useState(null);
			const [nowMs, setNowMs] = react.useState(() => Date.now());
			const [visibility, setVisibility] = react.useState(() => ({ shown: typeof document === "undefined" || document.visibilityState !== "hidden" }));
			const visible = visibility.shown;
			const [typeFilter, setTypeFilter] = react.useState("");
			const [query, setQuery] = react.useState("");
			const [promoting, setPromoting] = react.useState(false);
			const { callBoard, sessionId } = props;
			const owner = react.useMemo(() => ({ flights: flightsFor(callBoard) }), [callBoard, sessionId]);
			const [binding, bind] = react.useState(null);
			const boardSessionId = binding?.owner === owner ? binding.id : null;
			const channel = binding?.owner === owner ? binding.channel : null;
			const view = react.useMemo(() => ({ flights: owner.flights, deliveries: new Set() }), [owner, visibility]);
			const watchRef = react.useRef(null);
			watchRef.current = watch;
			const resolve = () => observe(view, JSON.stringify([sessionId, "resolve"]),
				() => model.resolveBoardSession(callBoard, sessionId), result => {
					if (!result) return setBoard({ kind: "failed" });
					const id = result.ok ? result.sessionId : sessionId;
					bind({ owner, id, channel: model.createBlackboardChannel(callBoard, id) });
				});
			const refreshList = () => {
				if (!channel) return resolve();
				observe(view, JSON.stringify([boardSessionId, "list"]), async () => {
					const reconcile = [];
					for (const [id, item] of owner.flights.writes) {
						if (item.boardSessionId === boardSessionId && item.uncertain && item.key !== null) reconcile.push([id, item]);
					}
					return { result: await channel.list(), reconcile };
				}, response => {
					const { result, reconcile = [] } = response ?? {};
					const next = model.listOutcomeOf(result);
					if (next.kind === "ok") {
						for (const [id, record] of reconcile) {
							if (owner.flights.writes.get(id) !== record) continue;
							owner.flights.writes.delete(id);
						}
					}
					setBoard(current => next.kind === "failed" && current?.kind === "ok"
						? { ...current, stale: true } : next);
				}, { shared: true });
			};
			const loadDetail = (key, fresh = false) => {
				if (!channel || !view.active) return;
				view.detail = key;
				setDetail({ key, phase: "loading", entry: board?.rows?.find(row => row.key === key) });
				observe(view, JSON.stringify([boardSessionId, "read", key]), () => channel.read([key]), result => {
					if (view.detail !== key) return;
					const outcome = model.readOutcomeOf(result, [key]);
					if (outcome.kind !== "ok") return setDetail({ key, phase: "failed", message: outcome.message });
					const entry = outcome.entries.find(candidate => candidate.key === key);
					setDetail(entry ? { key, phase: "ok", entry } : { key, phase: "gone" });
				}, { fresh });
			};
			const openDetail = key => {
				cancelIntent();
				setRoute({ name: "detail", key });
				loadDetail(key, true);
			};
			const layout = react.useLayoutEffect ?? react.useEffect;
			layout(() => {
				bind(null); setBoard(null);
				setRoute({ name: "list" });
				setDetail(null); setEditor(null); setHeld(null); setWatch(null);
				setContention(null); setConfirmDelete(null); setNotice(null);
				setTypeFilter(""); setQuery(""); setPromoting(false);
			}, [owner]);
			layout(() => {
				const stop = () => {
					view.active = false;
					for (const delivery of view.deliveries) {
						clearTimeout(delivery.timer);
						delivery.accept = null;
					}
					view.deliveries.clear();
					for (const flight of view.flights.reads.values()) {
						clearTimeout(flight.listeners.get(view)?.timer);
						flight.listeners.delete(view);
						if (flight.owner === view) flight.owner = null;
					}
				};
				const onVisibility = () => {
					const shown = document.visibilityState !== "hidden";
					if (!shown) {
						for (const delivery of view.deliveries) delivery.waiting();
						stop();
						setWatch(null); setConfirmDelete(null);
						setEditor(current => current?.phase === "applying" ? (current.draft ? { ...current, phase: "editing" } : null) : current);
						if (view.opening) setRoute({ name: "detail", key: view.opening });
					}
					setNowMs(Date.now());
					setVisibility({ shown });
				};
				view.active = visible;
				if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
				return () => {
					stop();
					if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
				};
			}, [view]);
			react.useEffect(() => {
				if (!visible) return;
				const { panels } = owner.flights;
				const refresh = refreshList;
				if (!panels.has(boardSessionId)) panels.set(boardSessionId, new Set());
				panels.get(boardSessionId).add(refresh);
				refreshList();
				if (channel && route.name === "detail" && detail?.phase === "loading") loadDetail(route.key);
				return () => {
					const current = panels.get(boardSessionId);
					current.delete(refresh);
					if (!current.size) panels.delete(boardSessionId);
				};
			}, [view, channel]);
			react.useEffect(() => {
				if (!visible || !(pollMs > 0) || !channel) return;
				const timer = setInterval(refreshList, pollMs);
				return () => clearInterval(timer);
			}, [view, pollMs, channel]);
			const cancelIntent = (keepKey = null) => {
				for (const flight of view.flights.reads.values()) {
					if (flight.owner !== view || flight.key === keepKey) continue;
					clearTimeout(flight.listeners.get(view)?.timer);
					flight.listeners.delete(view);
					flight.owner = null;
				}
				view.intent = null;
				view.target = {};
				view.opening = null;
				watchRef.current = null;
				setWatch(null);
				setContention(null);
				setConfirmDelete(null);
				setHeld(null);
				setNotice(null);
			};
			const acquire = (key, accept, polling = false) => {
				if (!channel || !view.active) return;
				if (polling && view.intent) return;
				if (!polling) cancelIntent(key);
				if (blocked(key)) return accept({ kind: "failed", message: pending });
				if (!polling && watch?.phase === "released" && held?.key === key && held.expiresAt > Date.now()) {
					setHeld(held);
					return accept({ kind: "acquired", expiresAt: held.expiresAt });
				}
				const intent = view.intent = {};
				observe(view, JSON.stringify([boardSessionId, "apply", key]), () => channel.apply(key), result => {
					if (view.intent !== intent) return;
					view.intent = null;
					const outcome = result ? model.applyOutcomeOf(result) : { kind: "failed", message: unknown };
					if (outcome.kind === "acquired") {
						const now = Date.now();
						if (!outcome.token || outcome.expiresAt <= now) return accept({ kind: "failed", message: t("blackboard.tokenExpiredShort", "write authority expired") });
						setNowMs(now);
						setHeld({ key, expiresAt: outcome.expiresAt });
					}
					accept(outcome);
				}, { grant: key });
			};
			react.useEffect(() => {
				if (!visible || watch?.phase !== "watching" || !(watchMs > 0) || !channel) return;
				const timer = setInterval(() => {
					if (watchRef.current !== watch) return;
					acquire(watch.key, outcome => {
						const next = model.watchAfterPoll(watch, outcome);
						watchRef.current = next;
						setWatch(next);
						if (next.phase === "released") {
							setEditor(current => current && { ...current, contended: null });
							setNotice({ tone: "ok", text: t("blackboard.released", "Key free — you hold the write authority.") });
						} else if (next.phase === "failed") setNotice({ tone: "danger", text: next.message });
					}, true);
				}, watchMs);
				return () => clearInterval(timer);
			}, [view, channel, watch, watchMs]);
			// The countdown clock ticks only while an authority is held or a
			// release notice shows its expiry.
			react.useEffect(() => {
				if (!visible || held === null) return undefined;
				const timer = setInterval(() => setNowMs(Date.now()), 1000);
				return () => clearInterval(timer);
			}, [held !== null, visible]);
			// A countdown that reaches zero drops the held authority (the kernel
			// already released it) and says so — the next save would be refused.
			react.useEffect(() => {
				if (held !== null && model.tokenCountdownOf(held.expiresAt, nowMs).phase === "expired") {
					setHeld(null);
					setWatch(null); setContention(null); setConfirmDelete(null);
					setNotice({ tone: "warn", text: t("blackboard.tokenExpired", "Write authority expired — re-acquire before saving.") });
				}
			}, [nowMs, held]);
			// Poll staleness: the open detail re-reads on a content or lineage change
			// and degrades to gone when its key disappeared from the listing.
			react.useEffect(() => {
				if (board?.kind !== "ok" || board.stale || !detail || route.name !== "detail" || detail.phase === "gone") return;
				if (!board.rows.some((row) => row.key === detail.key)) {
					view.detail = null;
					cancelIntent();
					setDetail({ key: detail.key, phase: "gone" });
					return;
				}
				if (model.detailNeedsReread(detail.entry, board.rows)) loadDetail(detail.key, true);
			}, [board]);
			if (binding && binding.owner !== owner) return react_jsx_runtime.jsx("div", { role: "status", children: t("blackboard.loading", "Loading the board…") });
			// ---- edit flow (2.4): apply → write/remove, never a bypass ----
			const pending = t("blackboard.pending", "This operation is still pending.");
			const unknown = t("blackboard.unconfirmed", "Result unconfirmed. Check the current entry before acting again.");
			const writes = owner.flights.writes;
			const mutationId = key => JSON.stringify([boardSessionId, key]);
			const blocked = key => writes.has(mutationId(key));
			// Delivery is not cancellable. Never borrow a late receipt for a
			// different route, or re-run a write to recover a missing receipt.
			const deliver = (key, run, accept, write = false) => {
				if (!view.active || blocked(key)) return;
				if (writes.size >= 32) return accept({ ok: true, value: { ok: false, error: pending } });
				const id = mutationId(key);
				const record = { boardSessionId, key, write };
				writes.set(id, record);
				const target = view.target;
				const waiting = () => {
					if (view.active && key === null) setPromoting(false);
					if (view.active && target === view.target) {
						setNotice({ tone: "warn", text: unknown });
						if (key !== null) {
							setHeld(null); setConfirmDelete(null);
							setEditor(current => current?.phase === "saving" ? { ...current, phase: "editing", uncertain: key } : current);
						}
					}
				};
				record.waiting = waiting;
				record.timer = setTimeout(() => { waiting(); record.accept = null; }, 10000);
				record.accept = accept;
				view.deliveries.add(record);
				const finish = result => {
					clearTimeout(record.timer);
					view.deliveries.delete(record);
					const receipt = result?.ok === true && (
						(result.value?.ok === false && typeof result.value.error === "string") ||
						(result.value?.ok === true && (!record.write || Number.isSafeInteger(result.value.revision)))
					);
					if (receipt) writes.delete(id);
					else {
						record.uncertain = true;
						waiting();
					}
					if (view.active && key === null) setPromoting(false);
					if (view.active && target === view.target && receipt) record.accept?.(result);
					delete record.accept;
					delete record.waiting;
					delete record.timer;
					// Invalidate once per delivery, not once per observing panel.
					const list = owner.flights.reads.get(JSON.stringify([boardSessionId, "list"]));
					if (list) list.invalidated = true;
					for (const refresh of owner.flights.panels.get(boardSessionId) ?? []) refresh();
				};
				try { Promise.resolve(run()).then(finish, () => finish(null)); }
				catch { finish(null); }
			};
			const startCreate = () => {
				cancelIntent();
				setNotice(null);
				setEditor({ mode: "create", draft: model.emptyEditorDraft(), phase: "editing", error: null, contended: null, showErrors: false });
				setRoute({ name: "editor", mode: "create" });
			};
			const startEdit = (entry) => {
				if (channel === null) return;
				if (entry.promoted) {
					setNotice({ tone: "warn", text: t("blackboard.promotedReadonly", "This entry is promoted and read-only.") });
					return;
				}
				setNotice(null);
				setEditor({ mode: "update", key: entry.key, draft: null, phase: "applying", error: null, contended: null, showErrors: false });
				setRoute({ name: "editor", mode: "update" });
				acquire(entry.key, (outcome) => {
					view.opening = null;
					if (outcome.kind === "acquired") {
						setEditor({ mode: "update", key: entry.key, draft: model.editorDraftFromEntry(entry), phase: "editing", error: null, contended: null, showErrors: false });
						return;
					}
					setEditor(null);
					setRoute({ name: "detail", key: entry.key });
					if (outcome.kind === "promoted") setNotice({ tone: "warn", text: t("blackboard.promotedReadonly", "This entry is promoted and read-only.") });
					else if (outcome.kind === "contended") setContention({ key: entry.key, holder: outcome.holder });
					else setNotice({ tone: "danger", text: outcome.message });
				});
				if (view.intent) view.opening = entry.key;
			};
			// ---- promotion request (3.1): the button pushes the evaluation brief into the main agent ----
			const requestPromotionNow = () => {
				if (channel === null) return;
				if (blocked(null)) return setNotice({ tone: "warn", text: unknown });
				setNotice(null);
				setPromoting(true);
				deliver(null, channel.requestPromotion, (result) => {
					setPromoting(false);
					const outcome = model.promotionOutcomeOf(result);
					if (outcome.kind === "requested") {
						setNotice({ tone: "ok", text: t("blackboard.promotionRequested", "The main agent received the promotion-evaluation request.") });
					} else {
						setNotice({ tone: "danger", text: outcome.message });
					}
				});
			};
			const reacquire = () => {
				if (channel === null) return;
				if (editor?.mode !== "update") return;
				const key = editor.key;
				setEditor({ ...editor, phase: "applying", error: null, contended: null });
				acquire(key, (outcome) => {
					if (outcome.kind === "acquired") {
						setEditor((current) => (current ? { ...current, phase: "editing", error: null, contended: null } : current));
						return;
					}
					setEditor((current) => (current
						? { ...current, phase: "editing", error: outcome.kind === "contended" ? null : outcome.message, contended: outcome.kind === "contended" ? outcome.holder : null }
						: current));
				});
			};
			const saveEditor = () => {
				if (channel === null) return;
				if (editor === null || editor.draft === null || editor.phase === "saving" || editor.phase === "applying") return;
				const errors = model.editorErrorsOf(editor.draft);
				if (Object.keys(errors).length > 0) {
					setEditor({ ...editor, showErrors: true, error: null });
					return;
				}
				const mode = editor.mode;
				const payload = model.editorWritePayload(editor.draft);
				if (blocked(payload.key) || editor.uncertain === payload.key || !view.active) return;
				if (mode === "update" && (held?.key !== payload.key || held.expiresAt <= Date.now())) return;
				const writeNow = () => {
					setEditor((current) => (current ? { ...current, phase: "saving", error: null, contended: null } : current));
					deliver(payload.key, () => channel.write(payload), (result) => {
						const outcome = model.writeOutcomeOf(result);
						if (outcome.kind === "saved") {
							// The one-shot authority is consumed by the write.
							setHeld(null);
							setWatch((current) => (current?.key === payload.key ? null : current));
							setEditor(null);
							setNotice({
								tone: "ok",
								text: mode === "create"
									? t("blackboard.created", "Entry created.")
									: t("blackboard.saved", "Saved (revision {n}).").replace("{n}", String(outcome.revision))
							});
							if (mode === "update") { setRoute({ name: "detail", key: payload.key }); loadDetail(payload.key, true); }
							else setRoute({ name: "list" });
							props.onBoardChanged?.();
							return;
						}
						setEditor((current) => (current ? { ...current, phase: "editing", error: outcome.message, contended: null } : current));
					}, true);
				};
				if (mode === "create") {
					// Create goes through the same arbitration: acquire first;
					// contention surfaces inline with the watch offer.
					setEditor({ ...editor, phase: "applying", error: null, contended: null });
					acquire(payload.key, (outcome) => {
						if (outcome.kind === "acquired") {
							writeNow();
							return;
						}
						setEditor((current) => (current
							? { ...current, phase: "editing", error: outcome.kind === "contended" ? null : outcome.message, contended: outcome.kind === "contended" ? outcome.holder : null }
							: current));
					});
					return;
				}
				writeNow();
			};
			const startDelete = (key) => {
				if (channel === null) return;
				setNotice(null);
				acquire(key, (outcome) => {
					if (outcome.kind === "acquired") {
						setConfirmDelete({ key, phase: "confirm", error: null });
						return;
					}
					setConfirmDelete(null);
					if (outcome.kind === "promoted") setNotice({ tone: "warn", text: t("blackboard.promotedReadonly", "This entry is promoted and read-only.") });
					else if (outcome.kind === "contended") setContention({ key, holder: outcome.holder });
					else setNotice({ tone: "danger", text: outcome.message });
				});
				if (view.intent) setConfirmDelete({ key, phase: "applying", error: null });
			};
			const confirmDeleteNow = () => {
				if (channel === null) return;
				if (confirmDelete?.phase !== "confirm") return;
				const key = confirmDelete.key;
				if (held?.key !== key || held.expiresAt <= Date.now() || blocked(key)) return;
				setConfirmDelete({ key, phase: "removing", error: null });
				deliver(key, () => channel.remove(key), (result) => {
					const outcome = model.removeOutcomeOf(result);
					if (outcome.kind === "removed") {
						setHeld(null);
						setWatch((current) => (current?.key === key ? null : current));
						setConfirmDelete(null);
						setDetail(null);
						setRoute({ name: "list" });
						setNotice({ tone: "ok", text: t("blackboard.deleted", "Entry deleted.") });
						props.onBoardChanged?.();
						return;
					}
					setConfirmDelete((current) => (current ? { ...current, phase: "confirm", error: outcome.message } : current));
				});
			};
			const startWatch = (key, holder) => {
				// One watch at a time keeps the footer chip unambiguous; starting a
				// new watch replaces the old one.
				setWatch(model.watchStart(key, holder));
			};
			// ---- derived presentation ----
			const rows = board?.kind === "ok" ? board.rows : [];
			const groups = model.groupEntries(model.filterEntries(rows, { type: typeFilter, query }));
			const countdown = held !== null ? model.tokenCountdownOf(held.expiresAt, nowMs) : null;
			const detailPhase = detail?.phase ?? null;
			const promotionButton = model.promotionButtonState(rows);
			const entryChip = (entryType) => react_jsx_runtime.jsx("span", { style: { ...S.tag.base, ...S.tag.type(entryType) }, children: typeLabel(entryType) });
			const promotedBadge = (promoted) => react_jsx_runtime.jsx("span", {
				style: { ...S.tag.base, ...S.tag.promoted },
				title: t("blackboard.promotedTo", "promoted → {destination}").replace("{destination}", promoted.destination) + (promoted.at > 0 ? ` · ${model.formatTimeOf(promoted.at, nowMs)}` : ""),
				children: t("blackboard.promoted", "promoted")
			}, "promoted");
			const promoteTitle = !promotionButton.enabled
				? t("blackboard.promoteDisabled", "Every entry is already promoted — nothing to evaluate.")
				: t("blackboard.promote", "Evaluate for promotion");
			const iconButton = (icon, label, onClick, disabled = false) => react_jsx_runtime.jsx("button", {
				type: "button",
				style: disabled ? { ...S.header.iconButton, ...S.button.disabled } : S.header.iconButton,
				...ring,
				...(disabled ? {} : hover(HOVER_BG, "none")),
				onClick,
				disabled,
				"aria-label": label,
				title: label,
				children: react_jsx_runtime.jsx(Icon, { name: icon, size: 13 })
			}, icon);
			const header = react_jsx_runtime.jsxs("div", { style: S.header.row, children: [
				route.name !== "list"
					? iconButton("back", t("blackboard.back", "Back"), () => {
						cancelIntent();
						setEditor(null);
						if (route.name === "editor" && editor?.mode === "update") setRoute({ name: "detail", key: editor.key });
						else setRoute({ name: "list" });
					})
					: react_jsx_runtime.jsx("span", { style: S.header.title, children: t("blackboard.title", "Blackboard") }),
				route.name === "detail" && detail !== null
					? react_jsx_runtime.jsx("span", { style: { ...S.header.title, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }, title: detail.key, children: detail.key })
					: null,
				route.name === "editor"
					? react_jsx_runtime.jsx("span", { style: { ...S.header.title, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }, children: editor?.mode === "update" ? editor.key : t("blackboard.editorNew", "New entry") })
					: null,
				route.name === "list" && board?.kind === "ok"
					? react_jsx_runtime.jsx("span", { style: S.header.summary, children: t("blackboard.entries", "{n} entries").replace("{n}", String(rows.length)) })
					: null,
				react_jsx_runtime.jsx("span", { style: S.header.spacer }),
				iconButton("plus", t("blackboard.new", "New entry"), startCreate),
				iconButton("promote", promoteTitle, requestPromotionNow, !promotionButton.enabled || promoting),
				iconButton("refresh", t("blackboard.refresh", "Refresh"), refreshList, board === null)
			] });
			const footerChips = [];
			if (held !== null && countdown !== null) {
				footerChips.push(react_jsx_runtime.jsxs("span", {
					style: S.footer.chip(countdown.phase === "held" ? ACCENT : WARN_TEXT),
					title: held.key,
					children: [
						react_jsx_runtime.jsx(Icon, { name: "clock", size: 11 }),
						countdown.phase === "held"
							? t("blackboard.tokenHeld", "write authority {time}").replace("{time}", model.formatRemainingMs(countdown.remainingMs))
							: t("blackboard.tokenExpiredShort", "write authority expired")
					]
				}, "held"));
			}
			if (watch?.phase === "watching") {
				footerChips.push(react_jsx_runtime.jsxs("span", {
					style: S.footer.chip(WARN_TEXT),
					children: [
						react_jsx_runtime.jsx(Icon, { name: "bell", size: 11 }),
						t("blackboard.watching", "watching {key}").replace("{key}", watch.key)
					]
				}, "watch"));
			}
			if (notice !== null) {
				footerChips.push(react_jsx_runtime.jsx("span", { style: S.footer.text, children: notice.text }, "notice"));
				footerChips.push(react_jsx_runtime.jsx("button", {
					type: "button",
					style: S.header.iconButton,
					...ring,
					...hover(HOVER_BG, "none"),
					onClick: () => setNotice(null),
					"aria-label": t("blackboard.dismiss", "Dismiss"),
					children: react_jsx_runtime.jsx(Icon, { name: "x", size: 11 })
				}, "notice-dismiss"));
			}
			// ---- list view ----
			const listRow = (row) => react_jsx_runtime.jsxs("div", {
				style: row.supersededBy?.length ? { ...S.row.base, ...S.row.superseded } : S.row.base,
				...ring,
				...hover(HOVER_BG, "transparent"),
				role: "button",
				tabIndex: 0,
				onClick: () => openDetail(row.key),
				onKeyDown: (event) => { if (event.key === "Enter" || event.key === " ") openDetail(row.key); },
				children: [
					react_jsx_runtime.jsxs("span", { style: S.row.text, children: [
						react_jsx_runtime.jsxs("span", { style: S.row.nameLine, children: [
							react_jsx_runtime.jsx("span", { style: S.row.name, title: row.key, children: row.key }),
							entryChip(row.entryType),
							row.promoted ? promotedBadge(row.promoted) : null,
							row.supersededBy?.length ? react_jsx_runtime.jsx("span", { style: { ...S.tag.base, ...S.tag.neutral }, children: t("blackboard.superseded", "superseded") }) : null
						] }),
						row.summary !== "" ? react_jsx_runtime.jsx("span", { style: S.row.desc, title: row.summary, children: row.summary }) : null
					] }),
					react_jsx_runtime.jsx("span", {
						style: S.row.meta,
						title: model.formatTimeOf(row.updatedAt, nowMs),
						children: t("blackboard.rowMeta", "{read} reads · {watching} watching").replace("{read}", String(row.readCount)).replace("{watching}", String(row.subscribeCount))
					})
				]
			}, row.key);
			const filterChip = (value, label) => react_jsx_runtime.jsx("button", {
				type: "button",
				style: S.chips.chip(typeFilter === value, value === "" ? undefined : TYPE_HUES[value]),
				...ring,
				onClick: () => setTypeFilter(value),
				"aria-pressed": typeFilter === value,
				children: label
			}, value === "" ? "all" : value);
			const listBody = board === null
				? react_jsx_runtime.jsxs("div", {
					role: "status",
					children: [
						react_jsx_runtime.jsxs("div", {
							style: S.state.skeleton,
							"aria-hidden": "true",
							children: [
								react_jsx_runtime.jsx("div", { style: S.state.bone("34%", "12px") }),
								...[0, 1, 2].map((index) => react_jsx_runtime.jsxs("div", {
									style: S.state.skeletonRow,
									children: [
										react_jsx_runtime.jsx("span", { style: S.state.bone("42px", "13px") }),
										react_jsx_runtime.jsx("span", { style: S.state.bone(`${62 - index * 9}%`, "10px") })
									]
								}, index))
							]
						}),
						react_jsx_runtime.jsx("span", { style: S.state.srOnly, children: t("blackboard.loading", "Loading the board…") })
					]
				})
				: board.kind !== "ok"
					? react_jsx_runtime.jsx(StatePanel, {
						icon: "warn",
						color: DANGER,
						title: t("blackboard.unavailable", "Blackboard unavailable for this session."),
						description: board.message,
						action: react_jsx_runtime.jsx("button", { type: "button", style: S.button.ghost, ...ring, ...hover(HOVER_BG, "none"), onClick: refreshList, children: t("blackboard.retry", "Retry") })
					})
					: react_jsx_runtime.jsxs(react_jsx_runtime.Fragment, {
						children: [
							react_jsx_runtime.jsxs("div", { style: S.chips.row, children: [
								filterChip("", t("blackboard.filterAll", "All")),
								...model.ENTRY_TYPES.map((entryType) => filterChip(entryType, typeLabel(entryType)))
							] }),
							groups.length === 0
								? rows.length === 0
									? react_jsx_runtime.jsx(StatePanel, { icon: "board", title: t("blackboard.empty", "The board is empty."), description: t("blackboard.emptyDesc", "Findings agents write to this session's board appear here.") })
									: react_jsx_runtime.jsx(StatePanel, { icon: "search", title: t("blackboard.noMatch", "No entries match.") })
								: groups.map((group) => react_jsx_runtime.jsxs("div", {
									style: S.list.group,
									children: [
										react_jsx_runtime.jsxs("div", {
											style: S.list.groupTitle,
											children: [
												react_jsx_runtime.jsx("span", { children: typeLabel(group.type) }),
												react_jsx_runtime.jsx("span", { style: S.list.count, children: String(group.rows.length) })
											]
										}),
										...group.rows.map(listRow)
									]
								}, group.type))
						]
					});
			// ---- detail view ----
			const lineageLinks = (keys) => keys.map((key) => react_jsx_runtime.jsx("button", {
				type: "button",
				style: S.detail.link,
				...ring,
				onClick: () => openDetail(key),
				children: key
			}, key));
			const contentionBanner = contention !== null && detail !== null && contention.key === detail.key && (detailPhase === "ok" || detailPhase === "failed")
				? (() => {
					const watching = watch?.phase === "watching" && watch.key === contention.key;
					const released = watch?.phase === "released" && watch.key === contention.key;
					return react_jsx_runtime.jsxs("div", { style: S.detail.banner, children: [
						react_jsx_runtime.jsx(Icon, { name: "warn", size: 12 }),
						react_jsx_runtime.jsx("span", {
							style: { flex: "1 1 auto", minWidth: 0 },
							title: contention.holder,
							children: released
								? t("blackboard.released", "Key free — you hold the write authority.")
								: t("blackboard.contention", "Write authority is held by {holder}.").replace("{holder}", watching ? watch.holder : contention.holder)
						}),
						!watching && !released
							? react_jsx_runtime.jsx("button", {
								type: "button",
								style: S.button.ghost,
								...ring,
								...hover(HOVER_BG, "none"),
								onClick: () => startWatch(contention.key, contention.holder),
								children: t("blackboard.watch", "Notify me when free")
							})
							: null,
						watching
							? react_jsx_runtime.jsx("span", { style: { ...S.tag.base, ...S.tag.warn }, children: t("blackboard.watchingState", "watching…") })
							: null,
						react_jsx_runtime.jsx("button", {
							type: "button",
							style: S.header.iconButton,
							...ring,
							...hover(HOVER_BG, "none"),
							onClick: () => cancelIntent(),
							"aria-label": t("blackboard.dismiss", "Dismiss"),
							children: react_jsx_runtime.jsx(Icon, { name: "x", size: 11 })
						})
					] });
				})()
				: null;
			const detailBody = detail === null
				? null
				: detailPhase === "loading"
					? react_jsx_runtime.jsxs("div", {
						role: "status",
						children: [
							react_jsx_runtime.jsxs("div", {
								style: S.state.skeleton,
								"aria-hidden": "true",
								children: [
									react_jsx_runtime.jsx("div", { style: S.state.bone("42%", "12px") }),
									react_jsx_runtime.jsx("div", { style: S.state.bone("86%", "10px") }),
									react_jsx_runtime.jsx("div", { style: S.state.bone("64%", "10px") }),
									react_jsx_runtime.jsx("div", { style: S.state.bone("92%", "40px") })
								]
							}),
							react_jsx_runtime.jsx("span", { style: S.state.srOnly, children: t("blackboard.loading", "Loading the board…") })
						]
					})
					: detailPhase === "failed"
						? react_jsx_runtime.jsx(StatePanel, {
							icon: "warn",
							color: DANGER,
							title: t("blackboard.error", "The entry could not be loaded."),
							description: detail.message,
							action: react_jsx_runtime.jsx("button", { type: "button", style: S.button.ghost, ...ring, ...hover(HOVER_BG, "none"), onClick: () => loadDetail(detail.key), children: t("blackboard.retry", "Retry") })
						})
						: detailPhase === "gone"
							? react_jsx_runtime.jsx(StatePanel, {
								icon: "info",
								title: t("blackboard.gone", "This entry is gone."),
								description: t("blackboard.goneDesc", "It was deleted from the board (possibly by another writer).")
							})
							: (() => {
								const entry = detail.entry;
								const summaryBlock = (labelKey, label, text) => react_jsx_runtime.jsxs("div", { style: S.detail.block, children: [
									react_jsx_runtime.jsx("div", { style: S.detail.label, children: t(labelKey, label) }),
									react_jsx_runtime.jsx("div", { style: S.detail.text, children: text !== "" ? text : "—" })
								] }, labelKey);
								const deleteBlock = confirmDelete !== null && confirmDelete.key === entry.key
									? react_jsx_runtime.jsxs("div", { style: S.detail.banner, children: [
										react_jsx_runtime.jsx(Icon, { name: "trash", size: 12 }),
										react_jsx_runtime.jsx("span", { style: { flex: "1 1 auto", minWidth: 0 }, children: t("blackboard.deleteConfirm", "Delete this entry? The write authority is consumed.") }),
										react_jsx_runtime.jsx("button", {
											type: "button",
											style: confirmDelete.phase !== "confirm" ? { ...S.button.dangerGhost, ...S.button.disabled } : S.button.dangerGhost,
											...ring,
											disabled: confirmDelete.phase !== "confirm",
											onClick: confirmDeleteNow,
											children: confirmDelete.phase === "removing" ? t("blackboard.deleting", "Deleting…") : confirmDelete.phase === "applying" ? t("blackboard.applying", "Acquiring…") : t("blackboard.delete", "Delete")
										}),
										react_jsx_runtime.jsx("button", {
											type: "button",
											style: S.button.ghost,
											...ring,
											...hover(HOVER_BG, "none"),
											onClick: () => cancelIntent(),
											children: t("blackboard.cancel", "Cancel")
										}),
										confirmDelete.error !== null && confirmDelete.error !== undefined
											? react_jsx_runtime.jsx("div", { style: { ...S.form.error, flexBasis: "100%" }, children: confirmDelete.error })
											: null
									] })
									: null;
								return react_jsx_runtime.jsxs(react_jsx_runtime.Fragment, {
									children: [
											react_jsx_runtime.jsxs("div", { style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" }, children: [
												entryChip(entry.entryType),
												entry.promoted ? promotedBadge(entry.promoted) : null,
												react_jsx_runtime.jsx("span", { style: S.row.meta, children: t("blackboard.rowMeta", "{read} reads · {watching} watching").replace("{read}", String(entry.readCount)).replace("{watching}", String(entry.subscribeCount)) }),
												react_jsx_runtime.jsx("span", { style: S.row.meta, children: t("blackboard.updated", "updated {time}").replace("{time}", model.formatTimeOf(entry.updatedAt, nowMs)) })
											] }),
										entry.supersededBy?.length ? react_jsx_runtime.jsxs("div", { style: S.detail.banner, children: [
											react_jsx_runtime.jsx(Icon, { name: "info", size: 12 }),
											react_jsx_runtime.jsx("strong", { children: t("blackboard.supersededBy", "Superseded by") }),
											...lineageLinks(entry.supersededBy)
										] }) : null,
										entry.supersedes?.length ? react_jsx_runtime.jsxs("div", { style: { ...S.detail.block, ...S.detail.links }, children: [
											react_jsx_runtime.jsx("span", { style: S.detail.label, children: t("blackboard.supersedes", "Supersedes") }),
											...lineageLinks(entry.supersedes)
										] }) : null,
										summaryBlock("blackboard.summary", "Summary", entry.summary),
										react_jsx_runtime.jsxs("div", { style: S.detail.block, children: [
											react_jsx_runtime.jsx("div", { style: S.detail.label, children: t("blackboard.content", "Content") }),
											react_jsx_runtime.jsx("pre", { style: S.detail.content, children: entry.content ?? "" })
										] }),
											react_jsx_runtime.jsxs("div", { style: S.detail.actions, children: entry.promoted ? [
												react_jsx_runtime.jsx("span", {
													style: { fontSize: "var(--dsw-font-xxxs-11-font-size)", lineHeight: "var(--dsw-font-xxxs-11-line-height)", color: MUTED },
													children: t("blackboard.promotedReadonlyDetail", "Promoted entries are read-only: the durable copy lives in the target document, this board copy preserves the session references.")
												})
											] : [
												react_jsx_runtime.jsx("button", {
													type: "button",
													style: S.button.primary,
													...ring,
													...hover(ACCENT_HOVER, ACCENT),
													onClick: () => startEdit(entry),
													children: t("blackboard.edit", "Edit")
												}),
												react_jsx_runtime.jsx("button", {
													type: "button",
													style: S.button.ghost,
													...ring,
													...hover(HOVER_BG, "none"),
													onClick: () => startDelete(entry.key),
													children: t("blackboard.delete", "Delete")
												})
											] }),
										deleteBlock
									]
								});
							})();
			// ---- editor view ----
			const editorBody = editor === null
				? null
				: editor.phase === "applying" && editor.draft === null
					? react_jsx_runtime.jsx(StatePanel, { icon: "clock", title: t("blackboard.applying", "Acquiring write authority…") })
					: (() => {
						const draft = editor.draft;
						const errors = editor.showErrors ? model.editorErrorsOf(draft) : {};
						const busy = editor.phase === "saving" || editor.phase === "applying";
						const unavailable = busy || blocked(draft.key.trim()) || editor.uncertain === draft.key.trim();
						const heldHere = held !== null && held.key === (editor.mode === "update" ? editor.key : draft.key.trim()) && countdown?.phase === "held";
						const fieldError = (code) => {
							if (code === "self") return t("blackboard.formSupersedesSelf", "An entry cannot supersede itself.");
							if (code === "invalid") return t("blackboard.formKeyInvalid", "Letters, digits and . _ - / only; start with a letter or digit.");
							return t("blackboard.formRequired", "Required.");
						};
						const draftField = (field, labelKey, label, placeholder, options = {}) => react_jsx_runtime.jsxs("div", {
							children: [
								react_jsx_runtime.jsx("div", { style: S.detail.label, children: t(labelKey, label) }),
								react_jsx_runtime.jsx("input", {
									style: S.form.input,
									value: draft[field] ?? "",
									placeholder,
									disabled: busy || options.disabled === true,
									"aria-label": t(labelKey, label),
									"aria-invalid": errors[field] ? true : undefined,
									...ring,
									onChange: event => {
										const value = event.target.value;
										const changed = field === "key" && value.trim() !== draft.key.trim();
										if (changed) cancelIntent();
										setEditor(current => current && { ...current, draft: { ...current.draft, [field]: value },
											...(changed ? { contended: null, error: null } : {}) });
									}
								}),
								errors[field] ? react_jsx_runtime.jsx("div", { style: S.form.error, children: fieldError(errors[field]) }) : null
							]
						}, field);
						return react_jsx_runtime.jsxs(react_jsx_runtime.Fragment, {
							children: [
								draftField("key", "blackboard.formKey", "Key", "runtime-layout", { disabled: editor.mode === "update" }),
								react_jsx_runtime.jsxs("div", {
									children: [
										react_jsx_runtime.jsx("div", { style: S.detail.label, children: t("blackboard.formType", "Type") }),
										react_jsx_runtime.jsx("select", {
											style: S.form.select,
											value: draft.entryType,
											disabled: busy,
											"aria-label": t("blackboard.formType", "Type"),
											...ring,
											onChange: (event) => setEditor((current) => (current ? { ...current, draft: { ...current.draft, entryType: event.target.value } } : current)),
											children: model.ENTRY_TYPES.map((entryType) => react_jsx_runtime.jsx("option", { value: entryType, children: typeLabel(entryType) }, entryType))
										}),
										errors.entryType ? react_jsx_runtime.jsx("div", { style: S.form.error, children: fieldError(errors.entryType) }) : null
									]
								}, "type"),
								draftField("summary", "blackboard.summary", "Summary", t("blackboard.formSummaryPlaceholder", "One or two sentences: the finding, what it cost, how to verify it")),
								draftField("supersedes", "blackboard.formSupersedes", "Supersedes (optional)", t("blackboard.formSupersedesPlaceholder", "Entry keys separated by commas or spaces")),
								react_jsx_runtime.jsxs("div", {
									children: [
										react_jsx_runtime.jsx("div", { style: S.detail.label, children: t("blackboard.content", "Content") }),
										react_jsx_runtime.jsx("textarea", {
											style: S.form.area,
											value: draft.content,
											disabled: busy,
											"aria-invalid": errors.content ? true : undefined,
											...ring,
											onChange: (event) => setEditor((current) => (current ? { ...current, draft: { ...current.draft, content: event.target.value } } : current))
										}),
										errors.content ? react_jsx_runtime.jsx("div", { style: S.form.error, children: fieldError(errors.content) }) : null
									]
								}, "content"),
								editor.contended !== null && editor.contended !== undefined
									? react_jsx_runtime.jsxs("div", { style: S.detail.banner, children: [
										react_jsx_runtime.jsx(Icon, { name: "warn", size: 12 }),
										react_jsx_runtime.jsx("span", { style: { flex: "1 1 auto", minWidth: 0 }, title: editor.contended, children: t("blackboard.contention", "Write authority is held by {holder}.").replace("{holder}", editor.contended) }),
										watch?.phase === "watching" && watch.key === draft.key.trim()
											? react_jsx_runtime.jsx("span", { style: { ...S.tag.base, ...S.tag.warn }, children: t("blackboard.watchingState", "watching…") })
											: react_jsx_runtime.jsx("button", {
												type: "button",
												style: S.button.ghost,
												...ring,
												...hover(HOVER_BG, "none"),
												onClick: () => startWatch(draft.key.trim(), editor.contended),
												children: t("blackboard.watch", "Notify me when free")
											})
									] })
									: null,
								editor.error !== null && editor.error !== undefined
									? react_jsx_runtime.jsx("div", { style: S.form.error, children: editor.error })
									: null,
								react_jsx_runtime.jsxs("div", { style: S.form.actions, children: [
									react_jsx_runtime.jsx("button", {
										type: "button",
										style: unavailable || (editor.mode === "update" && !heldHere) ? { ...S.button.primary, ...S.button.disabled } : S.button.primary,
										...ring,
										disabled: unavailable || (editor.mode === "update" && !heldHere),
										onClick: saveEditor,
										children: editor.phase === "saving" ? t("blackboard.saving", "Saving…") : editor.phase === "applying" ? t("blackboard.applying", "Acquiring…") : t("blackboard.save", "Save")
									}),
									editor.mode === "update" && !heldHere
										? react_jsx_runtime.jsx("button", {
											type: "button",
											style: busy ? { ...S.button.ghost, ...S.button.disabled } : S.button.ghost,
											...ring,
											...(busy ? {} : hover(HOVER_BG, "none")),
											disabled: busy,
											onClick: reacquire,
											children: t("blackboard.reacquire", "Re-acquire")
										})
										: null,
									react_jsx_runtime.jsx("button", {
										type: "button",
										style: S.button.ghost,
										...ring,
										...hover(HOVER_BG, "none"),
										onClick: () => {
											cancelIntent();
											const mode = editor.mode;
											const key = editor.key;
											setEditor(null);
											if (mode === "update") setRoute({ name: "detail", key });
											else setRoute({ name: "list" });
										},
										children: t("blackboard.cancel", "Cancel")
									}),
									heldHere && countdown !== null
										? react_jsx_runtime.jsxs("span", { style: S.footer.chip(ACCENT), children: [
											react_jsx_runtime.jsx(Icon, { name: "clock", size: 11 }),
											t("blackboard.tokenHeld", "write authority {time}").replace("{time}", model.formatRemainingMs(countdown.remainingMs))
										] })
										: null,
									editor.mode === "update" && !heldHere
										? react_jsx_runtime.jsx("span", { style: { ...S.tag.base, ...S.tag.warn }, children: t("blackboard.tokenExpiredShort", "write authority expired") })
										: null
								] })
							]
						});
					})();
			const searchRow = route.name === "list"
				? react_jsx_runtime.jsxs("span", {
					style: S.search.wrap,
					children: [
						react_jsx_runtime.jsx("span", { style: S.search.icon, children: react_jsx_runtime.jsx(Icon, { name: "search", size: 12 }) }),
						react_jsx_runtime.jsx("input", { value: query, onChange: (event) => setQuery(event.target.value), placeholder: t("blackboard.search", "Search"), style: S.search.input, ...ring })
					]
				})
				: null;
			// The parent-board note: the resolved root differs from the browsing
			// session — this page is a subagent session showing its parent's board.
			const parentBoardNote = route.name === "list" && boardSessionId !== null && boardSessionId !== props.sessionId
				? react_jsx_runtime.jsx("div", { style: S.list.parentNote, children: t("blackboard.parentBoard", "Showing the parent conversation's board.") })
				: null;
			const scrollBody = route.name === "editor"
				? react_jsx_runtime.jsx("div", { style: S.form.box, children: editorBody })
				: route.name === "detail"
					? react_jsx_runtime.jsxs("div", { style: S.list.scroll, children: [contentionBanner, detailBody] })
					: react_jsx_runtime.jsx("div", { style: S.list.scroll, children: listBody });
			return react_jsx_runtime.jsxs("div", { style: S.frame, children: [
				header,
				searchRow,
				parentBoardNote,
				board?.stale ? react_jsx_runtime.jsxs("div", { style: S.detail.banner, role: "status", children: [
					t("blackboard.stale", "Refresh unavailable. Showing previous results."),
					react_jsx_runtime.jsx("button", { type: "button", style: S.button.ghost, ...ring, onClick: refreshList, children: t("blackboard.retry", "Retry") })
				] }) : null,
				scrollBody,
				footerChips.length > 0 ? react_jsx_runtime.jsx("div", { style: S.footer.bar, role: "status", children: footerChips }) : null
			] });
		}
		exports.BlackboardPanel = BlackboardPanel;
		return module.exports;
	}
});
