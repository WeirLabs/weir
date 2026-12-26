window.__ModuleLoader__.load({
  id: "weir-harness",
  chunk: "client.status-view.js",
  factory: (require) => {
    const { useState, useMemo, useSyncExternalStore } = require("react");
    const { jsx, jsxs } = require("react/jsx-runtime");
    const empty = { snapshot: null, stale: false, receivedAt: 0, now: 0 };
    function matchesSession(raw, id, preset) {
      return Boolean(id) && (preset === "weir" || preset === "weir-creative") &&
        raw?.sessionId === id && raw.isWeir === true && raw.presetId === preset;
    }
    function validChild(child) {
      if (!child?.status || typeof child.status !== "string" || !(child.childId || child.jobId)) return false;
      return [child.childId, child.jobId, child.group, child.label, child.lane].every(value => value == null || typeof value === "string");
    }
    // Only committed panel subscribers need a clock; the dock observes facts.
    function createStatusReader({ model, fetchView, subscribeSession, document }) {
      const sessions = new Map();
      // An aborted transport still consumes capacity across component remounts.
      const active = new Map(), waiting = new Set();
      let total = 0;
      function session(id, preset) {
        let state = empty, timer, tickTimer, request, refreshPending = false, queued = false;
        const listeners = new Set();
        const clocks = new Set();
        let offSession;
        const publish = (next) => {
          state = next;
          for (const listener of listeners) listener();
        };
        const scheduleTick = () => {
          clearTimeout(tickTimer);
          if (!clocks.size || !model.shouldTick?.({ snapshot: state.snapshot, hidden: document.hidden })) return;
          const delta = Math.max(0, state.now - state.receivedAt);
          const delay = model.nextTickDelayMs ? model.nextTickDelayMs(state.snapshot, delta) : 1000;
          tickTimer = setTimeout(() => {
            if (!listeners.size || document.hidden) return;
            publish({ ...state, now: Math.max(state.now, Date.now()) });
            scheduleTick();
          }, delay);
        };
        const schedule = () => {
          clearTimeout(timer);
          if (listeners.size && !request && model.shouldPoll({ snapshot: state.snapshot, hidden: document.hidden })) {
            timer = setTimeout(read, model.POLL_MS);
          }
        };
        const stabilizeSnapshot = (prev, next) => {
          if (!next?.isWeir || next.phase === "idle" || prev.snapshot?.phase === "idle") return next;
          if (prev.snapshot?.presetId !== next.presetId) return next;
          const previous = model.projectLiveElapsed?.(prev.snapshot, Math.max(0, prev.now - prev.receivedAt));
          if (previous?.children && Array.isArray(next.children)) next = { ...next, children: next.children.map(child => {
            const old = previous.children.find(c => child.childId ? c.childId === child.childId : child.jobId && c.jobId === child.jobId);
            return old?.elapsedMs > child.elapsedMs && Number.isFinite(child.elapsedMs) && old.status === child.status && old.startedAt === child.startedAt
              ? { ...child, elapsedMs: old.elapsedMs } : child;
          }) };
          if (!Number.isFinite(next.episode?.elapsedMs) || !Number.isFinite(prev.snapshot?.episode?.elapsedMs)) return next;
          const prevStart = prev.snapshot.episode.startedAt;
          const nextStart = next.episode.startedAt;
          if (prevStart != null && nextStart != null && prevStart !== nextStart) return next;
          const floor = prev.snapshot.episode.elapsedMs + Math.max(0, prev.now - prev.receivedAt);
          return next.episode.elapsedMs < floor
            ? { ...next, episode: { ...next.episode, elapsedMs: floor } }
            : next;
        };
        async function read() {
          clearTimeout(timer);
          if (!listeners.size || document.hidden) return;
          if (request) { refreshPending = true; return; }
          function unavailable() {
            publish({ ...state, stale: true });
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
            refreshPending = false;
            controller.abort();
            unavailable();
          }, 5000);
          controller.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });
          const startedAt = Date.now();
          try {
            const raw = await fetchView(id, controller.signal);
            if (request !== controller) return;
            if (!matchesSession(raw, id, preset)) {
              clearTimeout(tickTimer);
              publish({ ...empty, mismatch: true });
              return;
            }
            const cold = raw.live === false && raw.phase === "idle" && raw.children === null &&
              raw.activeChildrenCount === null && raw.blockedChildrenCount === null;
            if (typeof raw.phase !== "string" || !Object.hasOwn(model.phases, raw.phase) ||
                (!cold && (!Array.isArray(raw.children) || !raw.children.every(validChild) ||
                raw.children.filter(child => child.status === "blocked").length !== raw.blockedChildrenCount))) {
              throw new Error("Invalid session snapshot");
            }
            const now = Date.now();
            const receivedAt = now - Math.floor(Math.max(0, now - startedAt) / 2);
            const snapshot = stabilizeSnapshot(state, raw);
            publish({ snapshot, receivedAt, now, stale: false });
            scheduleTick();
          } catch {
            if (request === controller) unavailable();
          }
          finally {
            clearTimeout(deadline);
            total--;
            if (active.get(id) === 1) active.delete(id);
            else active.set(id, active.get(id) - 1);
            for (const retry of [...waiting]) retry();
            if (request === controller) {
              request = null;
              if (refreshPending) { refreshPending = false; refresh(); }
              else schedule();
            }
          }
        }
        function refresh() {
          if (queued) return;
          queued = true;
          queueMicrotask(() => { queued = false; void read(); });
        }
        const pause = () => {
          clearTimeout(timer);
          clearTimeout(tickTimer);
          waiting.delete(refresh);
          request?.abort();
          request = null;
          refreshPending = false;
        };
        const onVisibility = () => { if (document.hidden) pause(); else refresh(); };
        function retire() {
          pause();
          offSession?.();
          offSession = undefined;
          document.removeEventListener("visibilitychange", onVisibility);
          document.defaultView?.removeEventListener("focus", refresh);
          state = empty;
          listeners.clear();
          clocks.clear();
          if (sessions.get(id) === store) sessions.delete(id);
        }
        const store = {
          preset, retire,
          getSnapshot: () => state,
          refresh,
          subscribe(listener, clock = true) {
            if (clock) clocks.add(listener);
            // acquire() is called by the subscribing component after commit.
            listeners.add(listener);
            if (listeners.size === 1) {
              offSession = subscribeSession?.(id, refresh);
              document.addEventListener("visibilitychange", onVisibility);
              document.defaultView?.addEventListener("focus", refresh);
            }
            if (!request) refresh();
            scheduleTick();
            return () => {
              listeners.delete(listener);
              clocks.delete(listener);
              if (!clocks.size) clearTimeout(tickTimer);
              if (listeners.size) return;
              retire();
            };
          },
        };
        return store;
      }
      return {
        get: (id) => sessions.get(id),
        acquire(id, preset) {
          let store = sessions.get(id);
          if (!store || store.preset !== preset) {
            store?.retire();
            sessions.set(id, store = session(id, preset));
          }
          return store;
        },
      };
    }

    // One shared reader batches mounted sidebar rows instead of polling per row.
    const SIDEBAR_BATCH_MS = 40;
    const SIDEBAR_POLL_MS = 2000;
    const SIDEBAR_BATCH_LIMIT = 100;
    const PROJECTION_REFRESH_MS = 6000;
    function createSidebarReader({ fetchSidebar, refreshProjections, document }) {
      const rows = new Map();
      let timer, request, active = 0, waiting = false;
      const projections = new Set();
      function schedule(delay) {
        clearTimeout(timer);
        if (!document.hidden && rows.size && !request) timer = setTimeout(read, delay);
      }
      async function read() {
        if (document.hidden || !rows.size || request) return;
        if (active >= 2) { waiting = true; return; }
        const controller = request = new AbortController();
        active++;
        waiting = false;
        const deadline = setTimeout(() => {
          if (request === controller) { pause(); schedule(SIDEBAR_POLL_MS); }
        }, 5000);
        controller.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });
        const batch = [...rows];
        try {
          for (let i = 0; i < batch.length; i += SIDEBAR_BATCH_LIMIT) {
            if (controller.signal.aborted) break;
            const slice = batch.slice(i, i + SIDEBAR_BATCH_LIMIT);
            const values = await fetchSidebar(slice.map(([id]) => id), controller.signal);
            if (controller.signal.aborted || document.hidden) break;
            const now = Date.now();
            for (const [id, row] of slice) {
              if (rows.get(id) !== row) continue;
              row.snapshot = values && Object.hasOwn(values, id) ? values[id] : null;
              if (projections.size < 16 && !projections.has(id) && row.snapshot?.isWeir && row.snapshot.phase === "waiting_children" && now >= row.refreshAt) {
                row.refreshAt = now + PROJECTION_REFRESH_MS;
                // Only ask the native projection reader. The host controls the
                // row's Loading state; no synthetic api-session/status events.
                projections.add(id);
                Promise.resolve().then(() => {
                  if (rows.get(id) === row && !controller.signal.aborted && !document.hidden) return refreshProjections?.(id);
                }).catch(() => {}).finally(() => projections.delete(id));
              }
              for (const listener of row.listeners) listener();
            }
          }
        } catch { /* Keep the last row observations until the next batch. */ }
        finally {
          clearTimeout(deadline);
          active--;
          if (waiting) schedule(0);
          if (request === controller) {
            request = null;
            const newRows = rows.size !== batch.length || batch.some(([id, row]) => rows.get(id) !== row);
            schedule(newRows ? SIDEBAR_BATCH_MS : SIDEBAR_POLL_MS);
          }
        }
      }
      function pause() {
        clearTimeout(timer);
        request?.abort();
        request = null;
      }
      function onVisibility() {
        if (document.hidden) pause();
        else schedule(0);
      }
      return {
        getSnapshot: (id) => rows.get(id)?.snapshot ?? null,
        subscribe(id, listener) {
          if (!rows.size) document.addEventListener("visibilitychange", onVisibility);
          let row = rows.get(id);
          if (!row) {
            row = { listeners: new Set(), snapshot: undefined, refreshAt: 0 };
            rows.set(id, row);
            schedule(SIDEBAR_BATCH_MS);
          }
          row.listeners.add(listener);
          return () => {
            row.listeners.delete(listener);
            if (!row.listeners.size) rows.delete(id);
            if (!rows.size) {
              pause();
              document.removeEventListener("visibilitychange", onVisibility);
            }
          };
        },
      };
    }

    const dot = (tone, size) => jsx("span", { className: "weir-status-dot", "data-tone": tone, "data-size": size, "aria-hidden": true });
    const join = (...parts) => parts.filter(Boolean).join(" · ");
    function Orchestration({ snapshot, model, ui, t, childAction, stale }) {
      const [details, setDetails] = useState(false);
      const [expanded, setExpanded] = useState(false);
      const [all, setAll] = useState(false);
      const { todos, todoDriver: driver, context } = snapshot.telemetry ?? {};
      const gate = model.notifyGateSummary(snapshot.notifyGate);
      const pressure = ["soft", "hard", "normal"].includes(context?.level) && t(context.level);
      const ratio = Number.isFinite(context?.ratio) && `${Math.round(context.ratio * 100)}%`;
      const compact = context?.compactionState === "pending" ? t("compactPending") : context?.compactionState === "blocked" && t("compactBlocked");
      const progress = !stale && driver?.source === "todo" && Number.isInteger(todos?.completed) && todos.total > 0 && `${todos.completed}/${todos.total}`;
      const note = !stale && model.taskSummary(driver, t);
      const retrying = !stale && driver?.state === "retrying";
      const lines = [gate !== "gateClear" && t(gate), compact,
        (ratio || pressure) && join(t("contextLabel"), ratio, pressure), model.maskingSummary(context?.masking, t), note].filter(Boolean);
      const elapsed = snapshot.episode?.elapsedMs > 0 && model.formatDuration(snapshot.episode.elapsedMs, t);
      const phase = snapshot.phase === "needs_adjudication" && (retrying || compact) ? (retrying ? t("taskRetrying") : compact) : t(model.phasePresentation(snapshot.phase).label);
      const rows = model.supervised(snapshot.children);
      const top = rows.length && model.childSummary(rows[0].child, t);
      const Row = ui.SessionRow;
      const status = snapshot.live === false ? t("cold") : snapshot.phase !== "idle" ? join(phase, elapsed) : lines.length ? t("details") : null;
      return [
        status || stale ? jsx(Row, { kind: "run", wrap: true, label: join(status, stale && t("stale")),
          ...(lines.length ? { expanded: details, action: () => setDetails(!details) } : {}) }, "run") : null,
        details && lines.length ? jsx("div", { className: "weir-panel-detail", children: lines.map((line, i) => jsx("div", { children: line }, i)) }, "detail") : null,
        top ? jsx(Row, { kind: "supervision", label: join(top.state, top.retries), detail: top.label,
          warning: top.tone === "attention", expanded, action: () => setExpanded(!expanded) }, "supervision") : null,
        ...(expanded ? rows.slice(0, all ? undefined : 4).map(({ key, child }) => {
          const info = model.childSummary(child, t);
          return jsx(Row, { kind: "member", label: join(info.label, info.state, info.elapsed),
            detail: join(child.group ?? (child.lane?.startsWith?.("lane:") && child.lane), info.lane, info.retries, info.summary),
            action: childAction(child.childId), warning: child.status === "blocked", wrap: true }, key);
        }) : []),
        expanded && rows.length > 4 ? jsx(Row, { kind: "more", label: t(all ? "less" : "more"), expanded: all, action: () => setAll(!all) }, "more") : null,
        progress ? jsx(Row, { kind: "todos", label: join(t("todosLabel"), progress) }, "tasks") : null,
      ];
    }

    // Keep both observers mounted across takeover: only the selected slot emits DOM.
    function Warning({ sessionId, useSessionStatus, header = false, blocked, lanes, t, childAction, tabAction, panelAvailable, stale }) {
      const pending = useSessionStatus?.(s => s.get(sessionId)?.pendingInteraction);
      if (header !== Boolean(pending)) return null;
      const moved = lanes?.summary?.baseMoved === true;
      if (!moved && !blocked.length) return null;
      const action = moved ? !blocked.length && tabAction("weir-worktrees") : blocked.length === 1 && childAction(blocked[0].child.childId);
      const outdated = (moved && lanes.stale) || (blocked.length && stale);
      const location = !action && panelAvailable;
      const count = blocked.length && t("blockedCount", { count: blocked.length });
      const label = join(moved && t("moved"), count, outdated && t("stale"), location && t("location"));
      const brief = join(moved && t("shortMoved"), count, outdated && t("shortStale"), location && t("shortLocation"));
      return jsxs(action ? "button" : "span", { "data-weir-warning": header ? "header" : "dock", className: "weir-panel-warning",
        ...(action ? { type: "button", onClick: action } : { role: "note" }), "aria-label": label, title: label,
        children: [
          jsx("span", { className: "weir-warning-full", "aria-hidden": true, children: label }),
          jsx("span", { className: "weir-warning-brief", "aria-hidden": true, children: brief }),
        ] });
    }

    function SessionSurface({ reader, sessionId, preset, warning, model, t, ui, LaneSource, LeaseRow, showReadState, ...navigation }) {
      const store = useMemo(() => ({
        subscribe: listener => reader.acquire(sessionId, preset).subscribe(listener, !warning),
        getSnapshot: () => reader.get(sessionId)?.getSnapshot() ?? empty,
      }), [reader, sessionId, preset, warning]);
      const { snapshot, stale, receivedAt, now, mismatch } = useSyncExternalStore(store.subscribe, store.getSnapshot);
      const refresh = () => {
        const target = reader.get(sessionId);
        if (target?.preset !== preset) return;
        target.refresh();
        if (snapshot) navigation.refreshDetails?.(sessionId);
      };
      if (!matchesSession(snapshot, sessionId, preset)) {
        if (!showReadState || warning || mismatch || snapshot) return null;
        return jsx("div", { role: "status", children: jsx(ui.SessionRow, { kind: "run", wrap: true,
          label: stale ? join(t("unavailableData"), t("refreshStatus")) : t("loading"),
          inPlace: true, action: stale ? refresh : undefined }, "refresh") });
      }
      const live = model.projectLiveElapsed(snapshot, Math.max(0, now - receivedAt));
      const count = snapshot.telemetry?.blackboard?.entryCount;
      const board = join(t("blackboardLabel"), Number.isSafeInteger(count) && count >= 0 ? count && t("entries", { count }) : t("unknown"), stale && snapshot && t("stale"));
      const shared = { ...navigation, sessionId, ui, preset, cold: snapshot.live === false };
      if (warning) return jsx(LaneSource, { ...shared, warning, render: lanes => jsx(Warning, { ...navigation, sessionId, t, lanes, stale,
        blocked: model.supervised(snapshot?.children).filter(({ child }) => child.status === "blocked") }) });
      return jsxs("div", { "data-weir-session": sessionId, children: [
        live ? jsx(Orchestration, { ...navigation, snapshot: live, stale, model, ui, t }) : jsx(ui.SessionRow, { kind: "run", label: t("unavailableData") }),
        jsx(LaneSource, { ...shared, render: lanes => {
          const s = lanes?.summary;
          // The status probe counts this session only. Never infer mode,
          // approvals or base changes from it, or override a detailed view.
          const probe = snapshot.telemetry?.worktree;
          const fallback = !lanes?.view && !lanes?.disabled && !s && probe?.enabled === true &&
            Number.isSafeInteger(probe.activeCount) && probe.activeCount >= 0 &&
            (probe.activeCount > 0 || snapshot.phase !== "idle") &&
            join(t(probe.activeCount === 1 ? "activeLane" : "activeLanes", { count: probe.activeCount }), stale && t("stale"));
          const detail = join(fallback, s?.mode && t("modeOn"), s?.active > 0 && t(s.active === 1 ? "activeLane" : "activeLanes", { count: s.active }), s?.awaiting > 0 && t("awaiting", { count: s.awaiting }),
            s?.movedIds?.join(", "), lanes?.stale ? t("stale") : !lanes ? t("loading") : s?.active == null || s.baseMoved == null || s.mode == null ? t("unavailableData") : null);
          return jsx(ui.SessionRow, { kind: "worktree", label: join("Worktree", s?.baseMoved && t("moved")), warning: s?.baseMoved,
            detail, wrap: true, action: lanes?.disabled || lanes?.view?.enabled === false ? undefined : navigation.tabAction("weir-worktrees") });
        } }),
        jsx(ui.SessionRow, { kind: "blackboard", wrap: true, label: board, action: navigation.tabAction("weir-blackboard"), title: t("open", { name: board }) }),
        jsx(LeaseRow, { ...shared, live: !stale && snapshot?.live === true }),
        jsx(ui.SessionRow, { kind: "run", wrap: true, label: t("refreshStatus"), inPlace: true, action: refresh }, "refresh"),
      ] });
    }
    function useSidebar(reader, sessionId) {
      const store = useMemo(() => ({
        subscribe: listener => reader.subscribe(sessionId, listener),
        getSnapshot: () => reader.getSnapshot(sessionId),
      }), [reader, sessionId]);
      return useSyncExternalStore(store.subscribe, store.getSnapshot);
    }
    function sidebarNotice(snapshot, model) {
      if (!snapshot?.isWeir) return null;
      if (snapshot.retrying) return { label: "retrying", tone: "attention" };
      if (snapshot.phase === "waiting_children" || snapshot.phase === "needs_adjudication") return model.phasePresentation(snapshot.phase);
      return null;
    }
    function WeirSidebarRowTrailing({ sessionId, sidebar, model, t }) {
      const snapshot = useSidebar(sidebar, sessionId);
      const notice = sidebarNotice(snapshot, model);
      return notice ? jsx("span", { className: "weir-status-row-trailing", role: "img", "aria-label": t(notice.label), title: t(notice.label), children: dot(notice.tone) }) : null;
    }
    function WeirSidebarRowHover({ sessionId, sidebar, model, t }) {
      const snapshot = useSidebar(sidebar, sessionId);
      const notice = sidebarNotice(snapshot, model);
      return notice ? jsxs("div", { className: "weir-status-hover-line", children: [
        dot(notice.tone), t(notice.label), t("active", { count: snapshot.activeChildrenCount }),
        snapshot.elapsedMs > 0 ? model.formatDuration(snapshot.elapsedMs, t) : null,
      ] }) : null;
    }
    return { createStatusReader, createSidebarReader, SessionSurface, Orchestration, Warning, WeirSidebarRowTrailing, WeirSidebarRowHover };
  },
});
