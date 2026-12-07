window.__ModuleLoader__.load({
  id: "weir-harness",
  chunk: "client.mode-model.js",
  factory: () => {
    const PROJECTION = "weirMode";
    const ICONS = Object.freeze(["code", "terminal", "bug", "git-branch", "book-open", "beaker", "shield", "rocket"]);
    const COLORS = Object.freeze(["blue", "green", "amber", "red", "purple"]);
    const accentAliases = new Map([["cyan", "blue"], ["brand", "blue"], ["orange", "amber"], ["yellow", "amber"], ["magenta", "purple"]]);
    const BUILTIN_IDS = ["ask", "review", "architect", "debug"];
    const localizedBuiltin = mode => mode?.scope === "builtin" && BUILTIN_IDS.includes(mode.id);
    const SCOPES = Object.freeze(["builtin", "profile", "project"]);
    const OFF = Object.freeze({ kind: "off" });
    const RESERVED = ["default", "off", "list", "status", "pin"];
    const validId = id => typeof id === "string" && /^[a-z0-9-]+$/.test(id) && !RESERVED.includes(id);
    const text = value => typeof value === "string" ? value.trim() : "";
    const items = value => Array.isArray(value) ? value : [];
    const keyOf = mode => !mode || mode.kind === "off" ? "off" : `${mode.kind}:${mode.scope ?? ""}:${mode.id}`;
    const validSkill = name => typeof name === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);

    function badge(value) {
      const { kind, scope, id } = value ?? {};
      if (kind === "file" ? !SCOPES.includes(scope) || !validId(id) : kind !== "skill" || !validSkill(id)) return null;
      const name = text(value.name);
      if (!name) return null;
      return { kind, scope, id, name, icon: value.icon, color: value.color, description: value.description };
    }

    function stateOf(value) {
      return {
        active: badge(value?.active),
        pending: value?.pending?.kind === "off" ? OFF : badge(value?.pending),
        warnings: [...new Set(items(value?.warnings).map(text).filter(Boolean))],
      };
    }

    function catalogOf(value) {
      const entries = rows => items(rows).filter(row => badge(row)?.kind === "file" && row.definition && typeof row.path === "string");
      return {
        modes: entries(value?.modes), definitions: entries(value?.definitions),
        enabledSkills: items(value?.enabledSkills).map(badge).filter(row => row?.kind === "skill"),
        diagnostics: items(value?.diagnostics).filter(row => SCOPES.includes(row?.scope) && typeof row.path === "string" && typeof row.message === "string"),
        capabilityPresets: [...new Set(items(value?.capabilityPresets).filter(name => text(name)))], roots: value?.roots ?? {},
      };
    }

    function iconOf(mode) {
      return ICONS.includes(mode?.icon) ? mode.icon : mode?.kind === "skill" ? "pin" : "code";
    }
    const colorOf = mode => COLORS.includes(mode?.color) ? mode.color : accentAliases.get(mode?.color);
    const displayName = (mode, t) => localizedBuiltin(mode) ? t(`builtin-${mode.id}`) : mode?.name;

    function rowOf(mode, t) {
      const description = localizedBuiltin(mode) ? t(`describe-${mode.id}`) : text(mode.description);
      // Project provenance takes precedence when both cues apply.
      return {
        name: displayName(mode, t), subtitle: description.split(/\r?\n/, 1)[0],
        cue: mode.scope === "project" ? t("scope-project") : mode.definition?.tools?.preset === "readonly" ? t("readonly") : null,
      };
    }

    function warningOf(warnings, t) {
      const reasons = items(warnings);
      if (!reasons.length) return null;
      // The wire sends prose, not structured diagnostics. Never expose raw provider
      // failures on the pill; summarize each known family in the popover instead.
      if (reasons.some(reason => reason.startsWith("Pinned Skill "))) return t("pinDrift");
      if (reasons.some(reason => reason.includes("Project modes cannot escalate permissions."))) return t("projectEscalation");
      if (reasons.some(reason => reason.startsWith("Mode \"") && reason.includes(" is unavailable."))) return t("modeMissing");
      if (reasons.length > 1) return t("modeWarnings");
      if (reasons[0].startsWith("Mode model unchanged")) return t("modelWarning");
      if (reasons[0].startsWith("Capability Preset ") || reasons[0].startsWith("Mode Capabilities ")) return t("presetWarning");
      if (reasons[0].startsWith("Permission Preset ")) return t("permissionWarning");
      return t("modeWarnings");
    }

    function statusWarnings(projected, fresh) {
      if (!fresh || keyOf(projected.active) !== keyOf(fresh.active) || keyOf(projected.pending) !== keyOf(fresh.pending)) return projected.warnings;
      return [...new Set([...projected.warnings, ...fresh.warnings])];
    }

    function createModeChannel(connection) {
      const read = async (method, args) => {
        const result = await connection.rpc.call("/api", `weirModes/${method}`, { args });
        if (result?.ok !== true || !result.value || typeof result.value !== "object") throw new Error(result?.error?.message || `Modes ${method} is unavailable.`);
        return result.value;
      };
      const change = async (method, sessionId, request) => {
        const value = await read(method, { sessionId, request });
        if (value.ok !== true) throw new Error(value.error || `Modes ${method} failed.`);
        return value;
      };
      return {
        catalog: async (sessionId = null) => catalogOf(await read("catalog", { sessionId })),
        status: async sessionId => {
          if (typeof sessionId !== "string" || !sessionId) throw new Error("Mode status requires a session.");
          return stateOf(await read("status", { sessionId }));
        },
        save: (sessionId, request) => change("save", sessionId, request),
        delete: (sessionId, request) => change("delete", sessionId, request),
        duplicate: (sessionId, request) => change("duplicate", sessionId, request),
      };
    }

    function commandFor(target) {
      if (target?.kind === "off") return "/mode off";
      if (target?.kind === "file" && validId(target.id)) return `/mode ${target.id}`;
      if (target?.kind === "skill" && validSkill(target.id)) return `/mode pin ${target.id}`;
      throw new Error("Invalid mode target.");
    }

    async function executeMode(commands, sessionId, target) {
      const response = await commands.execute(sessionId, commandFor(target), []);
      const result = response?.value?.result;
      if (response?.ok !== true || result?.kind !== "success") throw new Error(response?.error?.message || result?.text || "Mode switch failed.");
    }

    function skillPinOf(row, appliedSkills, active, skillEntryKeyOf) {
      if (row?.status !== "parsed" || row.conflict || !row.identity || !validSkill(row.name)) return null;
      const key = skillEntryKeyOf(row.identity);
      if (!key || !items(appliedSkills).some(identity => skillEntryKeyOf(identity) === key)) return null;
      const pressed = active?.kind === "skill" && active.id === row.name;
      return { pressed, target: pressed ? OFF : { kind: "skill", id: row.name } };
    }

    function mainSessionOf(list) {
      return Object.values(list?.byId ?? {}).find(row => (row.retainedBy?.mainView ?? 0) > 0)?.id ?? null;
    }

    const dictionaries = {
      en: {
        mode: "Mode", default: "Default", exit: "Exit mode", pending: "Mode change queued for the next step", warning: "Mode notice",
        readonly: "Read-only", "scope-builtin": "Built-in", "scope-profile": "Profile", "scope-project": "Project",
        "builtin-ask": "Ask", "builtin-review": "Review", "builtin-architect": "Architect",
        "describe-ask": "Answer questions without changing the workspace.", "describe-review": "Find actionable problems without editing files.", "describe-architect": "Evaluate designs and trade-offs without implementing them.",
        "builtin-debug": "Debug", "describe-debug": "Diagnose issues with hypotheses, verify root cause, and clean up temporary instrumentation.",
        pinSection: "Pin an enabled Skill", manage: "Manage modes…", loading: "Loading modes…", loadFailed: "Modes could not be loaded.", manageFailed: "Settings could not be opened.",
        switchFailed: "The mode could not be changed.", pin: "Pin as Mode: {name}", unpin: "Unpin Mode: {name}",
        pinDrift: "The pinned Skill is no longer enabled or available.", modeMissing: "This mode is unavailable; exit it to return to Default.",
        projectEscalation: "Project modes cannot loosen session permissions.", modeWarnings: "Some mode settings could not be applied or restored.",
        modelWarning: "The mode’s model selection could not be applied or restored.", presetWarning: "The Capability Preset could not be applied or restored.", permissionWarning: "The Permission Preset could not be applied.",
      },
      zh: {
        mode: "模式", default: "默认", exit: "退出模式", pending: "模式更改将在下一步生效", warning: "模式提示",
        readonly: "只读", "scope-builtin": "内置", "scope-profile": "个人", "scope-project": "项目",
        "builtin-ask": "问答", "builtin-review": "审查", "builtin-architect": "架构",
        "describe-ask": "回答问题，不修改工作区。", "describe-review": "找出可修复的问题，不编辑文件。", "describe-architect": "评估设计与取舍，不实施变更。",
        "builtin-debug": "调试", "describe-debug": "用假设定位问题、验证根因，并清理临时诊断手段。",
        pinSection: "固定已启用的技能", manage: "管理模式…", loading: "正在加载模式…", loadFailed: "无法加载模式。", manageFailed: "无法打开设置。",
        switchFailed: "无法更改模式。", pin: "固定为模式：{name}", unpin: "取消固定模式：{name}",
        pinDrift: "固定的技能已停用或不可用。", modeMissing: "此模式不可用，请退出以返回默认模式。",
        projectEscalation: "项目模式不能放宽会话权限。", modeWarnings: "部分模式设置未能应用或恢复。",
        modelWarning: "未能应用或恢复模式的模型选择。", presetWarning: "未能应用或恢复能力预设。", permissionWarning: "未能应用权限预设。",
      },
    };

    return { PROJECTION, ICONS, COLORS, SCOPES, OFF, validId, validSkill, stateOf, catalogOf, keyOf, iconOf, colorOf, displayName, rowOf, warningOf, statusWarnings,
      createModeChannel, commandFor, executeMode, skillPinOf, mainSessionOf, dictionaries };
  },
});
