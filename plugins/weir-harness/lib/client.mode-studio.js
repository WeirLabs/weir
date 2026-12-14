window.__ModuleLoader__.load({
  id: "weir-harness",
  chunk: "client.mode-studio.js",
  factory: require => {
    const react = require("react");
    const { jsx, jsxs } = require("react/jsx-runtime");
    const READONLY = { tools: { preset: "readonly", bash: "readonly" }, orchestration: { delegation: "readonly-only", todoDriver: false, worktree: "deny" } };
    const FULL = { tools: { preset: "all", bash: "all" }, orchestration: { delegation: "allow", todoDriver: true, worktree: "allow" } };
    const TOOL_GROUPS = {
      fileEdits: ["write", "edit", "hash_edit", "lsp_rename", "str_replace_editor", "apply_patch", "delete_file", "edit_lock_acquire", "edit_lock_release", "edit_lock_hold", "edit_lock_try_steal", "edit_lock_reply", "edit_lock_watch"],
      webTools: ["web_search", "web_fetch", "x_search"],
    };
    const optional = value => value?.trim() || undefined;
    const words = value => value.trim().split(/[\s,]+/).filter(Boolean);
    const uniq = values => [...new Set(values)];

    function accessOf({ tools = {}, orchestration = {} }) {
      const preset = tools.preset ?? "all";
      const defaults = preset === "readonly" ? READONLY : FULL;
      const matches = (actual, expected) => Object.keys(expected).every(key => actual[key] === undefined || actual[key] === expected[key]);
      return (preset === "all" || preset === "readonly") && tools.allow === undefined && !tools.deny?.length &&
        matches(tools, defaults.tools) && matches(orchestration, defaults.orchestration) ? preset : "custom";
    }

    function newId(name, validId) {
      const latin = name.normalize("NFKD").replace(/\p{Mark}/gu, "").toLowerCase()
        .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
      const candidate = latin || (name.trim() ? `mode-${Array.from(name.trim()).map(char => char.codePointAt(0).toString(36)).join("-")}` : "");
      return candidate && !validId(candidate) ? `${candidate}-mode` : candidate;
    }

    function makeDraft(entry, scope = "profile") {
      const definition = entry?.definition ?? { name: "", instructions: "" };
      const { model, ...fields } = definition;
      return {
        entry, scope: entry?.scope ?? scope, definition: fields, access: accessOf(definition),
        routes: model?.chain ?? (model ? [{ provider: model.provider, model: model.model, reasoningEffort: model.reasoningEffort }] : [{}]),
        chain: Boolean(model?.chain), restoreModel: model?.restoreOnExit !== false,
      };
    }

    function saveRequest(draft, catalog, model) {
      const { entry, scope, access, routes, chain, restoreModel } = draft;
      const d = draft.definition;
      const id = entry?.id ?? (d.id ?? newId(d.name, model.validId));
      if (!d.name.trim()) return { error: "requiredName" };
      if (!model.validId(id)) return { error: "invalidId", advanced: true };
      if (!entry && catalog.definitions.some(row => row.id === id && row.scope === scope)) return { error: "idConflict", advanced: true };
      if (scope === "builtin" || !catalog.roots[scope]) return { error: "scopeUnavailable" };
      const selected = (chain ? routes : routes.slice(0, 1)).filter(route => route.provider && route.model).map(route => ({
        provider: route.provider, model: route.model, ...(route.reasoningEffort && { reasoningEffort: route.reasoningEffort }),
      }));
      const policy = access === "readonly" ? READONLY : access === "all" ? FULL : {
        tools: Object.fromEntries(Object.entries({ preset: "custom", ...d.tools }).filter(([, value]) => value !== undefined)), orchestration: d.orchestration,
      };
      const definition = { ...d, ...policy, id, name: d.name.trim(),
        description: optional(d.description), icon: optional(d.icon), color: optional(d.color),
        capabilityPreset: optional(d.capabilityPreset), permissionPreset: optional(d.permissionPreset),
        model: selected.length ? { ...(chain ? { chain: selected } : selected[0]), restoreOnExit: restoreModel } : undefined,
      };
      return { scope, definition: Object.fromEntries(Object.entries(definition).filter(([, value]) => value !== undefined)) };
    }

    function ModeEditor({ ui, t, model, catalog, picker, draft, setDraft, busy, problem, advanced, onSave, onDelete, onDuplicate }) {
      const id = react.useId();
      const [toolText, setToolText] = react.useState({});
      const d = draft.definition;
      const original = draft.entry;
      const immutable = original?.scope === "builtin";
      const writableScopes = ["profile", "project"].filter(scope => catalog.roots[scope]);
      const update = next => setDraft({ ...draft, ...next });
      const set = fields => update({ definition: { ...d, ...fields } });
      const options = (values, prefix = "") => values.map(value => [value, t(`${prefix}${value}`)]);
      const field = (key, control, hint) => jsx(ui.Field, { id: `${id}-${key}`, label: t(key), hint, children: control });
      const input = (key, value, onChange, extra = {}) => field(key, jsx("input", {
        id: `${id}-${key}`, value: value ?? "", disabled: busy, onChange: event => onChange(event.target.value), ...extra,
      }));
      const select = (key, value, pairs, onChange) => field(key, jsx("select", {
        id: `${id}-${key}`, className: "weir-ui-select", value, disabled: busy, onChange: event => onChange(event.target.value),
        children: pairs.map(([v, label]) => jsx("option", { value: v, children: label }, v)),
      }));
      const check = (key, checked, onChange, disabled = false) => jsxs("label", { className: "weir-mode-check", children: [
        jsx("input", { type: "checkbox", checked, disabled: busy || disabled, onChange: event => onChange(event.target.checked) }), t(key),
      ] }, key);
      const icon = jsx(ui.WeirIcon, { name: model.iconOf(d), accent: model.colorOf(d), className: "weir-mode-icon" });
      const accessOptions = ["all", "readonly", "custom"].map(value => ({ value, label: t(value) }));
      const modeId = original?.id ?? (d.id ?? newId(d.name, model.validId));
      const path = original?.path ?? (modeId && catalog.roots[draft.scope] ? `${catalog.roots[draft.scope]}/${modeId}.md` : "");
      const tools = d.tools ?? {};
      const orchestration = d.orchestration ?? {};
      const setOrchestration = fields => set({ orchestration: { ...orchestration, ...fields } });
      const setTools = (fields, keepText = false) => {
        if (!keepText) setToolText({});
        set({ tools: { ...tools, ...fields } });
      };
      const toolNames = (key, label) => input(label, toolText[key] ?? tools[key]?.join(", "), value => {
        const names = words(value);
        setToolText(current => ({ ...current, [key]: value }));
        setTools({ [key]: key === "allow" && !names.length ? undefined : names }, true);
      });
      function chooseAccess(access) {
        setToolText({});
        if (access === "custom" && draft.access !== "custom") {
          const base = draft.access === "readonly" ? READONLY : FULL;
          update({ access, definition: { ...d, tools: { ...base.tools, preset: base.tools.preset === "all" ? "custom" : base.tools.preset }, orchestration: base.orchestration } });
        } else update({ access });
      }
      const preset = d.capabilityPreset ?? "";
      const custom = draft.access === "custom" ? jsxs("div", { className: "weir-mode-form-group", children: [
        select("toolBaseline", tools.preset ?? "custom", options(["all", "readonly", "edit-only", "custom"], "baseline-"), v => setTools({ preset: v })),
        ...Object.entries(TOOL_GROUPS).map(([key, names]) => {
          const denied = tools.deny ?? [];
          const allowed = names.every(name => !denied.includes(name) && (!tools.allow || tools.allow.includes(name)));
          const locked = key === "fileEdits" && tools.preset === "readonly" || key === "webTools" && tools.preset === "edit-only";
          return check(key, !locked && allowed, enabled => setTools({
            deny: enabled ? denied.filter(name => !names.includes(name)) : uniq([...denied, ...names]),
            ...(enabled && tools.allow ? { allow: uniq([...tools.allow, ...names]) } : {}),
          }), locked);
        }),
        jsxs("div", { className: "weir-mode-fields", children: [
          select("bash", tools.bash ?? (tools.preset === "readonly" ? "readonly" : tools.preset === "edit-only" ? "deny" : "all"), options(["all", "readonly", "deny"], "policy-"), v => setTools({ bash: v })),
          select("delegation", orchestration.delegation ?? (tools.preset === "readonly" ? "readonly-only" : "allow"), options(["allow", "readonly-only", "deny"], "policy-"), v => setOrchestration({ delegation: v })),
        ] }),
        check("worktree", (orchestration.worktree ?? (tools.preset === "readonly" ? "deny" : "allow")) === "allow", v => setOrchestration({ worktree: v ? "allow" : "deny" })),
        check("todo", orchestration.todoDriver ?? tools.preset !== "readonly", v => setOrchestration({ todoDriver: v })),
      ] }) : null;
      const advancedContent = jsxs("div", { className: "weir-mode-form-group", children: [
        input("fileId", modeId, value => set({ id: value }), { readOnly: Boolean(original), "aria-invalid": problem === "idConflict" || problem === "invalidId" || undefined }),
        field("path", jsx("output", { id: `${id}-path`, children: path || t("pathUnavailable") })),
        !immutable && input("permissionPreset", d.permissionPreset, value => set({ permissionPreset: value })),
        !immutable && check("restoreModel", draft.restoreModel, value => update({ restoreModel: value }), !draft.routes[0]?.model),
        !immutable && check("restoreCapabilities", d.restoreCapabilitiesOnExit !== false, value => set({ restoreCapabilitiesOnExit: value }), !preset),
        !immutable && input("description", d.description, value => set({ description: value })),
        !immutable && draft.access === "custom" && toolNames("allow", "allowTools"),
        !immutable && draft.access === "custom" && toolNames("deny", "denyTools"),
        field("diagnostics", jsx("div", { id: `${id}-diagnostics`, children: catalog.diagnostics.length
          ? jsx("ul", { children: catalog.diagnostics.map((item, index) => jsx("li", { children: `${item.path}: ${item.message}` }, index)) })
          : t("noDiagnostics") })),
      ] });
      const details = jsx(ui.Disclosure, { label: t("advanced"), defaultOpen: advanced > 0, children: advancedContent }, advanced);
      const heading = jsx("h2", { children: immutable ? model.displayName(original, t) : original?.name ?? t("newTitle") });
      if (immutable) return jsxs("section", { className: "weir-ui-card weir-mode-editor", children: [
        jsx("div", { className: "weir-ui-card-header", children: heading }),
        jsx("div", { className: "weir-ui-caption", children: t("readonly") }),
        jsx("p", { className: "weir-ui-caption", children: model.rowOf(original, t).subtitle }),
        jsx("div", { className: "weir-mode-markdown", children: d.instructions }),
        jsx("div", { className: "weir-ui-actions", children: jsx(ui.Button, { disabled: busy || !catalog.roots.profile, onClick: onDuplicate, children: t("duplicateProfile") }) }),
        problem && jsx(ui.Notice, { tone: "error", children: t(problem) }),
        details,
      ] });
      const ready = Boolean(picker?.ModelPickerField && picker?.ModelPickerBoundary);
      const fallback = route => jsx(ui.Button, { disabled: true, children: route.model || t("keepCurrent") });
      const activeRoutes = draft.chain ? draft.routes : draft.routes.slice(0, 1);
      const setRoute = (index, route) => update({ routes: draft.routes.map((value, i) => i === index ? route : value) });
      const routePickers = activeRoutes.map((route, index) => jsxs("div", { className: "weir-ui-actions", children: [
        ready ? jsx(picker.ModelPickerBoundary, { fallback: fallback(route), children: jsx(picker.ModelPickerField, {
          value: route, disabled: busy, onChange: value => setRoute(index, value),
          t: key => t(key === "modelEmpty" && index === 0 ? "keepCurrent" : key),
        }) }) : fallback(route),
        route.model && index === 0 && jsx(ui.Button, { variant: "ghost", disabled: busy, onClick: () => update({ routes: [{}], chain: false }), children: t("keepCurrent") }),
        index > 0 && jsx(ui.Button, { variant: "ghost", disabled: busy, "aria-label": `${t("removeFallback")} ${index}`, onClick: () => update({ routes: draft.routes.filter((_, i) => i !== index) }), children: t("removeFallback") }),
      ] }, index));
      return jsxs("form", { className: "weir-ui-card weir-mode-editor", onSubmit: event => { event.preventDefault(); onSave(); }, children: [
        jsx("div", { className: "weir-ui-card-header", children: heading }),
        jsxs("div", { className: "weir-mode-fields weir-mode-identity", children: [
          input("name", d.name, value => set({ name: value }), { required: true }),
          select("icon", d.icon ?? "", [["", t("automatic")], ...options(uniq([...model.ICONS, ...(d.icon ? [d.icon] : [])]), "icon-").map(([value, label]) => [value, model.ICONS.includes(value) ? label : value])], v => set({ icon: v })),
          select("color", d.color ?? "", [["", t("automatic")], ...options(uniq([...model.COLORS, ...(d.color ? [d.color] : [])]), "color-").map(([value, label]) => [value, model.COLORS.includes(value) ? label : value])], v => set({ color: v })),
          icon,
        ] }),
        field("instructions", jsx("textarea", { id: `${id}-instructions`, rows: 5, value: d.instructions, disabled: busy, onChange: event => set({ instructions: event.target.value }) })),
        jsxs("div", { className: "weir-mode-form-group", children: [
          jsx("span", { children: t("access") }),
          jsx(ui.SegmentedControl, { label: t("access"), options: accessOptions, value: draft.access, onChange: chooseAccess, disabled: busy }),
          custom,
        ] }),
        jsxs("div", { className: "weir-mode-form-group", role: "group", "aria-label": t("model"), children: [
          jsx("span", { children: t("model") }), ...routePickers,
          ready && check("fallback", draft.chain, value => update({ chain: value }), !draft.routes[0]?.model && !draft.chain),
          draft.chain && ready && jsx(ui.Button, { variant: "ghost", disabled: busy || !draft.routes.at(-1)?.model, onClick: () => update({ routes: [...draft.routes, {}] }), children: t("addFallback") }),
        ] }),
        select("capabilityPreset", preset, [["", t("keepCurrent")], ...uniq([...catalog.capabilityPresets, ...(preset ? [preset] : [])]).map(name => [name, name])], v => set({ capabilityPreset: v })),
        details,
        problem && jsx(ui.Notice, { tone: "error", children: t(problem) }),
        jsxs("div", { className: "weir-ui-actions", children: [
          !original && writableScopes.length > 1 && select("saveIn", draft.scope, options(writableScopes, "scope-"), scope => update({ scope })),
          jsx(ui.Button, { type: "submit", variant: "primary", size: "md", disabled: busy, children: t("save") }),
          original && jsx(ui.Button, { variant: "ghost", disabled: busy, onClick: onDelete, children: t("delete") }),
        ] }),
      ] });
    }

    function ModeStudio({ title, model, ui, channel, t, sessionId, picker, onCatalogChanged }) {
      const [catalog, setCatalog] = react.useState(null);
      const [draft, setDraft] = react.useState(null);
      const [busy, setBusy] = react.useState(false);
      const [error, setError] = react.useState(null);
      const [detail, setDetail] = react.useState(null);
      const [advanced, setAdvanced] = react.useState(0);
      const [confirm, setConfirm] = react.useState(false);
      const [request, retry] = react.useReducer(count => count + 1, 0);
      const flight = react.useRef(false);
      const mounted = react.useRef(false);
      const nameId = react.useId();
      react.useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
      react.useEffect(() => {
        let live = true;
        channel.catalog(sessionId).then(value => { if (live) { setCatalog(value); setError(null); } }, cause => {
          if (live) { setCatalog(null); setError("studioLoadFailed"); setDetail(cause.message); }
        });
        return () => { live = false; };
      }, [channel, sessionId, request]);
      const begin = entry => {
        setDraft(makeDraft(entry, catalog.roots.profile ? "profile" : "project")); setError(null); setDetail(null); setAdvanced(0);
      };
      const mutate = async (method, data) => {
        if (flight.current) return;
        flight.current = true;
        setBusy(true); setError(null); setDetail(null);
        try {
          const result = await channel[method](sessionId, data);
          onCatalogChanged();
          if (!mounted.current) return;
          setDraft(result.entry ? makeDraft(result.entry) : null);
          setAdvanced(0); setConfirm(false);
          retry();
        } catch (cause) {
          if (!mounted.current) return;
          setConfirm(false); setError("mutationFailed"); setDetail(cause.message);
          setAdvanced(n => n + 1);
        } finally { flight.current = false; if (mounted.current) setBusy(false); }
      };
      const save = () => {
        const request = saveRequest(draft, catalog, model);
        if (!request.error) return mutate("save", request);
        setError(request.error);
        if (request.advanced) setAdvanced(n => n + 1);
      };
      const selected = draft?.entry;
      const groups = catalog && model.SCOPES.flatMap(scope => {
        const entries = catalog.definitions.filter(entry => entry.scope === scope);
        if (!entries.length) return [];
        return [jsxs("div", { className: "weir-mode-scope", children: [
          jsx("h3", { children: t(`scope-${scope}`) }),
          ...entries.map(entry => jsxs(ui.Button, { variant: "ghost", disabled: busy,
            "aria-pressed": Boolean(selected && model.keyOf(selected) === model.keyOf(entry)), onClick: () => begin(entry), children: [
              jsx(ui.WeirIcon, { name: model.iconOf(entry), accent: model.colorOf(entry), className: "weir-mode-icon weir-mode-row-icon" }),
              jsx("span", { className: "weir-ui-truncate", children: model.displayName(entry, t) }),
            ] }, model.keyOf(entry))),
        ] }, scope)];
      });
      return jsx("div", { className: "weir-ui-page weir-mode-studio", children: jsxs("div", { className: "weir-ui-page-inner", children: [
        jsx(ui.PageHeader, { title, description: t("studioSubtitle"), actions: catalog ? jsx(ui.Button, { disabled: busy || !(catalog.roots.profile || catalog.roots.project),
          onClick: () => begin(), children: jsxs(react.Fragment, { children: [jsx(ui.WeirIcon, { name: "plus" }), t("newMode")] }) }) : null }),
        !catalog ? error ? jsxs("div", { className: "weir-mode-form-group", children: [
          jsx(ui.Notice, { tone: "error", children: t(error) }), jsx(ui.Button, { onClick: retry, children: t("retry") }),
        ] }) : jsx(ui.LoadingState, { children: t("loading") }) : jsxs("div", { className: "weir-mode-layout", children: [
          jsx("div", { className: "weir-mode-list", children: jsx(ui.Section, { id: `${nameId}-modes`, title: t("modeList"), children: groups }) }),
          draft ? jsx(ModeEditor, { ui, t, model, catalog: detail ? { ...catalog, diagnostics: [...catalog.diagnostics, { path: t("operation"), message: detail }] } : catalog,
            picker, draft, setDraft, busy, problem: error, advanced, onSave: save, onDelete: () => setConfirm(true),
            onDuplicate: () => mutate("duplicate", { sourceScope: "builtin", id: selected.id, scope: "profile", name: `${model.displayName(selected, t)}${t("copySuffix")}` }),
          }, selected ? model.keyOf(selected) : "new") : jsxs("section", { className: "weir-ui-card weir-mode-editor", children: [
            jsx("div", { className: "weir-ui-card-header", children: jsx("h2", { children: t("editor") }) }), jsx(ui.EmptyState, { children: t("studioEmpty") }),
            catalog.diagnostics.length ? jsx(ui.Disclosure, { label: t("advanced"), children: jsx("ul", { children: catalog.diagnostics.map((item, i) => jsx("li", { children: `${item.path}: ${item.message}` }, i)) }) }) : null,
          ] }),
        ] }),
        confirm && selected && jsx(ui.ConfirmDialog, { id: `${nameId}-delete`, danger: true, title: t("deleteTitle"), body: t("deleteBody").replace("{name}", selected.name),
          cancelLabel: t("cancel"), confirmLabel: t("delete"), pending: busy, onCancel: () => setConfirm(false),
          onConfirm: () => mutate("delete", { id: selected.id, scope: selected.scope }),
        }),
      ] }) });
    }

    const dictionaries = {
      en: {
        studioSubtitle: "Create reusable instructions and controls for how a session works.", newMode: "New Mode", newTitle: "New mode", modeList: "Modes", editor: "Mode editor", studioEmpty: "Choose a mode to view it, or create a new one.",
        studioLoadFailed: "The mode library could not be loaded.", retry: "Retry", name: "Name", icon: "Icon", color: "Color", automatic: "Automatic", instructions: "Instructions (Markdown)",
        "icon-code": "Code", "icon-terminal": "Terminal", "icon-bug": "Bug", "icon-git-branch": "Branch", "icon-book-open": "Book", "icon-beaker": "Beaker", "icon-shield": "Shield", "icon-rocket": "Rocket",
        "color-blue": "Blue", "color-green": "Green", "color-amber": "Amber", "color-red": "Red", "color-purple": "Purple", access: "Access level", all: "Full", custom: "Custom", toolBaseline: "Tool baseline",
        "baseline-all": "All tools", "baseline-readonly": "Read-only tools", "baseline-edit-only": "Read and edit tools", "baseline-custom": "Custom filters", fileEdits: "Allow file edits", webTools: "Allow web tools", bash: "Bash", delegation: "Delegation",
        "policy-all": "Full access", "policy-readonly": "Read-only commands", "policy-allow": "Allow", "policy-readonly-only": "Read-only targets", "policy-deny": "Deny", worktree: "Allow worktree changes", todo: "Continue unfinished to-dos automatically",
        model: "Model", keepCurrent: "Keep current", modelEmpty: "Choose a model", catalogFailed: "Models unavailable · Retry", catalogEmpty: "No models · Refresh", catalogLoading: "Loading models…", effortProviderDefault: "Provider default", pickerEffort: "Reasoning effort", pickerModel: "Choose model",
        fallback: "Use a fallback chain", removeFallback: "Remove fallback", addFallback: "Add fallback", capabilityPreset: "Capability Preset", advanced: "Advanced", fileId: "File ID", path: "Storage path", pathUnavailable: "Not yet available",
        permissionPreset: "Permission Preset", restoreModel: "Restore the previous model on exit", restoreCapabilities: "Restore previous Capabilities on exit", description: "Short description", allowTools: "Allowed tool names (optional)", denyTools: "Denied tool names",
        diagnostics: "Diagnostics", noDiagnostics: "No file issues found.", operation: "Last operation", saveIn: "Save in", save: "Save", delete: "Delete", deleteTitle: "Delete this mode?", deleteBody: "The mode file for {name} will be removed.", cancel: "Cancel",
        duplicateProfile: "Duplicate to Profile", copySuffix: " Copy", requiredName: "Enter a mode name.", invalidId: "Use a non-reserved File ID with lowercase letters, numbers, or hyphens.", idConflict: "A mode with this File ID already exists in this scope.",
        scopeUnavailable: "This storage scope is unavailable.", mutationFailed: "The change could not be saved; see Advanced for details.",
      },
      zh: {
        studioSubtitle: "创建可复用的指令和控制，定义会话的工作方式。", newMode: "新建模式", newTitle: "新建模式", modeList: "模式列表", editor: "模式编辑器", studioEmpty: "选择一个模式查看，或新建模式。",
        studioLoadFailed: "无法加载模式库。", retry: "重试", name: "名称", icon: "图标", color: "颜色", automatic: "自动", instructions: "指令（Markdown）",
        "icon-code": "代码", "icon-terminal": "终端", "icon-bug": "缺陷", "icon-git-branch": "分支", "icon-book-open": "书本", "icon-beaker": "烧杯", "icon-shield": "盾牌", "icon-rocket": "火箭",
        "color-blue": "蓝色", "color-green": "绿色", "color-amber": "琥珀色", "color-red": "红色", "color-purple": "紫色", access: "访问级别", all: "完整", custom: "自定义", toolBaseline: "工具基准",
        "baseline-all": "所有工具", "baseline-readonly": "只读工具", "baseline-edit-only": "读取和编辑工具", "baseline-custom": "自定义筛选", fileEdits: "允许编辑文件", webTools: "允许联网工具", bash: "Bash", delegation: "委派",
        "policy-all": "完整访问", "policy-readonly": "只读命令", "policy-allow": "允许", "policy-readonly-only": "仅限只读目标", "policy-deny": "禁止", worktree: "允许修改车道", todo: "自动续推未完成的待办事项",
        model: "模型", keepCurrent: "保持当前", modelEmpty: "选择模型", catalogFailed: "模型列表不可用 · 重试", catalogEmpty: "暂无模型 · 刷新", catalogLoading: "正在加载模型…", effortProviderDefault: "供应商默认", pickerEffort: "推理强度", pickerModel: "选择模型",
        fallback: "使用回退链", removeFallback: "移除回退模型", addFallback: "添加回退模型", capabilityPreset: "能力预设", advanced: "高级", fileId: "文件 ID", path: "存储路径", pathUnavailable: "暂不可用",
        permissionPreset: "权限预设", restoreModel: "退出时恢复之前的模型", restoreCapabilities: "退出时恢复之前的能力", description: "简短说明", allowTools: "允许的工具名称（可选）", denyTools: "禁止的工具名称",
        diagnostics: "诊断", noDiagnostics: "未发现文件问题。", operation: "最近一次操作", saveIn: "保存位置", save: "保存", delete: "删除", deleteTitle: "删除此模式？", deleteBody: "将删除 {name} 的模式文件。", cancel: "取消",
        duplicateProfile: "复制到个人", copySuffix: "副本", requiredName: "请输入模式名称。", invalidId: "请使用由小写字母、数字或连字符组成的非保留文件 ID。", idConflict: "此范围内已有相同文件 ID 的模式。",
        scopeUnavailable: "此存储范围不可用。", mutationFailed: "无法保存更改，请在「高级」中查看详情。",
      },
    };
    return { ModeStudio, ModeEditor, makeDraft, saveRequest, newId, accessOf, dictionaries };
  },
});
