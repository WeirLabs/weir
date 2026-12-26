window.__ModuleLoader__.load({
	id: "weir-harness",
	chunk: "client.file-lease-badge.js",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		/** @type {typeof import('react') & {useMemo: Function, useSyncExternalStore: Function, Fragment: symbol}} */
		const react = /** @type {any} */ (require("react"));
		let react_jsx_runtime = require("react/jsx-runtime");
		const { jsx, jsxs } = react_jsx_runtime;
		// Unscoped arbiter reads can cross projects. A basename is not evidence of scope.
		function projectRows(view, key, cwd) {
			if (typeof cwd !== "string" || !/^(?:[A-Za-z]:)?[\\/].+/.test(cwd)) return [];
			const normalize = value => value.replaceAll("\\", "/");
			const root = normalize(cwd).replace(/\/+$/, "");
			if (!root || root.endsWith(":") || root.split("/").includes("..")) return [];
			return rowsOf(view, key).filter(row => {
				const path = normalize(row.path);
				return !path.split("/").some(part => !part || part === "." || part === "..") &&
					typeof row.pathFull === "string" && normalize(row.pathFull) === `${root}/${path}`;
			});
		}
		/** The claims of one section, tolerating a partial/degraded payload. */
		function rowsOf(view, key) {
			const rows = view && Array.isArray(view[key]) ? view[key] : [];
			return rows.filter((row) => row && typeof row === "object" && typeof row.path === "string" && row.path !== "");
		}
		/** Remaining retention in whole minutes, or null when there is none. */
		function retainedMinutes(holdUntil, at) {
			if (typeof holdUntil !== "number" || !Number.isFinite(holdUntil)) return null;
			const minutes = Math.max(0, Math.ceil((holdUntil - at) / 60000));
			return minutes > 0 ? minutes : null;
		}
		function createLeaseReader({ document, fetchView }) {
			const stores = new Map();
			// An aborted transport still consumes capacity across component remounts.
			const active = new Map(), waiting = new Set();
			let total = 0;
			function create(id) {
				let request, state, pending;
				const listeners = new Set();
				async function refresh() {
					if (document.hidden || !listeners.size) return;
					if (request) { pending = true; return; }
					function unavailable() {
						state = { ...state, failed: true };
						for (const listener of listeners) listener();
					}
					if (total >= 16 || active.get(id) >= 2) {
						waiting.add(refresh);
						unavailable();
						return;
					}
					waiting.delete(refresh);
					active.set(id, (active.get(id) ?? 0) + 1);
					total++;
					const controller = request = new AbortController();
					const deadline = setTimeout(() => {
						if (request !== controller) return;
						request = null;
						pending = false;
						controller.abort();
						unavailable();
					}, 5000);
					controller.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });
					try {
						const view = await fetchView(id, controller.signal);
						if (controller.signal.aborted) return;
						if (!Array.isArray(view?.mine) || !Array.isArray(view?.others)) throw Error("Invalid lease view");
						state = { view };
					} catch {
						if (controller.signal.aborted) return;
						state = { ...state, failed: true };
					} finally {
						clearTimeout(deadline);
						total--;
						if (active.get(id) === 1) active.delete(id);
						else active.set(id, active.get(id) - 1);
						for (const retry of [...waiting]) retry();
					}
					request = null;
					for (const listener of listeners) listener();
					if (pending) { pending = false; void refresh(); }
				}
				function pause() {
					waiting.delete(refresh);
					request?.abort(); request = null; pending = false;
				}
				function visibility() { if (document.hidden) pause(); else void refresh(); }
				return { refresh, snapshot: () => state, subscribe(listener) {
					listeners.add(listener);
					document.addEventListener("visibilitychange", visibility);
					document.defaultView?.addEventListener("focus", refresh);
					if (!request) void refresh();
					return () => {
						listeners.delete(listener);
						if (listeners.size) return;
						pause(); stores.delete(id);
						document.removeEventListener("visibilitychange", visibility);
						document.defaultView?.removeEventListener("focus", refresh);
					};
				} };
			}
			return { get: id => stores.get(id)?.snapshot(), refresh: id => stores.get(id)?.refresh(), subscribe(id, listener) {
				if (!stores.has(id)) stores.set(id, create(id));
				return stores.get(id).subscribe(listener);
			} };
		}
		function FileLeaseRow({ sessionId, reader, live, cwd, ui, t }) {
			const [expanded, setExpanded] = react.useState(false);
			const subscribe = react.useMemo(() => listener => live === true ? reader.subscribe(sessionId, listener) : () => {}, [reader, sessionId, live]);
			const state = react.useSyncExternalStore(subscribe, () => reader.get(sessionId));
			const view = state?.view;
			const mine = projectRows(view, "mine", live && cwd), others = projectRows(view, "others", live && cwd);
			const degraded = view && view.arbiter !== "ok";
			const hidden = view && (mine.length !== view.mine.length || others.length !== view.others.length);
			const suffix = !state ? t(live === true ? "fileLeaseLoading" : "fileLeaseUnknown") : state.failed ? t(view ? "fileLeaseStale" : "fileLeaseUnknown") :
				degraded ? t("fileLeaseState_degraded") : hidden && (!mine.length || mine.length !== view.mine.length) ? t("fileLeaseUnknown") :
				mine.length ? t("fileLeaseState_holding", { n: mine.length }) : "";
			const lines = [];
			if (!state || state.failed) lines.push(suffix);
			if (degraded) lines.push(t("fileLeaseDegradedHint"));
			if (mine.length) lines.push(t("fileLeaseMine"));
			for (const file of mine) {
				const n = retainedMinutes(file.holdUntil, Date.now());
				lines.push(n ? `${file.path} · ${t("fileLeaseRetainedFor", { n })}` : file.path);
			}
			if (others.length) lines.push(t("fileLeaseOthers"));
			for (const file of others) lines.push([file.path, file.holder?.label || file.holder?.session].filter(Boolean).join(" · "));
			if (hidden) lines.push(t("fileLeaseUnknown"));
			if (!lines.length) lines.push(t("fileLeaseEmpty"));
			return jsxs(react.Fragment, { children: [
				jsx(ui.SessionRow, { kind: "lease", label: [t("fileLeaseLabel"), suffix].filter(Boolean).join(" · "), expanded, wrap: true,
					action: () => { if (!expanded && live === true) reader.refresh(sessionId); setExpanded(!expanded); } }),
				expanded ? jsx("div", { className: "weir-panel-detail", role: "status", children: lines.map((line, i) => jsx("div", { children: line }, i)) }) : null,
			] });
		}
		const dictionaries = {
			en: {
				fileLeaseLabel: "Edit Lock",
				fileLeaseLoading: "Loading…", fileLeaseUnknown: "Unknown", fileLeaseStale: "Out of date",
				fileLeaseState_holding: "{n} held by this session",
				fileLeaseState_degraded: "Protection unavailable",
				fileLeaseMine: "You are editing",
				fileLeaseOthers: "Another session is editing",
				fileLeaseEmpty: "No files in use.",
				fileLeaseDegradedHint: "Protection is temporarily unavailable; editing continues.",
				fileLeaseRetainedFor: "{n} min left"
			},
			zh: {
				fileLeaseLabel: "编辑锁",
				fileLeaseLoading: "加载中…", fileLeaseUnknown: "状态未知", fileLeaseStale: "已过期",
				fileLeaseState_holding: "本会话持有 {n} 个文件",
				fileLeaseState_degraded: "保护暂不可用",
				fileLeaseMine: "你正在编辑",
				fileLeaseOthers: "其他会话正在编辑",
				fileLeaseEmpty: "暂无文件占用。",
				fileLeaseDegradedHint: "保护暂不可用，编辑不受影响。",
				fileLeaseRetainedFor: "保留 {n} 分钟"
			}
		};

		exports.dictionaries = dictionaries;
		exports.FileLeaseRow = FileLeaseRow;
		exports.createLeaseReader = createLeaseReader;
		exports.projectRows = projectRows;
		exports.retainedMinutes = retainedMinutes;
		return module.exports;
	}
});
