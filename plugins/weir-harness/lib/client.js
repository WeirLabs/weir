// Weir client chunks: {"client.blackboard-model.js":"1407a5d19f93533aa16d6ea7ac58409713bb3fbd09fdabfb0eeb99d0f48e5405","client.blackboard-panel.js":"d8c37dd5d748d1eb0fd9d94718d06b367800b391a5850616cf4e1f87bc79823b","client.capability-badge.js":"9d7d0564dc10378e44b1c90095055a9dc0ff787073029dad68d98d0f3c250e7b","client.capability-manager.js":"84c5672e1afd6076def9d6528634378c49a37ac39de370df5001b4507a594d1d","client.capability-model.js":"2b318eb89d64d56c3f83e3ecc9f5f2d3dca8e132ddebf74fb6dfb0b28e4992f3","client.capability-presets.js":"11898f8b4d1827e77184a02cee989d10a74e07f07960a0f5f3c4482ad4b01852","client.chain-editor.js":"2092a503922c43353cb155961ab50945d1f981ed8dea057c2d16a67a3e932268","client.chain-model.js":"2e885922cf8c2972725c6eef8bf20c7d1202d961edfb8ad41574dac062d74371","client.disabled-categories-editor.js":"e41783d740be5f444e03572fc42e8e5336ff459a2a7d0e3415cfbd5fc7b2a2e9","client.file-lease-badge.js":"b48b77c28d55fa7f5072201c1f50372ab957609c835122db23edca740ee36533","client.file-lease-tool-model.js":"f72d87b049454ec489b4dffac1f32dabc273947b8a4c55fe07c91ddf320bd899","client.file-lease-tool-view.js":"04364925aff70be05cc21276e81974e778f1e73ae9a426231b5187266d18198f","client.hash-edit-model.js":"71727d47a6ef32ebd2abfb063fa93499a5e607d6716e3ec8983ae056c4fb317f","client.hash-edit-view.js":"a005c1c5bd3c918ffb5014d7f626ce3de4bc28136a40ccddafe7abbee6a472b5","client.lsp-model.js":"30943ed1ed11c1f2770a724da855ea2417c11566c2778c79e17cfc2de499cd80","client.lsp-panel.js":"269fa95270d7b37f740db031e9357faa4ff79871014ea174a925319b7cd05ac1","client.lsp-toggle.js":"ff0b09643a5dda934093821ddbb5c3978709e5fe01cf0a65c1beeea05eaec907","client.masking-model.js":"aa2225a5838f19fdb03682e4338000f943d079f604afc2ef31c1f7758abd80ec","client.masking-view.js":"45252e8d0c1e54406cdae3bee61e5ae227b83fabe0869f1a46856cea1eefa55f","client.mcp-manager.js":"e8a4ee40db8827c8b5ee3c5ee09edea05b3b9830e15f1028cf46f3398fc64b12","client.mode-model.js":"20c403d03494ccbfd50f15aecd2248b4a128cdaa6279429921dbe3ba42768f4b","client.mode-studio.js":"bc8ff5ab4c6cea6572bcb9932705522308fe17e932db68d316fc7768c667f54a","client.mode-switcher.js":"db05b981619a222223784962754a75ae496d3ca76ad2569bb9076b7f428e2170","client.model-picker.js":"243bbf5895d814e32b1bb6c9cf7237957de06e2cf3ae6e8f888009721f2bae18","client.notify-permissions.js":"c2fdfbc57de06ac943bcc5cd554ba3c2fd61c8715b5ade9646900bdf55f06b85","client.notify-web.js":"0943f67d5526ff0fb7cb4f69580e0a9ea54ed06465c513afc51a5a7fb1c55ccf","client.robash-editor.js":"4304e1b27b62563ddef083fc049c1b919cb531364c3c4104d1f99321d13bb7a8","client.robash-model.js":"f4395338a773e8bb48e4f96aeb737cd634edcca0b90af992a7dbbe47be42e451","client.settings-page.js":"be19c820413ccec9b721834cec15ea93777745b4e4ed011b6d57e78b4d19965e","client.status-model.js":"9ef2734317adba685d307c743b34205a4c4dcd773c07f33df88bd3b320b93284","client.status-view.js":"d16d74f0c5cb012a7e45f5c5cc528c68bfbf45a0ce2130f13071ade7eab73e38","client.taste-card.js":"31054d5f97c411b7ba278af90c77b6a72f7a91ceb49d8a743d6b05e67acc7a3d","client.taste-model.js":"27c296f4d7b53ac52408821a6f4e20f7a78ca22d572415ada7cfc7bd082e3ee4","client.taste-page.js":"cb3ecfbc69c251ba50dc85476139813fca6552bac91a51fba7c724804cee70aa","client.taste-toggle.js":"4ca655974c17432b330a15968fbe6d454c99b11b6c46350eed530cd7ab6cfed2","client.weir-ui.js":"fa7c4c11eb344566f1fa17f2ebb0e94bd57b45cb3cffc1daee6bfbf6fee10085","client.worktree-model.js":"a2a417c86740647d0e2c786f0f62dcfe1405c580d223f47ecd9c56437baca067","client.worktree-view.js":"218eb6e6fe32b4d07c2d7579526767df22992ac773b99303f322914536982c68"}
window.__ModuleLoader__.load({
	id: "weir-harness",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let react_jsx_runtime = require("react/jsx-runtime");
		// Weir client, browser half — composition root: synchronously
		// registers the en/zh dictionaries, the inject declarations, and the
		// slot wrappers for every lazily delivered surface (settings page,
		// composer LSP toggle, hash_edit conversation view). Each wrapper fans
		// out one Promise.all over package-local require.async chunks
		// (lib/client.*.js); the feature code lives in those chunks.
		const WEIR_NS = "weir-settings";
		// Local bus: settings saves bump a revision so the open session's
		// LSP toggle re-checks command availability (capability gate flipped)
		// without a reload.
		const settingsBus = (() => {
			const listeners = new Set();
			return {
				subscribe(callback) {
					listeners.add(callback);
					return () => listeners.delete(callback);
				},
				notify() {
					for (const callback of listeners) callback();
				}
			};
		})();
		const en = {
			title: "Weir",
			routingTitle: "Weir Model Routing",
			loading: "Loading Weir settings…",
			loadFailed: "Weir settings could not be loaded:",
			tasteTitle: "Preferences & Taste",
			modesTitle: "Weir Modes",
			modesLoading: "Loading modes…",
			modesLoadFailed: "Modes could not be loaded.",
			tastePanelLabel: "Preferences & Taste",
			tasteLoading: "Loading preferences…",
			tasteReadFailed: "Preferences could not be loaded.",
			tastePendingBubbleTitle: "{count} preferences to review",
			tastePendingAnnounce: "Preferences & Taste: {count} to review",
			tasteAutoAnswerLabel: "Auto-answer",
			tasteAutoAnswerLoading: "Loading…",
			// Worktree lanes: only the strings the entry’s own synchronous surfaces
			// read stay in this namespace — the sidebar tab type’s title/guide thunks
			// and the lanes panel’s pre-arrival loading state. Every lazily rendered
			// string (the header pill included: its wrapper renders nothing until the
			// chunks arrive) lives in lib/client.worktree-model.js’s data face,
			// registered under "settings.weir.worktree" on worktree-batch arrival.
			// worktreeLoading is byte-identical in both homes — a documented
			// cross-namespace duplicate (the panel’s pre-arrival state resolves it
			// here, the chunk’s own loading row from its feature namespace).
			worktreeTabLabel: "Worktrees",
			worktreeGuideTitle: "Worktree lanes",
			worktreeGuideDescription: "Lanes for this session: state, checks, merge, cleanup.",
			worktreeLoading: "Loading lanes…",
			hashEditInput: "Input",
			hashEditOutput: "Output",
			// Edit-lock conversation cards: the seven tool titles the pre-arrival
			// placeholder reads synchronously. Byte-identical to the view chunk's
			// data face ("settings.weir.file-lease-tools") — a documented
			// cross-namespace duplicate pinned by test/client.test.js.
			leaseToolTitle_edit_lock_acquire: "Claim edit lock",
			leaseToolTitle_edit_lock_release: "Release edit lock",
			leaseToolTitle_edit_lock_hold: "Keep edit lock",
			leaseToolTitle_edit_lock_status: "Edit lock status",
			leaseToolTitle_edit_lock_try_steal: "Request edit lock transfer",
			leaseToolTitle_edit_lock_reply: "Answer transfer request",
			leaseToolTitle_edit_lock_watch: "Watch for release",
			// Session capability Badge + manager (12.x, D3/D4): the chunks carry
			// the same strings as in-code fallbacks; these rows translate them.
			capabilityTabLabel: "Capabilities",
			capabilityGuideTitle: "Capabilities",
			capabilityGuideDescription: "Skills, MCP servers, and presets for this session.",
			"capability.loading": "Loading capabilities…",
			// Session blackboard (slice 2): the right-sidebar panel's tab, list,
			// detail and editor strings. Type labels are short semantic names,
			// translated per locale.
			blackboardTabLabel: "Blackboard",
			blackboardGuideTitle: "Session blackboard",
			blackboardGuideDescription: "Findings shared across this session: entries, usage counts, arbitrated editing.",
			blackboardPillTitle: "Open the session blackboard",
			"blackboard.loading": "Loading the board…",
		};
		const zh = {
			title: "Weir",
			routingTitle: "Weir 模型路由",
			loading: "正在加载 Weir 设置…",
			loadFailed: "Weir 设置加载失败：",
			tasteTitle: "偏好与品味",
			modesTitle: "自定义模式",
			modesLoading: "正在加载模式…",
			modesLoadFailed: "无法加载模式。",
			tastePanelLabel: "偏好与品味",
			tasteLoading: "正在加载偏好与品味…",
			tasteReadFailed: "偏好与品味读取失败。",
			tastePendingBubbleTitle: "{count} 项偏好待审阅",
			tastePendingAnnounce: "偏好与品味：{count} 项待审阅",
			tasteAutoAnswerLabel: "自动代答",
			tasteAutoAnswerLoading: "读取中…",
			// Worktree lanes: only the strings the entry’s own synchronous surfaces
			// read stay in this namespace — the sidebar tab type’s title/guide thunks
			// and the lanes panel’s pre-arrival loading state. Every lazily rendered
			// string (the header pill included: its wrapper renders nothing until the
			// chunks arrive) lives in lib/client.worktree-model.js’s data face,
			// registered under "settings.weir.worktree" on worktree-batch arrival.
			// worktreeLoading is byte-identical in both homes — a documented
			// cross-namespace duplicate (the panel’s pre-arrival state resolves it
			// here, the chunk’s own loading row from its feature namespace).
			worktreeTabLabel: "Worktrees",
			worktreeGuideTitle: "Worktree 车道",
			worktreeGuideDescription: "本会话的车道：状态、检查、合并与收尾。",
			worktreeLoading: "正在加载车道…",
			hashEditInput: "输入",
			hashEditOutput: "输出",
			leaseToolTitle_edit_lock_acquire: "申请编辑锁",
			leaseToolTitle_edit_lock_release: "释放编辑锁",
			leaseToolTitle_edit_lock_hold: "保留编辑锁",
			leaseToolTitle_edit_lock_status: "编辑锁状态",
			leaseToolTitle_edit_lock_try_steal: "请求转交编辑锁",
			leaseToolTitle_edit_lock_reply: "答复转交请求",
			leaseToolTitle_edit_lock_watch: "订阅释放",
			capabilityTabLabel: "能力",
			capabilityGuideTitle: "能力",
			capabilityGuideDescription: "此会话的技能、MCP server 与预设。",
			"capability.loading": "正在加载能力…",
			// 会话黑板（切片二）：右侧边栏面板的页签、列表、详情与编辑字符串。
			// 类型标签为短语义名，随语言翻译。
			blackboardTabLabel: "黑板",
			blackboardGuideTitle: "会话黑板",
			blackboardGuideDescription: "本会话共享的发现：条目、用量计数与仲裁编辑。",
			blackboardPillTitle: "打开会话黑板",
			"blackboard.loading": "正在加载黑板…",
		};
		const NS = "settings.weir";
		const SECTION_ID = "weir-settings";
		const ITEM_SLOT = "settings.weir.item";
		// The model-routing settings live on their own page: a second section
		// registration (order 41, right after the main page) with its own item
		// slot, its own controller, and the routing-page groups of the shared
		// settings-page chunk.
		const ROUTING_SECTION_ID = "weir-model-routing";
		const ROUTING_ITEM_SLOT = "settings.weir-routing.item";
		const TASTE_SECTION_ID = "weir-taste";
		const MODES_SECTION_ID = "weir-modes";
		const TASTE_ITEM_SLOT = "settings.weir-taste.item";
		// ---- Chunk-carried dictionaries ----
		// Every lazily delivered feature chunk carries a pure { en, zh } data
		// face (NO ctx calls inside a chunk: the factory re-executes under HMR,
		// so a chunk-local register would throw on the duplicate (namespace,
		// locale) pair). The entry registers one namespace per feature when the
		// chunk arrives, inside a ctx.effect whose disposer owns the
		// registration (released on fiber unload before any re-registration).
		// NS keeps only the strings apply-time-registered synchronous face
		// callbacks read: tab titles and guide copy, pill labels, and the
		// pre-arrival loading states. This bridge is how the module-level
		// loaders and wrappers receive apply-scope values (the registration
		// hook and the feature t seats); apply() fills it before anything can
		// load a chunk, and an HMR restart re-executes this factory and refills.
		const chunkDictionaries = {
			register: null,
			lspToggle: null,
			hashEdit: null,
			fileLease: null,
			fileLeaseTools: null,
			worktree: null,
		};
		// ---- Package-local chunk wiring (composition root) ----
		// Same-package sync require is impossible in the ModuleLoader, so each
		// lazily delivered surface fans out one Promise.all over
		// require.async("./client.<name>.js") chunks. Success is memoized for the
		// factory's lifetime; a failure clears the memo so re-entering the
		// surface retries (the transport already retries a stale URL once — no
		// retry storm here).
		const lazyChunks = (load) => {
			let pending = null;
			return () => {
				if (pending === null) {
					const promise = load();
					pending = promise;
					promise.then(undefined, () => {
						if (pending === promise) pending = null;
					});
				}
				return pending;
			};
		};
		const loadHashEditChunks = lazyChunks(() => Promise.all([
			require.async("./client.hash-edit-view.js"),
			require.async("./client.hash-edit-model.js")
		]).then((chunks) => {
			chunkDictionaries.register?.("settings.weir.hash-edit", chunks[1].dictionaries);
			return chunks;
		}));
		/** Shared arrival state for one async chunk surface: null while in
		 * flight, { chunks } once arrived, { error } after a failed load. */
		const useChunkArrival = (load, enabled = true) => {
			const [arrival, setArrival] = react.useState(null);
			react.useEffect(() => {
				if (!enabled) return undefined;
				let alive = true;
				load().then(
					(chunks) => {
						if (alive) setArrival({ chunks });
					},
					(error) => {
						if (alive) setArrival({ error });
					}
				);
				return () => {
					alive = false;
				};
			}, [enabled]);
			return arrival;
		};
		// Pre-arrival (or failed-load) presentation of a hash_edit call: the
		// generic flattened input/output body — the same presentation the view
		// chunk's own metadata-absent degradation renders (same-package sync
		// require is impossible, so the tiny body is mirrored here, not shared).
		const hashEditFallbackHintStyle = { fontSize: "var(--dsw-font-xxs-12-font-size)", lineHeight: "var(--dsw-font-xxs-12-line-height)", color: "var(--dsw-alias-label-secondary)", padding: "4px 4px" };
		const hashEditFallbackPreStyle = { margin: 0, padding: "8px 10px", fontSize: "var(--dsw-font-xxs-12-font-size)", lineHeight: "var(--dsw-font-xxs-12-line-height)", whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: "240px", overflow: "auto", border: "0.5px solid var(--dsw-alias-border-l2)", borderRadius: "var(--dsw-radius-md)", background: "var(--dsw-alias-bg-layer-3)" };
		function HashEditFallbackBody(props) {
			const block = props.block;
			const t = props.t;
			const argsRaw = typeof block?.argsRaw === "string" ? block.argsRaw : typeof block?.call?.argsRaw === "string" ? block.call.argsRaw : null;
			const output = Array.isArray(block?.content) ? block.content.map((part) => part?.type === "text" && typeof part.text === "string" ? part.text : "").filter((text) => text !== "").join("\n") : "";
			return react_jsx_runtime.jsxs("div", { "data-tool": "hash_edit", children: [
				argsRaw !== null ? react_jsx_runtime.jsxs("div", { children: [
					react_jsx_runtime.jsx("div", { style: hashEditFallbackHintStyle, children: t("hashEditInput") }),
					react_jsx_runtime.jsx("pre", { style: hashEditFallbackPreStyle, children: argsRaw })
				] }) : null,
				output !== "" ? react_jsx_runtime.jsxs("div", { children: [
					react_jsx_runtime.jsx("div", { style: hashEditFallbackHintStyle, children: t("hashEditOutput") }),
					react_jsx_runtime.jsx("pre", { style: hashEditFallbackPreStyle, children: output })
				] }) : null
			] });
		}
		/** Keyed toolview wrapper: renders the flattened fallback until the
		 * view+model chunks arrive, then the structured diff panel. */
		function HashEditToolView(props) {
			const arrival = useChunkArrival(loadHashEditChunks);
			if (arrival?.chunks) {
				const [view, model] = arrival.chunks;
				return react_jsx_runtime.jsx(view.HashEditRow, { ...props, t: chunkDictionaries.hashEdit ?? props.t, model });
			}
			return react_jsx_runtime.jsx(HashEditFallbackBody, props);
		}
		const loadLspToggleChunk = lazyChunks(() => require.async("./client.lsp-toggle.js").then((chunk) => {
			chunkDictionaries.register?.("settings.weir.lsp-toggle", chunk.dictionaries);
			return chunk;
		}));
		const loadNotifyWebChunk = lazyChunks(() => require.async("./client.notify-web.js"));
		/** Composer-bar wrapper: renders nothing until the toggle chunk arrives
		 * (and nothing at all when the slot injected no session id — the
		 * capability gate's absence case, which must not pull the chunk). */
		function LspToggleWrapper(props) {
			const arrival = useChunkArrival(loadLspToggleChunk, typeof props.sessionId === "string" && props.sessionId !== "");
			if (!arrival?.chunks) return null;
			return react_jsx_runtime.jsx(arrival.chunks.LspToggle, { ...props, settingsBus, t: chunkDictionaries.lspToggle ?? props.t });
		}
		const loadFileLeaseChunk = lazyChunks(() => require.async("./client.file-lease-badge.js").then((chunk) => {
			chunkDictionaries.register?.("settings.weir.file-lease", chunk.dictionaries);
			return chunk;
		}));
		/** Composer-bar file-lease entry: nothing until its chunk arrives. */
		function FileLeaseBadgeWrapper(props) {
			const arrival = useChunkArrival(loadFileLeaseChunk, typeof props.sessionId === "string" && props.sessionId !== "");
			if (!arrival?.chunks) return null;
			return react_jsx_runtime.jsx(arrival.chunks.FileLeaseBadge, { ...props, t: chunkDictionaries.fileLease ?? props.t });
		}
		// ---- Edit-lock conversation cards (edit-lock-tool-cards D2) ----
		// One view chunk plus one model chunk carry the seven keyed tool cards;
		// the dictionaries ride the view chunk and register under their own
		// namespace (the composer badge already owns "settings.weir.file-lease",
		// and a namespace registers once per apply).
		const FILE_LEASE_TOOL_NAMES = ["edit_lock_acquire", "edit_lock_release", "edit_lock_hold", "edit_lock_status", "edit_lock_try_steal", "edit_lock_reply", "edit_lock_watch"];
		const loadFileLeaseToolChunks = lazyChunks(() => Promise.all([
			require.async("./client.file-lease-tool-view.js"),
			require.async("./client.file-lease-tool-model.js")
		]).then((chunks) => {
			chunkDictionaries.register?.("settings.weir.file-lease-tools", chunks[0].dictionaries);
			return chunks;
		}));
		// Pre-arrival (or failed-load) placeholder: the localized title and the
		// requested paths from the call arguments, so a card is never blank. The
		// argument read mirrors the model chunk's argsPaths (same-package sync
		// require is impossible, so the tiny parse is mirrored here, not shared).
		const fileLeasePlaceholderStyle = { display: "flex", alignItems: "baseline", gap: "8px", minWidth: 0, padding: "8px 10px", border: "0.5px solid var(--dsw-alias-border-l2)", borderRadius: "var(--dsw-radius-md)", background: "var(--dsw-alias-bg-layer-1)" };
		const fileLeasePlaceholderTitleStyle = { fontSize: "var(--dsw-font-xs-13-font-size)", lineHeight: "var(--dsw-font-xs-13-line-height)", fontWeight: 600, color: "var(--dsw-alias-label-primary)", whiteSpace: "nowrap" };
		const fileLeasePlaceholderPathStyle = { fontSize: "var(--dsw-font-xxs-12-font-size)", lineHeight: "var(--dsw-font-xxs-12-line-height)", color: "var(--dsw-alias-label-secondary)", fontFamily: "var(--dsw-font-markdown-code-block-font-family)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 };
		const fileLeaseArgsPaths = (block) => {
			const raw = typeof block?.argsRaw === "string" ? block.argsRaw : typeof block?.call?.argsRaw === "string" ? block.call.argsRaw : null;
			if (raw === null) return [];
			let args;
			try {
				args = JSON.parse(raw);
			} catch {
				return [];
			}
			if (Array.isArray(args?.paths)) return args.paths.filter((path) => typeof path === "string" && path !== "");
			return typeof args?.file_path === "string" && args.file_path !== "" ? [args.file_path] : [];
		};
		function FileLeaseToolPlaceholder(props) {
			const paths = fileLeaseArgsPaths(props.block);
			const title = typeof props.t === "function" ? props.t(`leaseToolTitle_${props.toolName}`) : props.toolName;
			return react_jsx_runtime.jsxs("div", { "data-tool": props.toolName, "data-weir-lease-placeholder": "", style: fileLeasePlaceholderStyle, children: [
				react_jsx_runtime.jsx("span", { style: fileLeasePlaceholderTitleStyle, children: title }, "title"),
				paths.length > 0 ? react_jsx_runtime.jsx("span", { style: fileLeasePlaceholderPathStyle, children: paths.length > 1 ? `${paths[0]} +${paths.length - 1}` : paths[0] }, "path") : null
			] });
		}
		/** Keyed toolview wrapper for one edit_lock_* tool: the placeholder until
		 * the view+model chunks arrive, then the read-only card. */
		const fileLeaseToolView = (toolName) => {
			function FileLeaseToolViewWrapper(props) {
				const arrival = useChunkArrival(loadFileLeaseToolChunks);
				if (arrival?.chunks) {
					const [view, model] = arrival.chunks;
					return react_jsx_runtime.jsx(view.FileLeaseToolRow, { ...props, toolName, t: chunkDictionaries.fileLeaseTools ?? props.t, model });
				}
				return react_jsx_runtime.jsx(FileLeaseToolPlaceholder, { ...props, toolName });
			}
			return FileLeaseToolViewWrapper;
		};
		// ---- Tab glyphs (ui-entries-and-icons) ----
		// Three 16x16 stroke glyphs drawn in currentColor, matching the host
		// CompassGlyph/CubeGlyph style (no strokeWidth, rounded caps/joins).
		// The guide capsule icon and the tab chip title are registered eagerly
		// at apply time, so the glyph components MUST live inline in this
		// entry — a lazy chunk would flash the host's placeholder cube.
		/** @param {object} props @param {Array} children */
		function glyphSvg(props, children) {
			const size = props.size ?? 16;
			return react_jsx_runtime.jsx("svg", {
				width: size, height: size, viewBox: "0 0 16 16", fill: "none",
				"aria-hidden": "true", className: props.className, style: props.style,
				stroke: "currentColor", strokeLinecap: "round", strokeLinejoin: "round",
				children
			});
		}
		/** Worktree: git-branch fork (same geometry as the panel chunk's branch icon). */
		function WorktreeGlyph(props) {
			return glyphSvg(props, [
				react_jsx_runtime.jsx("circle", { cx: 4.5, cy: 3, r: 1.8 }, "c1"),
				react_jsx_runtime.jsx("circle", { cx: 4.5, cy: 13, r: 1.8 }, "c2"),
				react_jsx_runtime.jsx("circle", { cx: 11.5, cy: 5.5, r: 1.8 }, "c3"),
				react_jsx_runtime.jsx("path", { d: "M4.5 4.8v6.4M4.5 11.2c2.8 0 7-.8 7-3.9" }, "p")
			]);
		}
		/** Capabilities: two horizontal sliders. */
		function CapabilityGlyph(props) {
			return glyphSvg(props, [
				react_jsx_runtime.jsx("path", { d: "M2.4 5.2h11.2M2.4 10.8h11.2" }, "l"),
				react_jsx_runtime.jsx("circle", { cx: 6, cy: 5.2, r: 1.7 }, "c1"),
				react_jsx_runtime.jsx("circle", { cx: 10, cy: 10.8, r: 1.7 }, "c2")
			]);
		}
		/** Blackboard: a board rectangle with list lines. */
		function BlackboardGlyph(props) {
			return glyphSvg(props, [
				react_jsx_runtime.jsx("rect", { x: 2, y: 2.6, width: 12, height: 10.8, rx: 1.6 }, "r"),
				react_jsx_runtime.jsx("path", { d: "M4.6 5.8h4.2M4.6 8h6.8M4.6 10.2h5.4" }, "l")
			]);
		}
		// Tab chip title: icon + the host-provided tab title (the host's own
		// GuideTitle renders glyph + tab.title the same way). Icon styling is
		// inline — the shell's CSS-module classes are unreachable from a bundle.
		const tabChipIconStyle = { marginRight: "5px", color: "var(--dsw-alias-label-tertiary)", flex: "none", display: "inline-block", verticalAlign: "-2px" };
		const tabChipTitle = (Glyph) => {
			function WeirTabChipTitle({ useTabInfo }) {
				return react_jsx_runtime.jsxs(react_jsx_runtime.Fragment, { children: [
					react_jsx_runtime.jsx(Glyph, { size: 12, style: tabChipIconStyle }, "icon"),
					useTabInfo().tab.title
				] });
			}
			return WeirTabChipTitle;
		};
		// Blackboard session-header quick entry (D2): a bordered badge pill — glyph
		// plus the localized tab label — so it reads as a control next to the
		// worktree pill. No live lane state to poll, so no chunk and no model; hover
		// paint follows the capability badge's inline-style pattern.
		const blackboardPillStyle = {
			display: "inline-flex", alignItems: "center", gap: "5px",
			padding: "1px 7px", fontSize: "var(--dsw-font-xxxs-11-font-size)", lineHeight: "var(--dsw-font-xxxs-11-line-height)", fontWeight: 600,
			color: "var(--dsw-alias-label-secondary)", cursor: "pointer", background: "none",
			border: "0.5px solid var(--dsw-alias-border-l3)",
			borderRadius: "var(--dsw-radius-sm)"
		};
		function BlackboardPill(props) {
			const title = typeof props.t === "function" ? props.t("blackboardPillTitle") : "Open the session blackboard";
			const label = typeof props.t === "function" ? props.t("blackboardTabLabel") : "Blackboard";
			return react_jsx_runtime.jsxs("button", {
				type: "button",
				style: blackboardPillStyle,
				onClick: () => props.openPanel?.(),
				onMouseEnter: (event) => { event.currentTarget.style.background = "var(--dsw-alias-interactive-bg-hover)"; },
				onMouseLeave: (event) => { event.currentTarget.style.background = "none"; },
				title,
				"aria-label": title,
				"data-weir-blackboard-pill": "",
				children: [
					react_jsx_runtime.jsx(BlackboardGlyph, { size: 11 }, "icon"),
					react_jsx_runtime.jsx("span", { children: label }, "label")
				]
			});
		}
		// ---- Worktree lanes surfaces ----
		// One model chunk plus one view chunk carry every lane surface; the
		// composition root binds them to the ctx closures below. A session needs
		// no sessionId for the row marker and tool views (the slot's own scope
		// supplies the session), so those wrappers pull the chunks with no gate.
		const loadWorktreeChunks = lazyChunks(() => Promise.all([
			require.async("./client.worktree-view.js"),
			require.async("./client.worktree-model.js")
		]).then((chunks) => {
			chunkDictionaries.register?.("settings.weir.worktree", chunks[1].dictionaries);
			return chunks;
		}));
		/** The views name keys without the namespace prefix ("abandon",
		 * "state_landable"); the dictionaries hold them prefixed
		 * ("worktreeAbandon", "worktreeState_landable"). Hyphens in state names
		 * map to underscores. The seat binds the feature namespace
		 * ("settings.weir.worktree", registered on batch arrival) once apply()
		 * has filled the bridge; props.t is the pre-apply/test fallback. */
		const worktreeKey = (key) => `worktree${key.charAt(0).toUpperCase()}${key.slice(1)}`.replace(/-/g, "_");
		const worktreeT = (t) => (typeof t === "function" ? (key, ...rest) => t(worktreeKey(String(key)), ...rest) : t);
		const worktreeFace = (props, view, model) => ({
			...props,
			t: worktreeT(chunkDictionaries.worktree ?? props.t),
			view,
			model,
			WORKTREE_PROJECTION_KEY: model.WORKTREE_PROJECTION_KEY,
			narrowView: model.narrowView,
			groupLanes: model.groupLanes,
			summaryOf: model.summaryOf,
			needsPolling: model.needsPolling,
			diffLines: model.diffLines,
			ago: model.ago
		});
		/** Session-list marker (U1). */
		function WorktreeRowWrapper(props) {
			const arrival = useChunkArrival(loadWorktreeChunks);
			if (!arrival?.chunks) return null;
			const [view, model] = arrival.chunks;
			return react_jsx_runtime.jsx(view.WorktreeRowMarker, worktreeFace(props, null, model));
		}
		/** Session-header status pill (U2). */
		function WorktreePillWrapper(props) {
			const arrival = useChunkArrival(loadWorktreeChunks, typeof props.sessionId === "string" && props.sessionId !== "");
			if (!arrival?.chunks) return null;
			const [view, model] = arrival.chunks;
			return react_jsx_runtime.jsx(view.WorktreeStatusPill, worktreeFace(props, null, model));
		}
		/** Right-sidebar lanes panel (U3) and its tab body. */
		function WorktreePanelWrapper(props) {
			const arrival = useChunkArrival(loadWorktreeChunks);
			if (!arrival?.chunks) return react_jsx_runtime.jsx("div", { style: settingsLoadingStyle, children: typeof props.t === "function" ? props.t("worktreeLoading") : "" });
			const [view, model] = arrival.chunks;
			return react_jsx_runtime.jsx(view.LanesPanel, worktreeFace(props, view, model));
		}
		/** Conversation tool cards (U6). */
		function WorktreeToolViewWrapper(props) {
			const arrival = useChunkArrival(loadWorktreeChunks);
			if (!arrival?.chunks) return null;
			const [view, model] = arrival.chunks;
			return react_jsx_runtime.jsx(view.WorktreeToolRow, { ...props, t: worktreeT(chunkDictionaries.worktree ?? props.t), model });
		}
		/** Snapshot-store facade with a stable identity: the host caches slot
		 * inject faces on first render, so the settings card's hooks source must
		 * exist before the settings-page chunk arrives; attach() re-points the
		 * facade at the real controller store and notifies subscribers. */
		const createDeferredStore = () => {
			let inner = null;
			const listeners = new Set();
			const publish = () => {
				for (const listener of listeners) listener();
			};
			return {
				getSnapshot: () => inner?.getSnapshot(),
				subscribe: (listener) => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				attach: (store) => {
					if (inner !== null || store == null || typeof store.subscribe !== "function") return;
					inner = store;
					inner.subscribe(publish);
					publish();
				}
			};
		};
		/** The failure reason one chunk-arrival error state names. */
		const describeChunkError = (error) => error instanceof Error ? error.message : String(error);
		const settingsLoadingStyle = { fontSize: "var(--dsw-font-xxs-12-font-size)", lineHeight: "var(--dsw-font-xxs-12-line-height)", color: "var(--dsw-alias-label-secondary)", padding: "10px 0" };
		const settingsLoadFailedStyle = { ...settingsLoadingStyle, color: "var(--dsw-alias-state-error-primary)" };
		// Verbatim copy of the lsp-toggle chunk's projection key: the composer
		// inject closures below read it, and same-package sync require is
		// impossible (the chunk owns the canonical export).
		const LSP_PROJECTION_KEY = "weirLsp";
		// sidebarRight / sidebarRightTabs are OPTIONAL (a shell without the
		// right sidebar keeps every other worktree surface): they are reached
		// through ctx.inject([...]) below, not through this list.
		const inject = ["slots", "locale", "configForms", "remote", "remote.session", "remote.commands", "connection", "layout", "uiConversation"];
		function apply(ctx) {
			const t = ctx.locale.bind(NS);
			// Chunk-carried dictionaries: one registration per feature namespace
			// per apply (a duplicate (namespace, locale) pair throws
			// synchronously), owned by an effect disposer so an HMR unload
			// releases it before any re-registration. The per-apply Set makes a
			// repeated arrival (a second surface of the same feature) a no-op.
			const registeredDictNamespaces = new Set();
			const registerChunkDictionaries = (ns, dictionaries) => {
				const en = dictionaries?.en;
				const zh = dictionaries?.zh;
				// Sentinel chunks in unit tests carry no data face: nothing to register.
				if ((!en || Object.keys(en).length === 0) && (!zh || Object.keys(zh).length === 0)) return;
				if (registeredDictNamespaces.has(ns)) return;
				registeredDictNamespaces.add(ns);
				ctx.effect(() => ctx.locale.register(ns, { zh: zh ?? {}, en: en ?? {} }), `ui-weir-settings: ${ns} dictionaries`);
			};
			chunkDictionaries.register = registerChunkDictionaries;
			chunkDictionaries.lspToggle = ctx.locale.bind("settings.weir.lsp-toggle");
			chunkDictionaries.hashEdit = ctx.locale.bind("settings.weir.hash-edit");
			chunkDictionaries.fileLease = ctx.locale.bind("settings.weir.file-lease");
			chunkDictionaries.fileLeaseTools = ctx.locale.bind("settings.weir.file-lease-tools");
			chunkDictionaries.worktree = ctx.locale.bind("settings.weir.worktree");
			const pageT = ctx.locale.bind("settings.weir.page");
			const capabilityT = ctx.locale.bind("settings.weir.capability");
			const blackboardT = ctx.locale.bind("settings.weir.blackboard");
			// ---- Channel adapters (composition root) ----
			// Every feature read channel below rides one of two carriers through
			// these adapters instead of re-hand-building "POST → unfold the {ok,
			// value} envelope → warn-once on degradation" per site. A channel call
			// NEVER rejects: a carrier throw folds to { ok:false, error:{ code:
			// "call-threw" } }, a failure envelope to call-failed, a missing gateway
			// connection to channel-unavailable — the folded shape the blackboard
			// model chunk's foldRemoteResult used to own chunk-side. Warn-once keeps
			// degradation observable: once per failure shape per page generation (an
			// apply() run), never per render (the silent-fallback lesson). The kind
			// strings, the per-channel method labeling and the documented cold-open
			// "unknown session" silence are byte-identical to the hand-written sites
			// this replaces.
			const createWarnOnce = (label) => {
				const warned = new Set();
				return (kind, method, detail) => {
					if (warned.has(kind)) return;
					warned.add(kind);
					console.warn(`[weir] ${label} degraded (${kind}${method ? `, ${method}` : ""})`, detail ?? "");
				};
			};
			// Raw-gateway carrier (connection.rpc.call("/api", …)) for the endpoints
			// that cannot mount a typed namespace: ctx.remote.$mount's strict-codec
			// gate rejects src-json codecs, and declaring the namespace in inject
			// would park this fiber forever, so these channels ride the raw gateway
			// (zero session-log events). requireValue marks channels whose callers
			// treat an ok envelope with a null value as a failure (capability reads).
			const createGatewayChannel = ({ label, unavailableMessage, warnOnFailure = false, silentFailure = null, requireValue = false, methodOf = (endpoint) => endpoint }) => {
				const warn = createWarnOnce(label);
				return async (endpoint, payload) => {
					const method = methodOf(endpoint);
					let connection = null;
					try { connection = ctx.get?.("connection") ?? null; } catch { connection = null; }
					if (typeof connection?.rpc?.call !== "function") {
						warn("connection-missing", method, null);
						return { ok: false, error: { code: "channel-unavailable", message: unavailableMessage } };
					}
					let result = null;
					try {
						result = await connection.rpc.call("/api", endpoint, payload);
					} catch (callError) {
						if (warnOnFailure) warn("call-threw", method, callError && (callError.stack || callError.message || String(callError)));
						return { ok: false, error: { code: "call-threw", message: callError instanceof Error ? callError.message : String(callError) } };
					}
					if (result?.ok === true && (!requireValue || result.value != null)) return { ok: true, value: result.value };
					const failure = result?.error ?? result ?? null;
					if (warnOnFailure && !silentFailure?.test(String(failure?.message ?? failure ?? ""))) warn("call-failed", method, failure);
					return {
						ok: false,
						error: {
							code: typeof failure?.code === "string" ? failure.code : "call-failed",
							message: typeof failure?.message === "string" ? failure.message : String(failure ?? "unknown"),
						},
					};
				};
			};
			// Plain HTTP carrier (fetch): the weir-* admin endpoints are ordinary
			// JSON POSTs that need no gateway connection and must work inside chunks
			// (a chunk cannot reach ctx.get("connection")). payload === undefined
			// sends NO body (the status endpoints' wire convention); an object
			// payload crosses as a JSON body. The failure fold keeps every extra
			// error field the server sent (e.g. detail) so consumers lose nothing,
			// and defaults the message to the HTTP status exactly like the
			// hand-written sites did. No warn-once here: every HTTP consumer already
			// surfaces failures inline in its own UI (the settings env read keeps
			// its chunk-side warn-once).
			const createHttpChannel = () => {
				return async (endpoint, payload, options) => {
					let response;
					try {
						response = await fetch(endpoint, {
							method: "POST",
							credentials: "include",
							...(payload === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }),
							...(options?.signal ? { signal: options.signal } : {}),
						});
					} catch (cause) {
						return { ok: false, error: { code: "call-threw", message: cause instanceof Error ? cause.message : String(cause) } };
					}
					let parsed = null;
					try {
						parsed = await response.json();
					} catch (cause) {
						return { ok: false, error: { code: "call-threw", message: cause instanceof Error ? cause.message : String(cause) } };
					}
					if (parsed?.ok === true) return { ok: true, value: parsed.value };
					const failure = parsed?.error;
					return {
						ok: false,
						error: {
							...(failure !== null && typeof failure === "object" ? failure : {}),
							code: typeof failure?.code === "string" ? failure.code : "call-failed",
							message: typeof failure?.message === "string" ? failure.message : `HTTP ${response.status}`,
						},
					};
				};
			};
			const httpChannel = createHttpChannel();
			const capabilityChannel = createGatewayChannel({
				label: "capability read",
				// Never surfaces: capabilityRead maps every failure to its fallback.
				unavailableMessage: "the capability channel has no gateway connection",
				warnOnFailure: true,
				// unknown-session at cold open is the DOCUMENTED convergence shape
				// (先空后收敛): the Badge may read before the session's agent is
				// registered; the agent-preset/selected frame refetches and
				// converges. Never warn for it — warns are for failures that would
				// otherwise stay invisible.
				silentFailure: /unknown session/,
				requireValue: true,
				methodOf: (endpoint) => endpoint.split("/")[1] ?? endpoint,
			});
			const blackboardChannel = createGatewayChannel({
				label: "blackboard call",
				unavailableMessage: "the blackboard channel has no gateway connection",
			});
			// Host environment-facts endpoint (src/settings/env-admin.js): read
			// once per settings-page arrival over the HTTP channel. A carrier
			// failure rethrows with the carrier's message; an envelope-level or
			// shape failure throws the malformed marker — the chunk-side
			// warn-once reports either exactly as before.
			const fetchEnvFacts = () => httpChannel("api/weir-settings/env", {}).then((result) => {
				if (result.ok === true && typeof result.value?.platform === "string") return { platform: result.value.platform };
				throw new Error(result.error?.code === "call-threw" ? result.error.message : "malformed environment facts response");
			});
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "ui-weir-settings: dictionaries");
			// Share the UI resource across preload and lazy arrivals. A failed preload
			// is retryable, and consumers only get the UI after its global CSS is installed.
			const hostDocument = globalThis.document;
			const canInstallStyles = hostDocument?.head && typeof hostDocument.createElement === "function";
			let style;
			let live = true;
			const loadSharedUi = lazyChunks(() => require.async("./client.weir-ui.js").then((ui) => {
				if (live && canInstallStyles) {
					style = hostDocument.createElement("style");
					style.setAttribute("data-weir-ui-styles", "");
					style.textContent = ui.WEIR_UI_CSS;
					hostDocument.head.appendChild(style);
				}
				return ui;
			}));
			ctx.effect(() => {
				if (canInstallStyles) loadSharedUi().catch(() => {});
				return () => { live = false; style?.remove(); };
			}, "ui-weir-settings: design-system stylesheet");
			const loadModelPickerChunk = lazyChunks(() => Promise.all([
				require.async("./client.model-picker.js"),
				loadSharedUi(),
			]).then(([picker, ui]) => picker.createModelPicker(ui)));
			const modesNs = "settings.weir.modes";
			const modesT = ctx.locale.bind(modesNs);
			const studioNs = "settings.weir.mode-studio";
			const studioT = ctx.locale.bind(studioNs);
			const modeConnection = { rpc: { call: (...args) => ctx.get("connection").rpc.call(...args) } };
			const loadModeModel = lazyChunks(() => require.async("./client.mode-model.js").then(model => {
				registerChunkDictionaries(modesNs, model.dictionaries);
				return { model, channel: model.createModeChannel(modeConnection) };
			}));
			const loadModeSwitcher = lazyChunks(() => Promise.all([loadModeModel(), loadSharedUi(), require.async("./client.mode-switcher.js")]));
			const loadModeStudio = lazyChunks(() => Promise.all([loadModeModel(), loadSharedUi(), require.async("./client.mode-studio.js")]).then(chunks => {
				registerChunkDictionaries(studioNs, chunks[2].dictionaries);
				return chunks;
			}));
			let modeRevision = 0;
			const modeListeners = new Set();
			const modeRevisions = {
				getSnapshot: () => modeRevision,
				subscribe: listener => { modeListeners.add(listener); return () => modeListeners.delete(listener); },
			};
			const notifyModeRead = () => { modeRevision++; for (const listener of modeListeners) listener(); };
			const executeMode = async (sessionId, target) => {
				const { model } = await loadModeModel();
				await model.executeMode(ctx.remote.commands, sessionId, target);
				notifyModeRead();
			};
			const modePinFace = lazyChunks(() => Promise.all([loadModeModel(), loadSharedUi()]).then(([{ model, channel }, ui]) => ({ model, channel, ui, execute: executeMode, t: modesT })));
			const manageModes = () => {
				// DSH's settings shell shares this already-created root store across
				// launchers. Do not replace settings.launcher (the Account menu).
				const shell = ctx.slots.entriesOfSlot("sidebar.settings")[0]?.store;
				const actions = shell?.create()?.actions;
				if (!actions?.openSection) throw new Error("Settings section navigation unavailable.");
				actions.openSection(MODES_SECTION_ID);
			};
			function resolveSlashSkillPin(sessionId) {
				try {
					const sessions = ctx.get("sessions");
					if (sessions?.subagentAddress?.(sessionId) !== undefined) return;
					const actx = sessions?.scope?.(sessionId);
					const controller = actx && ctx.get("inputTriggers")?.sessionOf?.(actx);
					if (typeof actx?.bail !== "function" || typeof controller?.dismiss !== "function") return;
					const snap = controller.menu?.getSnapshot?.();
					if (snap?.open !== true || snap.hit?.trigger !== "/" || snap.highlight?.source !== "skill" || !Array.isArray(snap.groups)) return;
					const { span } = snap.hit;
					if (![span?.start, span?.end, span?.draftRev, snap.highlight.index].every(value => Number.isSafeInteger(value) && value >= 0) || span.start >= span.end) return;
					const group = snap.groups.find(group => group?.source === "skill");
					const candidate = group?.status === "ready" && Array.isArray(group.items) ? group.items[snap.highlight.index] : undefined;
					if (!candidate || candidate.drill === true) return;
					const { name } = candidate;
					return { name, consume: () => {
						try {
							// The host shell atomically compares draftRev and removes exactly this range.
							if (actx.bail(actx, "slash/input-consume-token", { guard: { kind: "span", span } }) !== true) return false;
							controller.dismiss();
							return true;
						} catch { return false; }
					} };
				} catch { return undefined; }
			}
			function ModeSwitcherWrapper(props) {
				const preset = typeof props.useProjection === "function" ? props.useProjection("agentPreset") : undefined;
				const enabled = Boolean(props.sessionId) && (preset === undefined || preset === "weir" || preset === "weir-creative");
				const arrival = useChunkArrival(loadModeSwitcher, enabled);
				if (!enabled || !arrival?.chunks) return null;
				const [{ model, channel }, ui, { ModeSwitcher }] = arrival.chunks;
				return react_jsx_runtime.jsx(ModeSwitcher, { ...props, model, ui, channel, t: modesT, execute: executeMode, manage: manageModes, revisions: modeRevisions, slashSkillPin: resolveSlashSkillPin }, props.sessionId);
			}
			const noSessions = { getSnapshot: () => undefined, subscribe: () => () => {} };
			let sessionList = noSessions;
			ctx.inject?.(["sessions"], scope => { sessionList = scope.sessions.list; return () => { sessionList = noSessions; }; });
			const getModeSession = () => ctx.remote.session;
			function ModeStudioWrapper(props) {
				const arrival = useChunkArrival(loadModeStudio);
				const picker = useChunkArrival(loadModelPickerChunk);
				const list = react.useSyncExternalStore(sessionList.subscribe, sessionList.getSnapshot);
				if (!arrival?.chunks) return react_jsx_runtime.jsx("div", { role: "status", children: props.t(arrival?.error ? "modesLoadFailed" : "modesLoading") });
				const [{ model, channel }, ui, { ModeStudio }] = arrival.chunks;
				const sessionId = model.mainSessionOf(list);
				const translate = key => Object.hasOwn(model.dictionaries.en, key) ? modesT(key) : studioT(key);
				return react_jsx_runtime.jsx(ModeStudio, { title: props.t("modesTitle"), model, ui, t: translate, channel, sessionId,
					picker: picker?.chunks, getSession: getModeSession, onCatalogChanged: notifyModeRead }, sessionId ?? "profile");
			}
			// Web notification delivery: the page half of "notify as DeepSeek Harness".
			// It long-polls the host for notes the host decided to send and shows
			// them as web notifications. Started here (not from the settings page) so
			// notifications work whether or not settings is open; a failed chunk load
			// just means the host falls back to the system command.
			ctx.effect(() => {
				let delivery = null;
				let live = true;
				loadNotifyWebChunk().then((chunk) => {
					// The delivery env is the page's global scope plus the HTTP channel
					// adapter (env injection face; the chunk never touches fetch itself).
					if (live) delivery = chunk.startWebDelivery(Object.assign(Object.create(globalThis), { channel: httpChannel }));
				}, () => {});
				return () => {
					live = false;
					delivery?.stop();
				};
			}, "ui-weir-settings: web notification delivery");
			// Per-session LSP toggle in the conversation composer bar (next to
			// the model selector; visible in blank and active sessions alike —
			// the session-header utilities slot only renders once the session
			// has content). Renders nothing while the `lsp` command is absent
			// (capability gate off).
			ctx.effect(() => ctx.slots.inject("conversation.input.right", () => ctx.slots.register({
				name: "conversation.input.right",
				id: "weir-lsp-toggle",
				order: 100,
				locale: NS,
				inject: (sessionId) => {
					if (!sessionId) return {};
					return {
						sessionId,
						toggleLsp: async (enabled) => {
							if (!ctx.remote.commands?.execute) return "unknown command: /lsp";
							const result = await ctx.remote.commands.execute(sessionId, `/lsp ${enabled ? "on" : "off"}`, []);
							if (!result.ok) return `${result.error.message} (${result.error.code})`;
							if (result.value === undefined) return "unknown command: /lsp";
							return null;
						},
						fetchLspState: async () => {
							if (!ctx.remote.session?.projections) return undefined;
							const result = await ctx.remote.session.projections({ sessionId });
							return result.ok ? result.value?.[LSP_PROJECTION_KEY]?.enabled : undefined;
						},
						commandsList: (sid) => {
							if (!ctx.remote.commands?.list) return Promise.resolve([]);
							return ctx.remote.commands.list(sid).then((result) => (result.ok ? result.value : []));
						}
					};
				}
			}, LspToggleWrapper)), "ui-weir-settings: lsp session switch");
			// Keyed conversation view: hash_edit renders as a diff panel. Its own
			// effect scope: a slot-registration failure must not take down the
			// settings page or the LSP toggle. The wrapper registers under the
			// literal key (no chunk pull just to register); it renders the generic
			// flattened input/output body until the view+model chunks arrive.
			ctx.effect(() => ctx.slots.inject("tool.call.toolview", () => ctx.slots.register({
				name: "tool.call.toolview",
				key: "hash_edit",
				locale: NS
			}, HashEditToolView)), "ui-weir-settings: hash_edit toolview");
			// File-lease ownership entry (edit-lock rebuild D13): the read-only
			// badge of the file-lease feature. It carries NO action verb and no
			// command bridge — every ownership state resolves by itself (turn end,
			// expiry, negotiation) — and its single read is the read-only view
			// endpoint, so nothing in this surface can write to the conversation.
			ctx.effect(() => ctx.slots.inject("conversation.input.right", () => ctx.slots.register({
				name: "conversation.input.right",
				id: "weir-file-lease",
				order: 101,
				locale: NS,
				inject: (sessionId) => {
					if (!sessionId) return {};
					return {
						sessionId,
						// Structured view: read-only, never written to the conversation.
						fetchView: async () => {
							const result = await httpChannel("api/weir-edit-lock/view", { sessionId });
							if (!result.ok) throw new Error(result.error.message);
							return result.value;
						}
					};
				}
			}, FileLeaseBadgeWrapper)), "ui-weir-settings: file lease badge");
			// ---- Worktree lane surfaces ----
			// Each surface registers in its own effect so one failure cannot take
			// down the others (same discipline as the hash_edit view). Reads go to
			// the read-only view endpoint (never into the conversation log);
			// mutations are /worktree commands, so every human action is recorded.
			// The GUI language rides along so the host writes its decision cards
			// (merge / cleanup / abandon) in the language the user reads.
			const activeLocale = () => {
				try {
					return ctx.locale?.getSnapshot?.()?.active;
				} catch {
					return undefined;
				}
			};
			const worktreeView = async (sessionId) => {
				const result = await httpChannel("api/weir-worktree/view", { sessionId, locale: activeLocale() });
				if (!result.ok) throw new Error(result.error.message);
				return result.value;
			};
			const worktreeDiff = async (sessionId, lane) => {
				const result = await httpChannel("api/weir-worktree/diff", { sessionId, lane });
				if (!result.ok) throw new Error(result.error.message);
				return result.value?.diff ?? "";
			};
			const worktreeRun = async (sessionId, line) => {
				if (!ctx.remote.commands?.execute) return { kind: "error", text: "unknown command: /worktree" };
				const result = await ctx.remote.commands.execute(sessionId, `/worktree ${line}`, []);
				if (!result.ok) return { kind: "error", text: `${result.error.message} (${result.error.code})` };
				if (result.value === undefined) return { kind: "error", text: "unknown command: /worktree" };
				return result.value.result;
			};
			const worktreeCommandsList = (sid) => {
				if (!ctx.remote.commands?.list) return Promise.resolve([]);
				return ctx.remote.commands.list(sid).then((result) => (result.ok ? result.value : []));
			};
			// U1: session list row marker. Root-scoped list slot whose entries
			// receive the sessionId through their own props.
			ctx.effect(() => ctx.slots.inject("sidebar.session.row.leading", () => ctx.slots.register({
				name: "sidebar.session.row.leading",
				id: "weir-worktree-marker",
				order: 30,
				locale: NS,
				inject: (sessionId) => (sessionId ? { sessionId } : {})
			}, WorktreeRowWrapper)), "ui-weir-settings: worktree session marker");
			// U2: session header pill (click opens the panel).
			ctx.effect(() => ctx.slots.inject("conversation.session.header.utilities", () => ctx.slots.register({
				name: "conversation.session.header.utilities",
				id: "weir-worktree-pill",
				order: 10,
				locale: NS,
				inject: (sessionId) => (sessionId ? {
					sessionId,
					fetchView: () => worktreeView(sessionId),
					commandsList: () => worktreeCommandsList(sessionId),
					openPanel: () => {
						try { ctx.get("sidebarRight")?.openTab?.("weir-worktrees"); } catch { /* no sidebar in this shell */ }
					}
				} : {})
			}, WorktreePillWrapper)), "ui-weir-settings: worktree header pill");
			// U6: one keyed tool view per lane tool (six), all backed by the same chunk.
			for (const toolName of ["worktree_open", "worktree_check", "worktree_land", "worktree_cleanup", "worktree_abandon", "worktree_watch", "worktree_scope"]) {
				ctx.effect(() => ctx.slots.inject("tool.call.toolview", () => ctx.slots.register({
					name: "tool.call.toolview",
					key: toolName,
					locale: NS
				}, WorktreeToolViewWrapper)), `ui-weir-settings: ${toolName} toolview`);
			}
			// U3: the lanes panel as a right-sidebar page tab. Registered only
			// where the sidebar right package is mounted (optional inject), so a
			// composition without it keeps every other surface.
			ctx.inject?.(["sidebarRightTabs"], (sidebarScope) => {
				const tabId = "weir-worktrees";
				const kind = "weir-worktrees";
				sidebarScope.effect(() => sidebarScope.sidebarRightTabs.register({
					id: tabId,
					kind,
					priority: "extension",
					title: () => sidebarScope.locale.bind(NS)("worktreeTabLabel"),
					guide: [{
						id: "worktree",
						order: 30,
						title: () => sidebarScope.locale.bind(NS)("worktreeGuideTitle"),
						description: () => sidebarScope.locale.bind(NS)("worktreeGuideDescription"),
						icon: WorktreeGlyph
					}]
				}), "ui-weir-settings: worktree tab type");
				sidebarScope.effect(() => sidebarScope.slots.register({
					name: "sidebar.right.pane.tab",
					key: tabId,
					locale: NS,
					inject: (sessionId) => (sessionId ? {
						sessionId,
						fetchView: () => worktreeView(sessionId),
						fetchDiff: (lane) => worktreeDiff(sessionId, lane),
						runWorktree: (line) => worktreeRun(sessionId, line),
						commandsList: () => worktreeCommandsList(sessionId)
					} : {})
				}, WorktreePanelWrapper), "ui-weir-settings: worktree panel body");
				sidebarScope.effect(() => sidebarScope.slots.register({
					name: "sidebar.right.pane.tab.title",
					key: tabId,
					locale: NS
				}, tabChipTitle(WorktreeGlyph)), "ui-weir-settings: worktree tab title");
			});
			// Session capability Badge in the composer bar (12.1): order 95, next
			// to the LSP toggle (order 100). The wrapper registers synchronously
			// (single ./client apply exit); the view and model chunks load lazily,
			// and the pure draft/identity model stays DOM-free.
			// The commands registry normalizes results to {kind, text} — structured
			// payloads ride as JSON text. Unwrap the remote envelope ({ok, value}
			// with value being either the settled {commandId, result} or the
			// normalized result itself) and parse.
			const capabilityPayload = async (sid, line, parseErrorText = false) => {
				if (!ctx.remote.commands?.execute) return null;
				try {
					const result = await ctx.remote.commands.execute(sid, line, []);
					if (!result.ok) return null;
					let settled = result.value;
					if (settled && typeof settled === "object" && settled.result && typeof settled.result === "object") settled = settled.result;
					if (settled?.kind !== "success" || typeof settled.text !== "string") {
						// Preset/default verbs (D2): a domain failure also travels as a
						// JSON status object in a kind:error text ({status:'no-workspace'},
						// {status:'rejected', reason}) — the preset surface opts into
						// parsing it so it can categorize instead of collapsing to a
						// bare null.
						if (parseErrorText && settled?.kind === "error" && typeof settled.text === "string") {
							try { return JSON.parse(settled.text); } catch { return null; }
						}
						return null;
					}
					return JSON.parse(settled.text);
				} catch {
					return { error: true };
				}
			};
			// Read channel (silent-capability-reads): the Badge/panel READ verbs
			// travel as RAW gateway calls over the shared connection —
			// POST /api/weirCapabilities/<method> with an { args } payload,
			// answered with a RemoteResult envelope ({ ok, value } / { ok: false,
			// error }). Deliberately NO typed namespace mount: $mount registers
			// the namespace service on a root-sibling fiber that cordis hides
			// from this plugin behind the inject gate ("cannot get property
			// without inject" — empirically hit), and declaring the namespace in
			// inject would park this fiber forever (the mount it waits for would
			// have to run inside this very apply). The raw channel needs no
			// client-side registration, and the host gateway claims the endpoint
			// from its own typert registry (curl-verified against the live
			// desktop: a real receipt for a live session). There is deliberately
			// NO command-channel fallback: a fallback would resurrect the
			// command/run + command/done log noise. A missing connection or a
			// failed call maps to the existing degraded semantics (receipt →
			// null → "Capabilities n/a"; listing/conditions → { error: true }).
			//
			// The warn-once degradation (kind strings, unknown-session silence) now
			// lives in the capability channel adapter (composition root, above);
			// this read keeps only its endpoint and its fallback semantics.
			const capabilityRead = async (method, sid, fallback) => {
				const result = await capabilityChannel(`weirCapabilities/${method}`, { args: { sessionId: sid } });
				return result.ok === true ? result.value : fallback;
			};
			const capabilityMutation = async (method, sid, request) => {
				const result = await capabilityChannel(`weirCapabilityMutations/${method}`, { args: { sessionId: sid, request } });
				if (result.ok === true) return result.value;
				return { status: result.error?.code ?? "call-failed", saved: false, error: result.error ?? { code: "call-failed", message: "MCP mutation failed" } };
			};
			// The presets & workspace-default view is its own chunk, pulled only
			// when the Presets view is first selected (D3) — the composition root
			// owns every require.async specifier (no chunk-to-chunk waterfall).
			const loadCapabilityPresetsChunk = lazyChunks(() => require.async("./client.capability-presets.js"));
			// One verb face shared by the composer Badge slot and the right-sidebar
			// capabilities panel (D1): both mounts drive the same view tree with
			// the same data sources (reads via the weirCapabilities remote,
			// mutations and preset verbs via the /capabilities command surface).
			const capabilityVerbs = (sessionId) => ({
				sessionId,
				loadModePin: () => modePinFace(),
				fetchReceipt: (sid) => capabilityRead("receipt", sid, null),
				fetchSkillPaths: (sid) => capabilityRead("skillPaths", sid, {
					status: "unavailable", saved: false, revision: 0, paths: [],
					error: { code: "unavailable", message: "Skill scan paths are unavailable." }
				}),
				// Forwarded host events arrive via ctx.remote.$on — NOT a
				// remote.session.subscribe (that API does not exist; the old
				// wiring silently never subscribed, which is why cold sessions
				// never converged and Badge state went stale until a remount).
				// The event's first arg is the session id; the Badge model
				// matches on a { sessionId } frame shape.
				subscribeFrames: (callback) => {
					if (typeof ctx.remote?.$on !== "function") return undefined;
					try {
						return ctx.remote.$on("agent-preset/selected", (sid) => callback({ sessionId: sid }));
					} catch { return undefined; }
				},
				// The panel distinguishes loading (promise pending) from failure
				// (explicit error surface) — a null payload maps to the error state.
				applySelection: async (sid, draft) => {
					const response = await capabilityPayload(sid, `/capabilities apply ${JSON.stringify(draft)}`, true);
					notifyModeRead();
					return response;
				},
				mcpAdd: (sid, spec) => capabilityPayload(sid, `/capabilities mcp-add ${JSON.stringify(spec)}`),
				mcpPreview: (sid, request) => capabilityMutation("mutate", sid, request),
				mcpMutate: (sid, request) => capabilityMutation("mutate", sid, request),
				mcpBatch: (sid, request) => capabilityMutation("batch", sid, request),
				skillPathAdd: (sid, request) => capabilityMutation("skillPathAdd", sid, request),
				skillPathRemove: async (sid, request) => {
					const response = await capabilityMutation("skillPathRemove", sid, request);
					if (response.saved) notifyModeRead();
					return response;
				},
				fetchListing: (sid) => capabilityRead("list", sid, { error: true }),
				fetchConditions: (sid) => capabilityRead("conditions", sid, { error: true }),
				// The manager forwards only its established props. Adapt the lazy view
				// at this boundary to supply row verbs without changing its chunk.
				loadPresets: () => loadCapabilityPresetsChunk().then((chunk) => ({
					...chunk,
					CapabilityPresetsView: (props) => react_jsx_runtime.jsx(chunk.CapabilityPresetsView, {
						...props,
						presetRename: (sid, spec) => capabilityPayload(sid, `/capabilities preset-rename ${JSON.stringify(spec)}`, true),
						presetResave: (sid, spec) => capabilityPayload(sid, `/capabilities preset-resave ${JSON.stringify(spec)}`, true)
					})
				})),
				fetchPresets: (sid) => capabilityRead("presets", sid, { error: true }),
				presetSave: (sid, spec) => capabilityPayload(sid, `/capabilities preset-save ${JSON.stringify(spec)}`, true),
				presetLoad: (sid, spec) => capabilityPayload(sid, `/capabilities preset-load ${JSON.stringify(spec)}`, true),
				presetDelete: (sid, spec) => capabilityPayload(sid, `/capabilities preset-delete ${JSON.stringify(spec)}`, true),
				presetExport: (sid, spec) => capabilityPayload(sid, `/capabilities preset-export ${JSON.stringify(spec)}`, true),
				presetImport: (sid, spec) => capabilityPayload(sid, `/capabilities preset-import ${JSON.stringify(spec)}`, true),
				defaultGet: (sid) => capabilityRead("defaultGet", sid, { error: true }),
				defaultSave: (sid, spec) => capabilityPayload(sid, `/capabilities default-save ${JSON.stringify(spec)}`, true),
				defaultClear: (sid, spec) => capabilityPayload(sid, `/capabilities default-clear ${JSON.stringify(spec ?? {})}`, true)
			});
			// True once the right-sidebar package mounted the capabilities tab
			// (the optional inject below ran); the Badge's openPanel verb exists
			// only then — without it the Badge falls back to its composer popover.
			const capabilityDictionaries = (model, panel) => ({
				en: { ...model.dictionaries?.en, ...model.mcpDictionaries?.en, ...panel.dictionaries?.en },
				zh: { ...model.dictionaries?.zh, ...model.mcpDictionaries?.zh, ...panel.dictionaries?.zh }
			});
			let capabilitySidebarTab = false;
			const CapabilityBadgeWrapper = (props) => {
				const [impl, setImpl] = react.useState(null);
				react.useEffect(() => {
					let alive = true;
					Promise.all([
						require.async("./client.capability-badge.js"),
						require.async("./client.capability-model.js"),
						require.async("./client.capability-manager.js"),
						require.async("./client.mcp-manager.js").catch(() => null),
					]).then(([badge, model, panel, mcp]) => {
						registerChunkDictionaries("settings.weir.capability", capabilityDictionaries(model, panel));
						if (alive) setImpl(() => {
							// The Badge chunk's established prop bridge is intentionally unchanged.
							// Bind the new verbs once at this composition-root adapter so the
							// composer popover and sidebar drive the identical path child.
							const Panel = (panelProps) => react_jsx_runtime.jsx(panel.CapabilityManagerPanel, {
								...panelProps,
								subscribeFrames: props.subscribeFrames,
								fetchSkillPaths: props.fetchSkillPaths,
								skillPathAdd: props.skillPathAdd,
								skillPathRemove: props.skillPathRemove,
								loadModePin: props.loadModePin,
								useProjection: props.useProjection,
								key: props.sessionId,
							});
							return { Badge: badge.CapabilityBadge, model, Panel, McpManagerView: mcp?.McpManagerView, McpManagerBoundary: mcp?.McpManagerBoundary };
						});
					});
					return () => { alive = false; };
				}, [props.sessionId]);
				if (!impl) return null;
				return react_jsx_runtime.jsx(impl.Badge, { ...props, t: capabilityT, model: impl.model, ManagerPanel: impl.Panel, McpManagerView: impl.McpManagerView, McpManagerBoundary: impl.McpManagerBoundary });
			};
			ctx.effect(() => ctx.slots.inject("conversation.input.right", () => ctx.slots.register({
				name: "conversation.input.right",
				id: "weir-capability-badge",
				order: 95,
				locale: NS,
				inject: (sessionId) => {
					if (!sessionId) return {};
					return {
						...capabilityVerbs(sessionId),
						// D4: with a mounted sidebar tab, activation opens the dedicated
						// capabilities panel; the lookup stays call-time like the
						// worktree pill's (the shell service may come and go).
						...(capabilitySidebarTab ? {
							openPanel: () => {
								try { ctx.get("sidebarRight")?.openTab?.("weir-capabilities"); } catch { /* no sidebar in this shell */ }
							}
						} : {})
					};
				}
			}, CapabilityBadgeWrapper)), "ui-weir-settings: capability badge");
			// U-cap: the capabilities panel as a right-sidebar tab (D1). Same
			// optional-inject pattern as the worktree panel: a shell without the
			// sidebar right package skips the whole block, capabilitySidebarTab
			// stays false, and the Badge keeps its popover fallback with the same
			// view tree.
			const loadCapabilityPanelChunks = lazyChunks(() => Promise.all([
				require.async("./client.capability-model.js"),
				require.async("./client.capability-manager.js"),
				require.async("./client.mcp-manager.js").catch(() => null),
			]).then((chunks) => {
				registerChunkDictionaries("settings.weir.capability", capabilityDictionaries(chunks[0], chunks[1]));
				return chunks;
			}));
			function CapabilityPanelWrapper(props) {
				const arrival = useChunkArrival(loadCapabilityPanelChunks, typeof props.sessionId === "string" && props.sessionId !== "");
				if (!arrival?.chunks) return react_jsx_runtime.jsx("div", { style: settingsLoadingStyle, children: typeof props.t === "function" ? props.t("capability.loading") : "" });
				const [model, panel, mcp] = arrival.chunks;
				// The same view tree the composer popover renders — the sidebar is
				// just the outer frame (D1). No onClose: the pane chrome owns closing.
				return react_jsx_runtime.jsx(panel.CapabilityManagerPanel, { ...props, t: capabilityT, model, shell: "sidebar", McpManagerView: mcp?.McpManagerView, McpManagerBoundary: mcp?.McpManagerBoundary }, props.sessionId);
			}
			ctx.inject?.(["sidebarRightTabs"], (sidebarScope) => {
				capabilitySidebarTab = true;
				const tabId = "weir-capabilities";
				sidebarScope.effect(() => sidebarScope.sidebarRightTabs.register({
					id: tabId,
					kind: "weir-capabilities",
					priority: "extension",
					title: () => sidebarScope.locale.bind(NS)("capabilityTabLabel"),
					guide: [{
						id: "capabilities",
						order: 40,
						title: () => sidebarScope.locale.bind(NS)("capabilityGuideTitle"),
						description: () => sidebarScope.locale.bind(NS)("capabilityGuideDescription"),
						icon: CapabilityGlyph
					}]
				}), "ui-weir-settings: capability tab type");
				sidebarScope.effect(() => sidebarScope.slots.register({
					name: "sidebar.right.pane.tab",
					key: tabId,
					locale: NS,
					inject: (sessionId) => (sessionId ? capabilityVerbs(sessionId) : {})
				}, CapabilityPanelWrapper), "ui-weir-settings: capability panel body");
				sidebarScope.effect(() => sidebarScope.slots.register({
					name: "sidebar.right.pane.tab.title",
					key: tabId,
					locale: NS
				}, tabChipTitle(CapabilityGlyph)), "ui-weir-settings: capability tab title");
			});
			// ---- Session blackboard panel (slice 2, tasks 2.3/2.4) ----
			// The board data channel is the plugin-owned typert remote
			// (src/blackboard/remote.js): hand-written src-json contributions
			// cannot ride ctx.remote.$mount (its strict-codec gate rejects
			// src-json codecs), so the panel calls the RAW gateway exactly like
			// the capability reads — POST /api/weirBlackboard/<method>,
			// answered with the RemoteResult envelope, zero session log. The
			// pinned wire shape ({ agentId, args }) stays owned by the model
			// chunk's channel factory; the carrier, the envelope folding and the
			// warn-once degradation live in the blackboard channel adapter
			// (composition root, above).
			const loadBlackboardPanelChunks = lazyChunks(() => Promise.all([
				require.async("./client.blackboard-model.js"),
				require.async("./client.blackboard-panel.js")
			]).then((chunks) => {
				registerChunkDictionaries("settings.weir.blackboard", chunks[0].dictionaries);
				return chunks;
			}));
			function BlackboardPanelWrapper(props) {
				const arrival = useChunkArrival(loadBlackboardPanelChunks, typeof props.sessionId === "string" && props.sessionId !== "");
				if (!arrival?.chunks) return react_jsx_runtime.jsx("div", { style: settingsLoadingStyle, children: typeof props.t === "function" ? props.t("blackboard.loading") : "" });
				const [model, panel] = arrival.chunks;
				return react_jsx_runtime.jsx(panel.BlackboardPanel, { ...props, t: blackboardT, model });
			}
			// The blackboard panel as a right-sidebar tab — the same optional-
			// inject pattern as the worktree/capability panels: a shell without
			// the sidebar right package skips the whole block.
			ctx.inject?.(["sidebarRightTabs"], (sidebarScope) => {
				const tabId = "weir-blackboard";
				sidebarScope.effect(() => sidebarScope.sidebarRightTabs.register({
					id: tabId,
					kind: "weir-blackboard",
					priority: "extension",
					title: () => sidebarScope.locale.bind(NS)("blackboardTabLabel"),
					guide: [{
						id: "blackboard",
						order: 50,
						title: () => sidebarScope.locale.bind(NS)("blackboardGuideTitle"),
						description: () => sidebarScope.locale.bind(NS)("blackboardGuideDescription"),
						icon: BlackboardGlyph
					}]
				}), "ui-weir-settings: blackboard tab type");
				sidebarScope.effect(() => sidebarScope.slots.register({
					name: "sidebar.right.pane.tab",
					key: tabId,
					locale: NS,
					inject: (sessionId) => (sessionId ? { sessionId, callBoard: blackboardChannel } : {})
				}, BlackboardPanelWrapper), "ui-weir-settings: blackboard panel body");
				sidebarScope.effect(() => sidebarScope.slots.register({
					name: "sidebar.right.pane.tab.title",
					key: tabId,
					locale: NS
				}, tabChipTitle(BlackboardGlyph)), "ui-weir-settings: blackboard tab title");
			});
			// Blackboard quick entry in the session header utilities row (D2):
			// order 20, after the worktree pill (order 10). A shell without the
			// sidebar right package keeps the button; openPanel then no-ops.
			ctx.effect(() => ctx.slots.inject("conversation.session.header.utilities", () => ctx.slots.register({
				name: "conversation.session.header.utilities",
				id: "weir-blackboard-pill",
				order: 20,
				locale: NS,
				inject: (sessionId) => (sessionId ? {
					sessionId,
					openPanel: () => {
						try { ctx.get("sidebarRight")?.openTab?.("weir-blackboard"); } catch { /* no sidebar in this shell */ }
					}
				} : {})
			}, BlackboardPill)), "ui-weir-settings: blackboard header pill");
			// Edit-lock conversation cards (edit-lock-tool-cards D2): one keyed,
			// read-only tool view per edit_lock_* tool, each in its own effect so
			// one registration failure cannot take down the others. Registration
			// pulls no chunk; the wrapper renders a title+paths placeholder first.
			for (const toolName of FILE_LEASE_TOOL_NAMES) {
				ctx.effect(() => ctx.slots.inject("tool.call.toolview", () => ctx.slots.register({
					name: "tool.call.toolview",
					key: toolName,
					locale: NS
				}, fileLeaseToolView(toolName))), `ui-weir-settings: ${toolName} toolview`);
			}
			const tasteT = ctx.locale.bind("settings.weir.taste");
			let tasteNoticeKeys;
			const loadTasteModel = lazyChunks(() => require.async("./client.taste-model.js").then(model => {
				registerChunkDictionaries("settings.weir.taste", model.dictionaries);
				tasteNoticeKeys = model.NOTICE_KEYS;
				return model;
			}));
			// Top-level Settings section (same place as dsh-web-kimi and the
			// built-in General/Models sections), with a nested item slot
			// hosting the form — the single Weir settings entry.
			ctx.effect(() => ctx.configForms.whileServed([WEIR_NS], () => {
				const scope = ctx.configForms.get(WEIR_NS);
				// The settings page arrives as package-local chunks in one
				// parallel batch (started lazily on the first surface open). The
				// form controller is constructed here on arrival — never inside the
				// react tree — and disposed with this serve generation; the slot
				// inject faces (cached by the host on first render) carry a
				// stable deferred store plus delegating actions.
				let controller = null;
				let routingController = null;
				let tasteController = null;
				let serving = true;
				const deferredStore = createDeferredStore();
				const routingDeferredStore = createDeferredStore();
				const tasteDeferredStore = createDeferredStore();
				const routingCardFace = {
					hooks: { weirSettingsCard: routingDeferredStore },
					edit: (field, text) => routingController?.inject().edit(field, text),
					resetField: (field) => routingController?.inject().resetField(field),
					save: (...args) => routingController?.inject().save(...args),
					discard: () => routingController?.inject().discard(),
					dismissRestartReminder: () => routingController?.inject().dismissRestartReminder(),
					getSession: () => ctx.remote.session
				};
				const tasteCardFace = {
					hooks: { weirSettingsCard: tasteDeferredStore },
					edit: (field, text) => tasteController?.inject().edit(field, text),
					resetField: (field) => tasteController?.inject().resetField(field),
					save: (...args) => tasteController?.inject().save(...args),
					discard: () => tasteController?.inject().discard(),
					dismissRestartReminder: () => tasteController?.inject().dismissRestartReminder(),
					getSession: () => ctx.remote.session
				};
				const cardFace = {
					hooks: { weirSettingsCard: deferredStore },
					edit: (field, text) => controller?.inject().edit(field, text),
					resetField: (field) => controller?.inject().resetField(field),
					save: (...args) => controller?.inject().save(...args),
					discard: () => controller?.inject().discard(),
					dismissRestartReminder: () => controller?.inject().dismissRestartReminder(),
					getSession: () => ctx.remote.session
				};
				let arrival = null;
				// Picker arrival stays separate from the settings batch so a picker
				// failure only degrades the rows that use it.
				const ensureSettingsChunks = () => {
					if (arrival === null) {
						arrival = Promise.all([
							require.async("./client.settings-page.js"),
							require.async("./client.chain-editor.js"),
							require.async("./client.robash-editor.js"),
							require.async("./client.disabled-categories-editor.js"),
							require.async("./client.lsp-panel.js"),
							require.async("./client.chain-model.js"),
							require.async("./client.robash-model.js"),
							require.async("./client.lsp-model.js"),
							require.async("./client.notify-permissions.js"),
							loadTasteModel()
						]).then(([settingsPage, chainEditor, robashEditor, disabledCategoriesEditor, lspPanel, chainModel, robashModel, lspModel, notifyPermissions, tasteModel]) => {
							// The whole settings card tree shares one t (the page
							// namespace): every batch chunk's data face merges into ONE
							// registration — a duplicate (namespace, locale) pair would
							// throw, so per-feature namespaces are not an option here.
							const pageDictionaries = { en: {}, zh: {} };
							for (const chunk of [settingsPage, chainModel, robashModel, lspModel, disabledCategoriesEditor, notifyPermissions]) {
								Object.assign(pageDictionaries.en, chunk.dictionaries?.en);
								Object.assign(pageDictionaries.zh, chunk.dictionaries?.zh);
							}
							registerChunkDictionaries("settings.weir.page", pageDictionaries);
							if (serving) {
								controller = new settingsPage.WeirCardController(scope, { settingsBus, getSession: () => ctx.remote.session, fetchEnv: fetchEnvFacts }, "main");
								deferredStore.attach(controller.store);
								routingController = new settingsPage.WeirCardController(scope, { settingsBus, getSession: () => ctx.remote.session, fetchEnv: fetchEnvFacts }, "routing");
								routingDeferredStore.attach(routingController.store);
								tasteController = new settingsPage.WeirCardController(scope, { settingsBus, getSession: () => ctx.remote.session, fetchEnv: fetchEnvFacts }, "taste");
								tasteDeferredStore.attach(tasteController.store);
							}
							// Editor components pre-bound with their model chunks,
							// created once per arrival so their identity is stable
							// across re-renders (no remount of an open editor).
							const editors = {
								ChainEditorField: (editorProps) => react_jsx_runtime.jsx(chainEditor.ChainEditorField, { ...editorProps, model: chainModel }),
								TasteChainEditorField: (editorProps) => react_jsx_runtime.jsx(chainEditor.TasteChainEditorField, { ...editorProps, parseSidecarChain: tasteModel.parseSidecarChain, serializeSidecarChain: tasteModel.serializeSidecarChain }),
								RobashListEditorField: (editorProps) => react_jsx_runtime.jsx(robashEditor.RobashListEditorField, { ...editorProps, model: robashModel }),
								DisabledCategoriesEditorField: (editorProps) => react_jsx_runtime.jsx(disabledCategoriesEditor.DisabledCategoriesEditorField, editorProps),
								LspManagerField: (editorProps) => react_jsx_runtime.jsx(lspPanel.LspManagerField, { ...editorProps, model: lspModel, channel: httpChannel }),
								// The HTTP channel adapter reaches every fetch-talking editor
								// through the same prop (composition-root injection: a chunk
								// never builds its own carrier).
								NotifyPermissionsField: (editorProps) => react_jsx_runtime.jsx(notifyPermissions.NotifyPermissionsField, { ...editorProps, channel: httpChannel })
							};
							return { settingsPage, editors };
						}, (error) => {
							// Failure is not memoized: re-entering the surface retries.
							arrival = null;
							throw error;
						});
					}
					return arrival;
				};
				function SettingsSectionWrapper(props) {
					const sectionArrival = useChunkArrival(ensureSettingsChunks);
					if (sectionArrival?.chunks) {
						return react_jsx_runtime.jsx(sectionArrival.chunks.settingsPage.WeirSection, { renderSlot: props.renderSlot });
					}
					if (sectionArrival?.error) {
						return react_jsx_runtime.jsx("div", { style: settingsLoadFailedStyle, children: `${props.t("loadFailed")} ${describeChunkError(sectionArrival.error)}` });
					}
					return react_jsx_runtime.jsx("div", { style: settingsLoadingStyle, children: props.t("loading") });
				}
				function RoutingSectionWrapper(props) {
					const sectionArrival = useChunkArrival(ensureSettingsChunks);
					if (sectionArrival?.chunks) {
						return react_jsx_runtime.jsx(sectionArrival.chunks.settingsPage.WeirSection, { renderSlot: props.renderSlot, slot: ROUTING_ITEM_SLOT });
					}
					if (sectionArrival?.error) {
						return react_jsx_runtime.jsx("div", { style: settingsLoadFailedStyle, children: `${props.t("loadFailed")} ${describeChunkError(sectionArrival.error)}` });
					}
					return react_jsx_runtime.jsx("div", { style: settingsLoadingStyle, children: props.t("loading") });
				}
				function TasteSectionWrapper(props) {
					const sectionArrival = useChunkArrival(ensureSettingsChunks);
					if (sectionArrival?.chunks) {
						return react_jsx_runtime.jsx(sectionArrival.chunks.settingsPage.WeirSection, { renderSlot: props.renderSlot, slot: TASTE_ITEM_SLOT });
					}
					if (sectionArrival?.error) {
						return react_jsx_runtime.jsx("div", { style: settingsLoadFailedStyle, children: `${props.t("loadFailed")} ${describeChunkError(sectionArrival.error)}` });
					}
					return react_jsx_runtime.jsx("div", { style: settingsLoadingStyle, children: props.t("loading") });
				}
				function RoutingCardWrapper(props) {
					const cardArrival = useChunkArrival(ensureSettingsChunks);
					const pickerArrival = useChunkArrival(loadModelPickerChunk);
					if (cardArrival?.chunks) {
						return react_jsx_runtime.jsx(cardArrival.chunks.settingsPage.WeirCard, { ...props, t: pageT, page: "routing", editors: cardArrival.chunks.editors, modelPicker: pickerArrival?.chunks });
					}
					if (cardArrival?.error) {
						return react_jsx_runtime.jsx("div", { style: settingsLoadFailedStyle, children: `${props.t("loadFailed")} ${describeChunkError(cardArrival.error)}` });
					}
					return react_jsx_runtime.jsx("div", { style: settingsLoadingStyle, children: props.t("loading") });
				}
				function TasteCardWrapper(props) {
					const cardArrival = useChunkArrival(ensureSettingsChunks);
					const pickerArrival = useChunkArrival(loadModelPickerChunk);
					if (cardArrival?.chunks) {
						return react_jsx_runtime.jsx(cardArrival.chunks.settingsPage.WeirCard, { ...props, t: pageT, page: "taste", editors: cardArrival.chunks.editors, modelPicker: pickerArrival?.chunks });
					}
					if (cardArrival?.error) {
						return react_jsx_runtime.jsx("div", { style: settingsLoadFailedStyle, children: `${props.t("loadFailed")} ${describeChunkError(cardArrival.error)}` });
					}
					return react_jsx_runtime.jsx("div", { style: settingsLoadingStyle, children: props.t("loading") });
				}
				function SettingsCardWrapper(props) {
					const cardArrival = useChunkArrival(ensureSettingsChunks);
					const pickerArrival = useChunkArrival(loadModelPickerChunk);
					if (cardArrival?.chunks) {
						return react_jsx_runtime.jsx(cardArrival.chunks.settingsPage.WeirCard, { ...props, t: pageT, editors: cardArrival.chunks.editors, modelPicker: pickerArrival?.chunks });
					}
					if (cardArrival?.error) {
						return react_jsx_runtime.jsx("div", { style: settingsLoadFailedStyle, children: `${props.t("loadFailed")} ${describeChunkError(cardArrival.error)}` });
					}
					return react_jsx_runtime.jsx("div", { style: settingsLoadingStyle, children: props.t("loading") });
				}
				const offSection = ctx.slots.inject("settings.section", () => ctx.slots.register({
					name: "settings.section",
					id: SECTION_ID,
					order: 40,
					label: () => t("title"),
					locale: NS,
					children: { [ITEM_SLOT]: {
						kind: "list",
						scope: "root"
					} }
				}, SettingsSectionWrapper));
				const offItem = ctx.slots.inject(ITEM_SLOT, () => ctx.slots.register({
					name: ITEM_SLOT,
					id: "weir-config",
					order: 0,
					locale: NS,
					inject: () => cardFace
				}, SettingsCardWrapper));
				const offRoutingSection = ctx.slots.inject("settings.section", () => ctx.slots.register({
					name: "settings.section",
					id: ROUTING_SECTION_ID,
					order: 41,
					label: () => t("routingTitle"),
					locale: NS,
					children: { [ROUTING_ITEM_SLOT]: {
						kind: "list",
						scope: "root"
					} }
				}, RoutingSectionWrapper));
				const offRoutingItem = ctx.slots.inject(ROUTING_ITEM_SLOT, () => ctx.slots.register({
					name: ROUTING_ITEM_SLOT,
					id: "weir-routing-config",
					order: 0,
					locale: NS,
					inject: () => routingCardFace
				}, RoutingCardWrapper));
				const offTasteSection = ctx.slots.inject("settings.section", () => ctx.slots.register({
					name: "settings.section",
					id: TASTE_SECTION_ID,
					order: 42,
					label: () => t("tasteTitle"),
					locale: NS,
					children: { [TASTE_ITEM_SLOT]: {
						kind: "list",
						scope: "root"
					} }
				}, TasteSectionWrapper));
				const offTasteItem = ctx.slots.inject(TASTE_ITEM_SLOT, () => ctx.slots.register({
					name: TASTE_ITEM_SLOT,
					id: "weir-taste-config",
					order: 0,
					locale: NS,
					inject: () => tasteCardFace
				}, TasteCardWrapper));
				return () => {
					serving = false;
					controller?.dispose();
					routingController?.dispose();
					tasteController?.dispose();
					offSection();
					offItem();
					offRoutingSection();
					offRoutingItem();
					offTasteSection();
					offTasteItem();
				};
			}), "ui-weir-settings: page");
			const TASTE_LIVE_STYLE = "position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0";
			// The entry's icon plus its pending bubble. The host wraps this icon surface
			// in an aria-hidden container, so the number is decoration: the polite live
			// region carries the state, and the title serves mouse users.
			function TastePendingBadge(props) {
				const count = Number.isInteger(props.count) && props.count > 0 ? props.count : 0;
				if (count === 0) return null;
				// The labelled row renders a real count badge, not an icon corner dot:
				// 20px tall with the 12px label size and a warm fill plus a ring, right
				// aligned in the row's reserved slot. The icon-only rail keeps a smaller
				// corner chip, since there is no row text to sit beside.
				const style = props.wide
					? {
						position: "absolute", insetInlineEnd: "24px", top: "50%", transform: "translateY(-50%)", boxSizing: "border-box",
						minWidth: "22px", height: "20px", padding: "0 7px", borderRadius: "var(--dsw-radius-lg)",
						background: "color-mix(in srgb, var(--dsw-alias-state-warn-primary) 26%, var(--dsw-alias-bg-base))",
						color: "var(--dsw-alias-label-primary)",
						border: "0.5px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 60%, transparent)",
						fontSize: "var(--dsw-font-xxs-12-font-size)", lineHeight: "19px", fontWeight: 600, fontVariantNumeric: "tabular-nums",
						textAlign: "center", pointerEvents: "none",
					}
					: {
						position: "absolute", top: "-5px", insetInlineEnd: "-6px", boxSizing: "border-box",
						minWidth: "16px", height: "16px", padding: "0 3px", borderRadius: "var(--dsw-radius-lg)",
						background: "color-mix(in srgb, var(--dsw-alias-state-warn-primary) 26%, var(--dsw-alias-bg-base))",
						color: "var(--dsw-alias-label-primary)",
						boxShadow: "0 0 0 1.5px var(--dsw-alias-bg-base)",
						fontSize: "var(--dsw-font-xxxs-11-font-size)", lineHeight: "16px", fontWeight: 600, fontVariantNumeric: "tabular-nums",
						textAlign: "center", pointerEvents: "none",
					};
				return react_jsx_runtime.jsx("span", {
					"data-weir-taste-bubble": "true", "aria-hidden": "true",
					title: String(t("tastePendingBubbleTitle")).replace(/\{count\}/g, String(count)),
					style,
					children: count > 9 ? "9+" : String(count),
				});
			}
			const tasteConnection = { rpc: { call: (...args) => ctx.get?.("connection")?.rpc?.call(...args) } };
			const tasteSession = { current: null, openEntryId: null };
			const loadTasteChunks = lazyChunks(() => Promise.all([loadTasteModel(), require.async("./client.taste-page.js"), loadSharedUi()]));
			const loadTasteToggleChunks = lazyChunks(() => Promise.all([loadTasteModel(), require.async("./client.taste-toggle.js"), loadSharedUi()]));
			const loadTasteCardChunks = lazyChunks(() => Promise.all([loadTasteModel(), require.async("./client.taste-card.js"), loadSharedUi()]));
			const tastePendingStore = (() => {
				const listeners = new Set(), changeListeners = new Set();
				let count = 0, queued = false, flight = null, stopPolling = null, live = null;
				let version = 0, storeVersion, scope;
				let unreadIds = new Set();
				const visible = () => globalThis.document?.visibilityState !== "hidden";
				const publish = (next, sessionId, notifications, nextStoreVersion, fromRefresh = false) => {
					if (sessionId !== (tasteSession.current || undefined)) return;
					version++;
					const grew = next > count;
					let changed = next !== count || scope !== sessionId || storeVersion !== nextStoreVersion;
					scope = sessionId;
					storeVersion = nextStoreVersion;
					if (next !== count) {
						count = next;
						for (const listener of listeners) listener(count);
					}
					let arrivals = [];
					if (Array.isArray(notifications)) {
						const ids = new Set(notifications.map(item => item.notificationId));
						arrivals = notifications.filter(item => !unreadIds.has(item.notificationId) &&
							tasteNoticeKeys && Object.hasOwn(tasteNoticeKeys, item.kind));
						changed ||= ids.size !== unreadIds.size || [...ids].some(id => !unreadIds.has(id));
						unreadIds = ids;
					}
					if (fromRefresh && changed) for (const listener of changeListeners) listener();
					const doc = globalThis.document;
					if ((!grew && !arrivals.length) || !doc?.body || typeof doc.createElement !== "function") return;
					// The host hides sidebar icon children from assistive technology.
					if (!live || live.isConnected === false) {
						live = doc.createElement("div");
						live.setAttribute("role", "status");
						live.setAttribute("aria-live", "polite");
						live.setAttribute("aria-atomic", "true");
						live.setAttribute("data-weir-taste-live", "");
						live.setAttribute("style", TASTE_LIVE_STYLE);
						doc.body.appendChild(live);
					}
					const pending = grew ? String(t("tastePendingAnnounce")).replace(/\{count\}/g, String(count)) : "";
					live.textContent = [...arrivals.map(item => tasteT(tasteNoticeKeys[item.kind], { summary: item.summary })), pending].filter(Boolean).join(". ");
				};
				const refresh = () => {
					if (!listeners.size || !visible()) return;
					if (flight) { queued = true; return; }
					const sessionId = tasteSession.current || undefined;
					const observed = version;
					flight = loadTasteModel().then(async model => {
						const [overview, notifications] = await Promise.all([
							model.tasteRpc(tasteConnection, "overview", sessionId ? { sessionId } : {}),
							model.tasteRpc(tasteConnection, "listNotifications", { unacknowledgedOnly: true }).catch(() => undefined),
						]);
						if (listeners.size && version === observed && overview?.counts) publish(model.badgeCountOf(overview), sessionId, notifications, overview.storeVersion, true);
					}).catch(() => { /* Keep the last count on read failure. */ }).finally(() => {
						flight = null;
						if (queued) { queued = false; refresh(); }
					});
				};
				const stop = () => {
					version++;
					queued = false;
					stopPolling?.();
					stopPolling = null;
					live?.remove?.();
					live = null;
				};
				return { getSnapshot: () => count, publish, refresh, stop, subscribeChanges(listener) {
					changeListeners.add(listener);
					return () => changeListeners.delete(listener);
				}, subscribe(listener) {
					listeners.add(listener);
					listener(count);
					if (!stopPolling) {
						const view = globalThis.window;
						const doc = globalThis.document;
						view?.addEventListener?.("focus", refresh);
						doc?.addEventListener?.("visibilitychange", refresh);
						const timer = doc?.addEventListener ? globalThis.setInterval?.(refresh, 30_000) : null;
						stopPolling = () => {
							view?.removeEventListener?.("focus", refresh);
							doc?.removeEventListener?.("visibilitychange", refresh);
							if (timer != null) globalThis.clearInterval?.(timer);
						};
						refresh();
					}
					return () => { listeners.delete(listener); if (!listeners.size) stop(); };
				} };
			})();
			const refreshTastePending = () => tastePendingStore.refresh();
			ctx.effect(() => {
				const off = settingsBus.subscribe(refreshTastePending);
				return () => { off(); tastePendingStore.stop(); };
			}, "ui-weir-settings: pending preferences");
			function TastePanelIcon(props) {
				const [pending, setPending] = react.useState(tastePendingStore.getSnapshot());
				react.useEffect(() => tastePendingStore.subscribe(setPending), []);
				const size = props.size ?? 16;
				const wide = size < 18;
				return react_jsx_runtime.jsxs("span", { style: { position: wide ? "static" : "relative", display: "inline-flex", width: size, height: size, flex: "none" }, children: [
					react_jsx_runtime.jsx("svg", {
						width: size, height: size, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeLinecap: "round",
						"aria-hidden": "true", className: props.className, style: props.style,
						children: react_jsx_runtime.jsx("path", { d: "M2.5 4.5h4m3 0h4m-7-2v4m-4 5h7m3 0h1m-4-2v4" }),
					}, "icon"),
					react_jsx_runtime.jsx(TastePendingBadge, { count: pending, wide }, "pending"),
				] });
			}
			const getTasteSessionId = () => tasteSession.current;
			function TastePageWrapper(props) {
				const arrival = useChunkArrival(loadTasteChunks);
				if (!arrival?.chunks) return react_jsx_runtime.jsx("div", { role: arrival?.error ? "alert" : "status", style: settingsLoadingStyle, children: t(arrival?.error ? "tasteReadFailed" : "tasteLoading") });
				const [model, page, ui] = arrival.chunks;
				return react_jsx_runtime.jsx(page.TastePage, { ...props, model, ui, t: tasteT, connection: tasteConnection, getSessionId: getTasteSessionId,
					consumeOpenEntry: () => { const id = tasteSession.openEntryId; tasteSession.openEntryId = null; return id; },
					publishPendingCount: tastePendingStore.publish, refreshPending: refreshTastePending, subscribePendingChanges: tastePendingStore.subscribeChanges });
			}
			const trackTasteSession = sessionId => {
				if (typeof sessionId === "string" && sessionId && sessionId !== tasteSession.current) {
					tasteSession.current = sessionId;
					refreshTastePending();
				}
				return sessionId ? { sessionId } : {};
			};
			function TasteToggleWrapper(props) {
				trackTasteSession(props.sessionId);
				const arrival = useChunkArrival(loadTasteToggleChunks, typeof props.sessionId === "string" && props.sessionId !== "");
				if (!arrival?.chunks) return null;
				const [model, toggle, ui] = arrival.chunks;
				return react_jsx_runtime.jsx(toggle.TasteSessionToggle, { ...props, model, ui, t: tasteT, connection: tasteConnection, settingsBus });
			}
			function TasteGraceCardWrapper(props) {
				trackTasteSession(props.sessionId);
				const arrival = useChunkArrival(loadTasteCardChunks, true);
				if (!arrival?.chunks) return null;
				const [model, cards, ui] = arrival.chunks;
				const sessionId = props.sessionId ?? tasteSession.current ?? undefined;
				const conversation = props.node?.data?.callId ? props.node.data : null;
				const cardProps = conversation
					? { ...props, sessionId, callId: conversation.callId, questions: conversation.questions, settledSeq: conversation.settledSeq, refreshKey: conversation.settledSeq }
					: { ...props, sessionId };
				return react_jsx_runtime.jsx(cards.TasteGraceCard, {
					...cardProps,
					model,
					ui,
					t: tasteT,
					connection: tasteConnection,
					refreshPending: refreshTastePending,
					openTastePanel: (entryId) => {
						if (entryId) tasteSession.openEntryId = entryId;
						ctx.layout.selectPanel("weir-taste");
					},
				});
			}
			const tasteConversationDefinition = {
				kind: "weir-taste-card", target: "chat",
				match(event) {
					if (event.type === "tool/result" && typeof event.data.message?.source?.callId === "string") return { id: event.data.message.source.callId, role: "update" };
					if (event.type !== "tool/call" || event.data.name !== "ask_user_question") return null;
					return { id: String(event.data.callId), role: "start" };
				},
				start(_context, match) {
					const event = match.event;
					let input = {};
					try { input = JSON.parse(event.data.arguments || "{}"); } catch { /* Host case carries canonical questions. */ }
					return { seq: event.seq, callId: String(event.data.callId), questions: Array.isArray(input.questions) ? input.questions : [] };
				},
				update: (context, match) => ({ ...context.state, settledSeq: match.event.seq }),
				buildViewNode(context) {
					const state = context.state;
					if (!state) return null;
					return {
						key: context.key, id: context.id, kind: "weir-taste-card", target: "chat",
						anchorSeq: state.settledSeq ?? state.seq,
						location: context.start?.location ?? { kind: "unresolved" },
						groupTree: "turn", visibility: "visible",
						data: { callId: state.callId, questions: state.questions, ...(state.settledSeq === undefined ? {} : { settledSeq: state.settledSeq }) },
					};
				},
			};
			ctx.effect(() => ctx.slots.inject("conversation.composer.dock", () => ctx.slots.register({
				name: "conversation.composer.dock", id: "weir-taste-auto-answer", order: 30, locale: NS,
				inject: trackTasteSession,
			}, TasteToggleWrapper)), "ui-weir-settings: taste auto-answer toggle");
			ctx.effect(() => ctx.uiConversation.events.register(tasteConversationDefinition), "ui-weir-settings: taste conversation definition");
			ctx.effect(() => ctx.slots.inject("conversation.chat.node", () => ctx.slots.register({
				name: "conversation.chat.node", key: "weir-taste-card",
				inject: trackTasteSession,
			}, TasteGraceCardWrapper)), "ui-weir-settings: taste grace card");
			ctx.effect(() => ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({ name: "sidebar.panellist", id: "weir-taste", order: 11, label: () => t("tastePanelLabel") }, TastePanelIcon)), "ui-weir-settings: taste panel entry");
			ctx.effect(() => ctx.slots.inject("main", () => ctx.slots.register({ name: "main", key: "weir-taste", children: { "weir-taste.tab": { kind: "list", scope: "root" } } }, TastePageWrapper)), "ui-weir-settings: taste page");
			ctx.effect(() => ctx.slots.inject("conversation.input.left", () => ctx.slots.register({
				name: "conversation.input.left", id: "weir-mode-switcher", order: 10, locale: NS,
				inject: sessionId => ({ sessionId }),
			}, ModeSwitcherWrapper)), "ui-weir-settings: composer modes");
			ctx.effect(() => ctx.slots.inject("settings.section", () => ctx.slots.register({
				name: "settings.section", id: MODES_SECTION_ID, order: 43, label: () => t("modesTitle"), locale: NS,
			}, ModeStudioWrapper)), "ui-weir-settings: mode studio");

			const maskingKind = "weir-observation-masking";
			// Matching runs synchronously on historical and live events, before any
			// slot can load the model chunk. Keep this prefix paired with that model.
			const maskingPrefix = "[Weir masked observation] ";
			const maskingConversationDefinition = {
				kind: maskingKind, target: "chat",
				match(event) {
					if (event.type !== "tool/result" || event.surfaceOp?.op !== "replace") return null;
					const content = event.data?.message?.content;
					return Array.isArray(content) && content.length === 1 && content[0]?.type === "text" &&
						typeof content[0].text === "string" && content[0].text.startsWith(maskingPrefix)
						? { id: String(event.seq), role: "start" } : null;
				},
				start(_context, { event }) {
					const { message } = event.data;
					return { seq: event.seq, time: event.time, text: message.content[0].text, callId: message.toolCallId };
				},
				buildViewNode(context) {
					const { state } = context;
					// Replacement payloads retain the old tool's turn/step. A session
					// row at the commit seq stays outside that turn's process fold.
					return state ? { key: context.key, id: context.id, kind: maskingKind, target: "chat",
						anchorSeq: state.seq, location: { kind: "session" }, visibility: "visible", data: state } : null;
				},
			};
			const maskingNs = "settings.weir.masking";
			const maskingT = ctx.locale.bind(maskingNs);
			const loadMasking = lazyChunks(() => Promise.all([
				require.async("./client.masking-view.js"), require.async("./client.masking-model.js"), loadSharedUi(),
			]).then(chunks => {
				if (live) registerChunkDictionaries(maskingNs, chunks[1].dictionaries);
				return chunks;
			}));
			const maskingRunsBySession = new Map();
			ctx.effect(() => () => {
				for (const coordinator of maskingRunsBySession.values()) coordinator.dispose();
				maskingRunsBySession.clear();
			}, "ui-weir-settings: masking run coordinators");
			function MaskingTimelineWrapper(props) {
				const arrival = useChunkArrival(loadMasking);
				if (!arrival?.chunks) return null;
				const [view, model, ui] = arrival.chunks;
				const { sessionId } = props;
				let runCoordinator = null;
				if (live && sessionId && typeof view.createMaskingRunCoordinator === "function") {
					if (!maskingRunsBySession.has(sessionId)) maskingRunsBySession.set(sessionId, view.createMaskingRunCoordinator({ model }));
					runCoordinator = maskingRunsBySession.get(sessionId);
				}
				return react_jsx_runtime.jsx(view.WeirMaskingTimelineRow, { ...props, t: maskingT, model, ui, runCoordinator });
			}
			function RereadObservationWrapper(props) {
				const arrival = useChunkArrival(loadMasking);
				if (!arrival?.chunks) {
					const text = props.block?.content?.filter(part => part?.type === "text").map(part => part.text).join("\n");
					return text ? react_jsx_runtime.jsxs("details", { className: "weir-masking-row", children: [
						react_jsx_runtime.jsx("summary", { children: "reread_observation" }),
						react_jsx_runtime.jsx("pre", { className: "weir-masking-output", children: text }),
					] }) : null;
				}
				const [view, model, ui] = arrival.chunks;
				return react_jsx_runtime.jsx(view.WeirRereadObservationToolView, { ...props, t: maskingT, model, ui });
			}
			ctx.effect(() => ctx.uiConversation.events.register(maskingConversationDefinition), "ui-weir-settings: masking conversation definition");
			ctx.effect(() => ctx.slots.inject("conversation.chat.node", () => ctx.slots.register({
				name: "conversation.chat.node", key: maskingKind,
				inject: sessionId => ({ sessionId }),
			}, MaskingTimelineWrapper)), "ui-weir-settings: masking timeline");
			ctx.effect(() => ctx.slots.inject("tool.call.toolview", () => ctx.slots.register({
				name: "tool.call.toolview", key: "reread_observation",
			}, RereadObservationWrapper)), "ui-weir-settings: observation reread toolview");

			const statusNs = "settings.weir.status";
			const statusT = ctx.locale.bind(statusNs);
			const readStatus = async (path, payload, signal) => {
				const result = await httpChannel(path, payload, { signal });
				if (!result.ok) throw new Error(result.error.message);
				return result.value;
			};
			const loadStatus = lazyChunks(() => Promise.all([
				require.async("./client.status-view.js"), require.async("./client.status-model.js"), loadSharedUi(),
			]).then(([view, model, ui]) => {
				if (live) registerChunkDictionaries(statusNs, model.dictionaries);
				const reader = view.createStatusReader({ model, document: hostDocument,
					fetchView: (sessionId, signal) => readStatus("api/weir-status/view", { sessionId }, signal),
					subscribeSession: (sessionId, refresh) => {
						const list = ctx.get("sessions")?.list;
						const select = () => {
							const snapshot = list?.getSnapshot();
							const row = snapshot?.byId[sessionId];
							return [row?.running, row?.updatedAt, snapshot?.projectionsBySession[sessionId]?.values];
						};
						let previous = select();
						return list?.subscribe(() => {
							const next = select();
							if (next.some((value, index) => value !== previous[index])) { previous = next; refresh(); }
						});
					},
				});
				const sidebar = view.createSidebarReader({ document: hostDocument,
					fetchSidebar: async (sessionIds, signal) => (await readStatus("api/weir-status/sidebar", { sessionIds }, signal))?.sessions,
					refreshProjections: (sessionId) => ctx.get("sessions")?.refreshProjections?.(sessionId),
				});
				return { view, model, ui, reader, sidebar };
			}));
			const statusNavigation = () => ({
				openSession: (sessionId) => ctx.get("uiWorkspace")?.openSession?.(sessionId),
				openWorktrees: () => ctx.get("sidebarRight")?.openTab?.("weir-worktrees"),
				openBlackboard: () => ctx.get("sidebarRight")?.openTab?.("weir-blackboard"),
			});
			for (const [name, id, order, component, conversation] of [
				["conversation.composer.dock", "weir-status-dock", 35, "WeirStatusDockBar", true],
				["sidebar.session.row.trailing", "weir-status-row-trailing", 20, "WeirSidebarRowTrailing", false],
				["sidebar.session.row.hover", "weir-status-row-hover", 20, "WeirSidebarRowHover", false],
			]) {
				function StatusWrapper({ sessionId }) {
					const enabled = typeof sessionId === "string" && sessionId !== "";
					const arrival = useChunkArrival(loadStatus, enabled);
					if (!enabled || !arrival?.chunks) return null;
					const { view, ...props } = arrival.chunks;
					return react_jsx_runtime.jsx(view[component], { ...props, sessionId, t: statusT, ...(conversation ? statusNavigation() : {}) }, sessionId);
				}
				ctx.effect(() => ctx.slots.inject(name, () => ctx.slots.register({
					name, id, order, locale: statusNs,
					// Session slots get the scoped id at injection; root-scoped row
					// slots already supply it in their owner props without retaining it.
					...(conversation ? { inject: sessionId => ({ sessionId }) } : {}),
				}, StatusWrapper)), `ui-weir-settings: ${id}`);
			}
		}
		exports.NS = NS;
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
