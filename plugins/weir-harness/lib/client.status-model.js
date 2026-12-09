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
      gateChildren: "Completion notice waits for subagents",
      gateChildrenShort: "Notify when done",
      gateUser: "Waiting for your response",
      gateSettling: "Confirming completion",
      gateClear: "Notifications active",
      children: "Subagents",
      noChildren: "No active subagents",
      active: "{count} active",
      totalChildren: "{count} total",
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
      worktreeLane: "Worktree",
      retries: "Retry {count}",
      modeLabel: "Mode",
      contextLabel: "Context",
      maskingOn: "Masking on",
      maskingHistory: "{count} masked · ~{tokens} tokens reclaimed",
      todosLabel: "Tasks",
      worktreesLabel: "Worktrees",
      blackboardLabel: "Blackboard",
      contextShort: "Context {percent}%",
      driverOff: "Auto-continue off",
      driverArmed: "Auto-continue ready",
      driverPaused: "Auto-continue paused",
      driverRetrying: "Auto-continue retrying",
      normal: "Normal",
      soft: "Elevated",
      hard: "High",
      unknown: "Unknown",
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
      gateChildren: "子代理全部完成后发送通知",
      gateChildrenShort: "完成后通知",
      gateUser: "等待你的确认或回复",
      gateSettling: "正在确认已完成",
      gateClear: "通知已就绪",
      children: "子代理",
      noChildren: "当前无子代理任务",
      active: "{count} 个运行中",
      totalChildren: "共 {count} 项",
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
      retries: "重试 {count} 次",
      modeLabel: "模式",
      contextLabel: "上下文",
      maskingOn: "遮蔽已开启",
      maskingHistory: "已遮蔽 {count} 项 · 估算回收 {tokens} token",
      todosLabel: "待办",
      worktreesLabel: "Worktree",
      blackboardLabel: "黑板",
      contextShort: "上下文 {percent}%",
      driverOff: "续推已关",
      driverArmed: "续推就绪",
      driverPaused: "续推暂停",
      driverRetrying: "续推重试中",
      normal: "正常",
      soft: "偏高",
      hard: "过高",
      unknown: "未知",
      unavailable: "—",
      hours: "{n} 小时",
      minutes: "{n} 分",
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
    const childTones = {
      running: "activity",
      stopping: "activity",
      retrying: "attention",
      blocked: "attention",
      failed: "error",
      completed: "success",
    };
    const childTone = (status) => Object.hasOwn(childTones, status) ? childTones[status] : "neutral";
    const childRank = (status) => status === "blocked" || status === "failed" ? 0
      : status === "running" || status === "retrying" || status === "stopping" ? 1 : 2;
    const POLL_MS = 2000;
    const TICK_MS = 1000;
    const isActiveChildStatus = (status) => status === "running" || status === "retrying" || status === "stopping";
    const shouldPoll = ({ snapshot, popoverOpen, hidden }) => Boolean(!hidden && snapshot?.isWeir && (popoverOpen || snapshot.phase !== "idle"));
    const shouldTick = ({ snapshot, popoverOpen, hidden }) => Boolean(
      !hidden && snapshot?.isWeir && (
        (snapshot.phase !== "idle" && Number.isFinite(snapshot.episode?.elapsedMs)) ||
        (popoverOpen && Array.isArray(snapshot.children) && snapshot.children.some(child => isActiveChildStatus(child?.status) && Number.isFinite(child?.elapsedMs)))
      ),
    );
    function nextTickDelayMs(snapshot, deltaMs = 0) {
      const base = snapshot?.phase !== "idle" && Number.isFinite(snapshot?.episode?.elapsedMs)
        ? snapshot.episode.elapsedMs + Math.max(0, deltaMs)
        : null;
      if (base === null) return TICK_MS;
      const remainder = TICK_MS - (Math.floor(base) % TICK_MS);
      return remainder < 50 ? TICK_MS : remainder;
    }
    function projectLiveElapsed(snapshot, deltaMs = 0) {
      if (!snapshot?.isWeir || !Number.isFinite(deltaMs) || deltaMs <= 0) return snapshot;
      const tickEpisode = snapshot.phase !== "idle" && Number.isFinite(snapshot.episode?.elapsedMs);
      const hasTickingChild = Array.isArray(snapshot.children) && snapshot.children.some(child => isActiveChildStatus(child?.status) && Number.isFinite(child?.elapsedMs));
      if (!tickEpisode && !hasTickingChild) return snapshot;
      return {
        ...snapshot,
        ...(tickEpisode ? { episode: { ...snapshot.episode, elapsedMs: snapshot.episode.elapsedMs + deltaMs } } : {}),
        ...(hasTickingChild ? {
          children: snapshot.children.map(child => (isActiveChildStatus(child?.status) && Number.isFinite(child?.elapsedMs)
            ? { ...child, elapsedMs: child.elapsedMs + deltaMs } : child)),
        } : {}),
      };
    }
    const notifyGateSummary = (gate) => gate?.waitingUser ? "gateUser"
      : gate?.awaitingChildren ? "gateChildren" : gate?.settling ? "gateSettling" : "gateClear";
    const notifyGateTone = (gate) => gate?.waitingUser ? "attention"
      : gate?.awaitingChildren || gate?.settling ? "activity" : null;
    const text = (key, values = {}) => (en[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => String(values[name] ?? ""));

    function formatDuration(ms, t = text) {
      if (!Number.isFinite(ms) || ms < 0) return t("unavailable");
      const total = Math.floor(ms / 1000);
      const hours = Math.floor(total / 3600);
      const minutes = Math.floor(total / 60) % 60;
      const seconds = total % 60;
      if (hours > 0) return [t("hours", { n: hours }), minutes > 0 && t("minutes", { n: minutes })].filter(Boolean).join(" ");
      if (minutes > 0) return [t("minutes", { n: minutes }), seconds > 0 && t("seconds", { n: seconds })].filter(Boolean).join(" ");
      return t("seconds", { n: seconds });
    }

    const compactTokens = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
    function maskingSummary(masking, t = text) {
      const count = masking?.maskedCount;
      if (Number.isSafeInteger(count) && count > 0) {
        const tokens = compactTokens.format(masking.totalReclaimedTokens).toLowerCase();
        return t("maskingHistory", { count, tokens });
      }
      return masking?.enabled === true ? t("maskingOn") : null;
    }

    function dockSummary(snapshot, t = text) {
      if (!snapshot?.isWeir) return [];
      const parts = [];
      const active = snapshot.activeChildrenCount ?? 0;
      if (active > 0) parts.push(t("active", { count: active }));
      if (snapshot.phase !== "idle" && Number.isFinite(snapshot.episode?.elapsedMs) && snapshot.episode.elapsedMs > 0) {
        parts.push(formatDuration(snapshot.episode.elapsedMs, t));
      }
      if (parts.length === 0) {
        const gate = snapshot.notifyGate;
        if (gate?.waitingUser) parts.push(t("gateUser"));
        else if (gate?.awaitingChildren) parts.push(t("gateChildrenShort"));
        else if (gate?.settling) parts.push(t("gateSettling"));
      }
      return parts;
    }

    function childSummary(child, t = text) {
      const states = ["running", "retrying", "blocked", "stopping", "completed", "terminated", "failed"];
      const state = states.includes(child.status) ? child.status : child.status === "idle" ? "childIdle" : "childUnknown";
      const lane = typeof child.lane === "string" && child.lane.startsWith("lane:") ? "worktreeLane"
        : child.lane === "group" || child.lane === "continuable" ? child.lane : "oneShot";
      return {
        label: child.label || child.childId || child.jobId || t("childUnnamed"),
        state: t(state),
        tone: childTone(child.status),
        lane: t(lane),
        retries: child.retries > 0 ? t("retries", { count: child.retries }) : null,
        elapsed: Number.isFinite(child.elapsedMs) ? formatDuration(child.elapsedMs, t) : null,
        summary: typeof child.summary === "string" ? child.summary : null,
      };
    }

    // The host already deduplicates by child/job identity. Keep a single row
    // even if a job-only record and its resolved child arrive together, and
    // float urgent/active rows above settled ones without losing sibling order.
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
      const ordered = [...groups].map(([group, items]) => {
        items.sort((a, b) => childRank(a.child.status) - childRank(b.child.status));
        const rank = items.reduce((best, item) => Math.min(best, childRank(item.child.status)), 2);
        return { group, items, rank };
      });
      ordered.sort((a, b) => a.rank - b.rank);
      return ordered.map(({ group, items }) => [group, items]);
    }

    return {
      en, zh, dictionaries: { en, zh }, phases, phasePresentation, childTone,
      POLL_MS, TICK_MS, shouldPoll, shouldTick, nextTickDelayMs, projectLiveElapsed,
      formatDuration, notifyGateSummary, notifyGateTone, dockSummary, maskingSummary, childSummary, groupChildren,
    };
  },
});
