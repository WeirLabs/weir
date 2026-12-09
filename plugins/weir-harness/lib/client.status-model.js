window.__ModuleLoader__.load({
  id: "weir-harness",
  chunk: "client.status-model.js",
  factory: (require) => {
    const en = {
      title: "Weir session status",
      running: "Running",
      waiting_children: "Waiting for subagents",
      waiting_user: "Waiting for you",
      needs_adjudication: "Needs review",
      error_stopped: "Stopped",
      idle: "Ready",
      retrying: "Retrying",
      elapsed: "Elapsed: {duration}",
      mode: "Mode: {mode}",
      gateChildren: "Completion notice waiting for subagents",
      gateUser: "Waiting for your response",
      gateSettling: "Confirming completion",
      gateClear: "Completion notice not held",
      children: "Subagents",
      noChildren: "No subagents to show",
      active: "Active: {count}",
      blocked: "Blocked",
      stopping: "Stopping",
      completed: "Completed",
      terminated: "Terminated",
      failed: "Failed",
      childIdle: "Idle",
      childUnknown: "Unknown",
      childUnnamed: "Subagent",
      oneShot: "One-shot",
      continuable: "Continuable",
      group: "Supervised",
      worktreeLane: "Worktree lane",
      retries: "Retries: {count}",
      todos: "Todos: {done}/{total}",
      todoDriver: "Auto-continue: {state}",
      driverOff: "Off",
      driverArmed: "Armed",
      driverPaused: "Paused",
      context: "Context: {level}",
      normal: "Normal",
      soft: "Elevated",
      hard: "High",
      unknown: "Unknown",
      worktrees: "Worktrees: {count}",
      blackboard: "Blackboard: {count}",
      unavailable: "—",
      hours: "{n}h",
      minutes: "{n}m",
      seconds: "{n}s",
    };
    const zh = {
      title: "Weir 会话状态",
      running: "运行中",
      waiting_children: "等待子代理",
      waiting_user: "等待你回复",
      needs_adjudication: "待裁决",
      error_stopped: "已停止",
      idle: "就绪",
      retrying: "重试中",
      elapsed: "已用时：{duration}",
      mode: "模式：{mode}",
      gateChildren: "完成通知等待子代理结算",
      gateUser: "等待你的回应",
      gateSettling: "正在确认已完成",
      gateClear: "完成通知未被阻塞",
      children: "子代理",
      noChildren: "暂无子代理",
      active: "活跃：{count}",
      blocked: "已阻塞",
      stopping: "正在停止",
      completed: "已完成",
      terminated: "已终止",
      failed: "失败",
      childIdle: "空闲",
      childUnknown: "未知",
      childUnnamed: "子代理",
      oneShot: "一次性",
      continuable: "可续聊",
      group: "受监督",
      worktreeLane: "Worktree 车道",
      retries: "重试：{count} 次",
      todos: "待办：{done}/{total}",
      todoDriver: "自动续推：{state}",
      driverOff: "关闭",
      driverArmed: "已就绪",
      driverPaused: "已暂停",
      context: "上下文：{level}",
      normal: "正常",
      soft: "偏高",
      hard: "高",
      unknown: "未知",
      worktrees: "Worktree：{count}",
      blackboard: "黑板：{count}",
      unavailable: "—",
      hours: "{n} 小时",
      minutes: "{n} 分钟",
      seconds: "{n} 秒",
    };
    const phases = {
      running: { label: "running", tone: "activity" },
      waiting_children: { label: "waiting_children", tone: "activity" },
      waiting_user: { label: "waiting_user", tone: "attention" },
      needs_adjudication: { label: "needs_adjudication", tone: "attention" },
      error_stopped: { label: "error_stopped", tone: "error" },
      idle: { label: "idle", tone: "neutral" },
    };
    const phasePresentation = (phase) => Object.hasOwn(phases, phase) ? phases[phase] : phases.idle;
    const POLL_MS = 2000;
    const shouldPoll = ({ snapshot, popoverOpen, hidden }) => Boolean(!hidden && snapshot?.isWeir && (popoverOpen || snapshot.phase !== "idle"));
    const notifyGateSummary = (gate) => gate?.waitingUser ? "gateUser"
      : gate?.awaitingChildren ? "gateChildren" : gate?.settling ? "gateSettling" : "gateClear";
    const text = (key, values = {}) => (en[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => String(values[name] ?? ""));

    function formatDuration(ms, t = text) {
      if (!Number.isFinite(ms) || ms < 0) return t("unavailable");
      const seconds = Math.floor(ms / 1000);
      const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds / 60) % 60;
      return [hours > 0 && t("hours", { n: hours }), (hours > 0 || minutes > 0) && t("minutes", { n: minutes }),
        t("seconds", { n: seconds % 60 })].filter(Boolean).join(" ");
    }

    function childSummary(child, t = text) {
      const states = ["running", "retrying", "blocked", "stopping", "completed", "terminated", "failed"];
      const state = states.includes(child.status) ? child.status : child.status === "idle" ? "childIdle" : "childUnknown";
      const lane = typeof child.lane === "string" && child.lane.startsWith("lane:") ? "worktreeLane"
        : child.lane === "group" || child.lane === "continuable" ? child.lane : "oneShot";
      return {
        label: child.label || child.childId || child.jobId || t("childUnnamed"),
        state: t(state), lane: t(lane),
        retries: child.retries > 0 ? t("retries", { count: child.retries }) : null,
        elapsed: Number.isFinite(child.elapsedMs) ? formatDuration(child.elapsedMs, t) : null,
        summary: typeof child.summary === "string" ? child.summary : null,
      };
    }

    // The host already deduplicates by child/job identity. Keep a single row
    // even if a job-only record and its resolved child arrive together.
    function groupChildren(children) {
      const rows = Array.isArray(children) ? children.filter(child => child?.childId || child?.jobId) : [];
      const identifiedJobs = new Set(rows.filter(child => child.childId && child.jobId).map(child => child.jobId));
      const seen = new Set(), groups = new Map();
      for (const child of rows) {
        if (!child.childId && identifiedJobs.has(child.jobId)) continue;
        const key = child.childId ? `child:${child.childId}` : `job:${child.jobId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const group = child.group ?? null;
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push({ key, child });
      }
      return [...groups];
    }

    return { en, zh, dictionaries: { en, zh }, phases, phasePresentation, POLL_MS, shouldPoll,
      formatDuration, notifyGateSummary, childSummary, groupChildren };
  },
});
