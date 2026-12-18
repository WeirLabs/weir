window.__ModuleLoader__.load({
  id: "weir-harness",
  chunk: "client.status-model.js",
  factory: (require) => {
    const en = {
      details: "Run details", stale: "Out of date", unavailableData: "Unavailable", loading: "Loading…",
      more: "Show more", less: "Show less", blockedCount: "{count} blocked", location: "Session panel › Weir",
      shortMoved: "Base moved", shortStale: "Stale", shortLocation: "Weir panel",
      activeLane: "{count} active lane", activeLanes: "{count} active lanes",
      moved: "Lane base changed", modeOn: "Mode on", awaiting: "{count} awaiting approval", entries: "{count} entries",
      compactPending: "Waiting for compaction", compactBlocked: "Compaction blocked", open: "Open {name}",
      running: "Running",
      waiting_children: "Waiting for subagents",
      waiting_user: "Waiting for you",
      needs_adjudication: "Needs review",
      error_stopped: "Stopped",
      idle: "Ready",
      retrying: "Auto-retrying",
      gateChildren: "Completion notice waits for subagents",
      gateChildrenShort: "Notify when done",
      gateUser: "Waiting for your response",
      gateSettling: "Notification quiet period",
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
      taskIdle: "No task taken on",
      taskActive: "Task in progress",
      taskWaiting: "Waiting",
      taskPaused: "Task paused",
      taskBlocked: "Task blocked",
      taskStalled: "Task stalled",
      taskReview: "Awaiting verification",
      taskStopped: "Continuation stopped",
      taskRetrying: "Waiting to retry",
      taskFailed: "Task failed",
      taskUnknown: "Task status unknown",
      taskDone: "Task complete",
      taskDisabled: "Auto-continue off",
      taskRevoked: "Scope expired",
      taskOn: "Auto-continue on",
      taskCount: "Retries sent: {count}",
      taskDue: "Next retry: {time}",
      reasonInput: "New input",
      reasonQueue: "Messages queued",
      reasonInteraction: "User response needed",
      reasonPlan: "Plan mode",
      reasonMode: "Mode restriction",
      reasonDisabled: "Disabled in settings",
      reasonJobs: "Background work",
      reasonChildren: "Subagents",
      reasonCompaction: "Context compaction",
      reasonPause: "Pause requested",
      reasonDependency: "Unresolved dependency",
      reasonReview: "Verification required",
      reasonProgress: "No new progress",
      reasonInterrupt: "Interrupted",
      reasonStop: "Stop requested",
      reasonProvider: "Provider error",
      reasonBudget: "Limit reached",
      reasonDelivery: "Delivery unconfirmed",
      reasonScope: "Scope changed",
      reasonSource: "Source changed",
      reasonProjection: "Task data unavailable",
      reasonEvidence: "Evidence pending",
      reasonRange: "Scope uncertain",
      reasonBusy: "Agent busy",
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
      details: "运行详情", stale: "已过期", unavailableData: "暂不可用", loading: "加载中…",
      more: "显示更多", less: "收起", blockedCount: "{count} 项受阻", location: "会话面板 › Weir",
      shortMoved: "基线变动", shortStale: "过期", shortLocation: "Weir 分区",
      activeLane: "{count} 条活跃车道", activeLanes: "{count} 条活跃车道",
      moved: "车道基线变化", modeOn: "模式开启", awaiting: "{count} 待批准", entries: "{count} 条",
      compactPending: "等待压缩", compactBlocked: "压缩受阻", open: "打开{name}",
      running: "运行中",
      waiting_children: "等待子代理",
      waiting_user: "等待你回复",
      needs_adjudication: "待裁决",
      error_stopped: "已停止",
      idle: "就绪",
      retrying: "自动重试",
      gateChildren: "子代理全部完成后发送通知",
      gateChildrenShort: "完成后通知",
      gateUser: "等待你的确认或回复",
      gateSettling: "通知静默期",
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
      taskIdle: "未接手任务",
      taskActive: "任务推进中",
      taskWaiting: "等待中",
      taskPaused: "任务已暂停",
      taskBlocked: "任务受阻",
      taskStalled: "任务停滞",
      taskReview: "待验收",
      taskStopped: "续推已停止",
      taskRetrying: "等待重试",
      taskFailed: "任务失败",
      taskUnknown: "任务状态未知",
      taskDone: "任务已完成",
      taskDisabled: "续推已关闭",
      taskRevoked: "执行范围已失效",
      taskOn: "续推已开启",
      taskCount: "已投递重试 {count} 次",
      taskDue: "下次重试：{time}",
      reasonInput: "新输入",
      reasonQueue: "消息排队中",
      reasonInteraction: "需要用户回复",
      reasonPlan: "计划模式",
      reasonMode: "模式限制",
      reasonDisabled: "设置已关闭",
      reasonJobs: "后台任务",
      reasonChildren: "子代理",
      reasonCompaction: "上下文压缩",
      reasonPause: "已请求暂停",
      reasonDependency: "依赖未解决",
      reasonReview: "需要验收",
      reasonProgress: "无新进展",
      reasonInterrupt: "已中断",
      reasonStop: "已请求停止",
      reasonProvider: "供应商错误",
      reasonBudget: "达到上限",
      reasonDelivery: "投递未确认",
      reasonScope: "执行范围已变更",
      reasonSource: "来源已变更",
      reasonProjection: "任务数据不可用",
      reasonEvidence: "等待证据",
      reasonRange: "范围不明确",
      reasonBusy: "代理忙碌",
      normal: "正常",
      soft: "偏高",
      hard: "过高",
      unknown: "未知",
      unavailable: "—",
      hours: "{n} 小时",
      minutes: "{n} 分",
      seconds: "{n} 秒",
    };
    function taskSummary(driver, t) {
      if (!driver || (!driver.source && ["idle", "disabled"].includes(driver.state))) return null;
      const key = (prefix, value) => value && prefix + value[0].toUpperCase() + value.slice(1);
      const state = key("task", driver.state);
      const reason = key("reason", driver.reason);
      const retry = driver.state === "retrying";
      const due = retry && Number.isFinite(driver.retryAt) && new Date(driver.retryAt);
      const source = driver.source === "todo" ? "Todo" : driver.source === "timeline" && "Timeline";
      return [source, driver.enabled && t("taskOn"), t(Object.hasOwn(en, state) ? state : "taskUnknown"),
        reason && Object.hasOwn(en, reason) && t(reason),
        (retry || driver.retryCount > 0) && Number.isSafeInteger(driver.retryCount) && t("taskCount", { count: driver.retryCount }),
        due && Number.isFinite(due.getTime()) && t("taskDue", { time: due.toLocaleTimeString() }),
      ].filter(Boolean).join(" · ");
    }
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
      retrying: "activity",
      blocked: "attention",
      failed: "error",
      completed: "success",
    };
    const childTone = (status) => Object.hasOwn(childTones, status) ? childTones[status] : "neutral";
    const childRank = status => status === "blocked" ? 0 : status === "retrying" ? 1 : isActiveChildStatus(status) ? 2 : 3;
    const POLL_MS = 2000;
    const TICK_MS = 1000;
    const isActiveChildStatus = (status) => status === "running" || status === "retrying" || status === "stopping";
    const isActive = snapshot => snapshot?.isWeir && ["running", "waiting_children", "waiting_user", "needs_adjudication"].includes(snapshot.phase);
    const shouldPoll = ({ snapshot, hidden }) => Boolean(!hidden && isActive(snapshot));
    const shouldTick = ({ snapshot, hidden }) => Boolean(!hidden && isActive(snapshot) && (
      Number.isFinite(snapshot.episode?.elapsedMs) || supervised(snapshot.children).some(({ child }) => isActiveChildStatus(child.status) && Number.isFinite(child.elapsedMs))
    ));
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
      const tickEpisode = isActive(snapshot) && Number.isFinite(snapshot.episode?.elapsedMs);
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

    function supervised(children) {
      return groupChildren(children).flatMap(([, items]) => items).filter(({ child }) =>
        child.group || child.lane === "group" || child.lane?.startsWith?.("lane:") || ["blocked", "retrying"].includes(child.status)
      ).sort((a, b) => childRank(a.child.status) - childRank(b.child.status));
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
      const byJob = new Map(rows.filter(c => c.jobId && c.childId).map(c => [c.jobId, c.childId]));
      const merged = new Map(), groups = new Map();
      for (const row of rows) {
        const id = row.childId || byJob.get(row.jobId);
        const key = id ? `child:${id}` : `job:${row.jobId}`;
        const prev = merged.get(key);
        const preferPrevious = prev && (childRank(prev.status) < childRank(row.status) ||
          (childRank(prev.status) === childRank(row.status) && (prev.group || !row.childId)));
        merged.set(key, preferPrevious ? { ...row, ...prev } : { ...prev, ...row });
      }
      for (const [key, child] of merged) {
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
      formatDuration, taskSummary, notifyGateSummary, notifyGateTone, supervised, maskingSummary, childSummary, groupChildren,
    };
  },
});
