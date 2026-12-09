window.__ModuleLoader__.load({
  id: "weir-harness",
  chunk: "client.status-view.js",
  factory: (require) => {
    const { useEffect, useLayoutEffect, useId, useMemo, useRef, useSyncExternalStore } = require("react");
    const { jsx, jsxs } = require("react/jsx-runtime");
    const { createPortal } = require("react-dom");
    const empty = { snapshot: null, popover: null };

    // The two conversation slots share one read, timer and popover per session.
    // Native status/projection changes also wake an otherwise idle reader.
    function createStatusReader({ model, fetchView, settingsBus, subscribeSession, document }) {
      const sessions = new Map();
      function session(id) {
        let state = empty, timer, request, refreshPending = false, queued = false;
        const listeners = new Set();
        let offSettings, offSession;
        const publish = (next) => {
          state = next;
          for (const listener of listeners) listener();
        };
        const close = (restoreFocus = true) => {
          const { popover } = state;
          if (!popover) return;
          publish({ ...state, popover: null });
          if (restoreFocus && popover.anchor.isConnected) popover.anchor.focus({ preventScroll: true });
          schedule();
        };
        const schedule = () => {
          clearTimeout(timer);
          if (listeners.size && !request && model.shouldPoll({ snapshot: state.snapshot, popoverOpen: !!state.popover, hidden: document.hidden })) {
            timer = setTimeout(read, model.POLL_MS);
          }
        };
        async function read() {
          clearTimeout(timer);
          if (!listeners.size || document.hidden) return;
          if (request) { refreshPending = true; return; }
          const controller = request = new AbortController();
          try {
            const snapshot = await fetchView(id, controller.signal);
            if (request !== controller || snapshot?.sessionId !== id) return;
            if (!snapshot.isWeir || (state.popover?.surface === "dock" && snapshot.settings?.statusBarDock === false)) close(false);
            publish({ ...state, snapshot });
          } catch { /* Keep the last observation; never block the conversation. */ }
          finally {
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
          request?.abort();
          request = null;
          refreshPending = false;
        };
        const onVisibility = () => { if (document.hidden) pause(); else refresh(); };
        const store = {
          getSnapshot: () => state,
          subscribe(listener) {
            // acquire() is called by the subscribing component after commit.
            listeners.add(listener);
            if (listeners.size === 1) {
              // A read begun before the save may still carry the old setting.
              offSettings = settingsBus?.subscribe(() => { pause(); refresh(); });
              offSession = subscribeSession?.(id, refresh);
              document.addEventListener("visibilitychange", onVisibility);
              refresh();
            }
            return () => {
              listeners.delete(listener);
              if (listeners.size) return;
              pause();
              offSettings?.();
              offSession?.();
              document.removeEventListener("visibilitychange", onVisibility);
              state = empty;
              if (sessions.get(id) === store) sessions.delete(id);
            };
          },
          toggle(anchor, owner, surface) {
            if (!state.snapshot?.isWeir) return;
            if (state.popover) { close(); return; }
            publish({ ...state, popover: { anchor, owner, surface } });
            refresh();
          },
          close,
        };
        return store;
      }
      return {
        get: (id) => sessions.get(id),
        acquire(id) {
          if (!sessions.has(id)) sessions.set(id, session(id));
          return sessions.get(id);
        },
      };
    }

    const SIDEBAR_BATCH_MS = 40;
    const SIDEBAR_POLL_MS = 2000;
    const PROJECTION_REFRESH_MS = 4000;
    const SIDEBAR_BATCH_LIMIT = 100; // The host reads only the first 100 ids.
    function createSidebarReader({ fetchSidebar, refreshProjections, document }) {
      const rows = new Map();
      let timer, request;
      const schedule = (delay) => {
        if (!rows.size || document.hidden || request) return;
        clearTimeout(timer);
        timer = setTimeout(read, delay);
      };
      async function read() {
        if (document.hidden || !rows.size || request) return;
        const controller = request = new AbortController();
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
              if (row.snapshot?.isWeir && row.snapshot.phase === "waiting_children" && now >= row.refreshAt) {
                row.refreshAt = now + PROJECTION_REFRESH_MS;
                // Only ask the native projection reader. The host controls the
                // row's Loading state; no synthetic api-session/status events.
                Promise.resolve().then(() => {
                  if (!controller.signal.aborted && !document.hidden) return refreshProjections?.(id);
                }).catch(() => {});
              }
              for (const listener of row.listeners) listener();
            }
          }
        } catch { /* Keep the last row observations until the next batch. */ }
        finally {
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

    const toneColor = {
      activity: "var(--dsw-alias-state-business-primary)",
      attention: "var(--dsw-alias-state-warn-primary)",
      error: "var(--dsw-alias-state-error-primary)",
      neutral: "var(--dsw-alias-label-tertiary)",
    };
    const dot = (tone) => jsx("span", { className: "weir-status-dot", "aria-hidden": true, style: { background: toneColor[tone] } });
    const phaseLabel = (phase, model, t) => {
      const { tone, label } = model.phasePresentation(phase);
      return jsxs("span", { className: "weir-status-phase", children: [dot(tone), jsx("span", { className: "weir-ui-truncate", children: t(label) })] });
    };
    const todoDriverState = (driver) => !driver.enabled ? "driverOff" : driver.retrying ? "retrying" : driver.armed && !driver.pausedReason ? "driverArmed" : "driverPaused";
    const pressureLevel = (context) => ["normal", "soft", "hard"].includes(context?.level) ? context.level : "unknown";

    function StatusDetails({ snapshot, model, t, ui, openSession, openWorktrees, openBlackboard, close }) {
      const { mode, todos, todoDriver, context, worktree, blackboard } = snapshot.telemetry ?? {};
      const groups = model.groupChildren(snapshot.children);
      function navigate(action) {
        close();
        action();
      }
      const countLink = (key, count, open) => {
        const label = t(key, { count: count ?? t("unavailable") });
        return open ? jsx(ui.Button, { variant: "ghost", className: "weir-status-link", onClick: () => navigate(open), children: label })
          : jsx("span", { children: label });
      };
      return [
        jsxs("header", { className: "weir-status-overview", children: [
          jsx("strong", { children: t("title") }),
          jsxs("div", { className: "weir-status-meta", children: [
            phaseLabel(snapshot.phase, model, t),
            t("elapsed", { duration: model.formatDuration(snapshot.episode?.elapsedMs, t) }),
            t("mode", { mode: mode?.label ?? t("unavailable") }),
          ] }),
          jsx("div", { className: "weir-status-muted", children: t(model.notifyGateSummary(snapshot.notifyGate)) }),
        ] }, "overview"),
        jsxs("section", { className: "weir-status-children", "aria-label": t("children"), children: [
          jsxs("div", { className: "weir-status-section-title", children: [jsx("strong", { children: t("children") }), jsx("span", { children: t("active", { count: snapshot.activeChildrenCount ?? 0 }) })] }),
          groups.length ? jsx("div", { className: "weir-status-child-list", children: groups.flatMap(([group, rows]) => [
            group === null ? null : jsx("div", { className: "weir-status-group", title: group, children: group }, `group:${group}`),
            ...rows.map(({ key, child }) => {
              const { label, state, lane, retries, elapsed, summary } = model.childSummary(child, t);
              const children = [
                jsx("strong", { className: "weir-ui-truncate", title: label, children: label }, "label"),
                jsxs("span", { className: "weir-status-child-meta", children: [
                  jsx(ui.Badge, { children: lane }),
                  [state, retries, elapsed].filter(Boolean).join(" · "),
                ] }, "meta"),
                summary && jsx("span", { className: "weir-ui-truncate", title: summary, children: summary }, "summary"),
              ];
              return child.childId && openSession ? jsxs("button", { type: "button", className: "weir-status-child weir-ui-record-row", onClick: () => navigate(() => openSession(child.childId)), children }, key)
                : jsxs("div", { className: "weir-status-child", children }, key);
            }),
          ]) }) : jsx("div", { className: "weir-status-muted", children: t("noChildren") }),
        ] }, "children"),
        jsxs("footer", { className: "weir-status-telemetry", children: [
          jsx("span", { children: t("todos", { done: todos?.completed ?? t("unavailable"), total: todos?.total ?? t("unavailable") }) }),
          jsx("span", { children: t("todoDriver", { state: todoDriver ? t(todoDriverState(todoDriver)) : t("unavailable") }) }),
          jsx("span", { children: t("context", { level: [t(pressureLevel(context)), Number.isFinite(context?.ratio) ? `${Math.round(context.ratio * 100)}%` : null].filter(Boolean).join(" · ") }) }),
          countLink("worktrees", worktree?.activeCount, openWorktrees),
          countLink("blackboard", blackboard?.entryCount, openBlackboard),
        ] }, "telemetry"),
      ];
    }

    function placePopover(anchor, panel, window) {
      const viewport = window.visualViewport;
      const leftEdge = (viewport?.offsetLeft ?? 0) + 8;
      const topEdge = (viewport?.offsetTop ?? 0) + 8;
      const width = Math.max(0, (viewport?.width ?? window.innerWidth) - 16);
      const height = Math.max(0, (viewport?.height ?? window.innerHeight) - 16);
      const bottomEdge = topEdge + height;
      const rect = anchor.getBoundingClientRect();
      const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
      const panelWidth = Math.min(360, width);
      panel.style.width = `${panelWidth}px`;
      const wantedHeight = Math.min(420, panel.scrollHeight);
      const below = clamp(rect.bottom + 6, topEdge, bottomEdge);
      const above = clamp(rect.top - 6, topEdge, bottomEdge);
      const flip = wantedHeight > bottomEdge - below && above - topEdge > bottomEdge - below;
      const maxHeight = Math.min(420, flip ? above - topEdge : bottomEdge - below);
      panel.style.maxHeight = `${maxHeight}px`;
      panel.style.left = `${clamp(rect.right - panelWidth, leftEdge, leftEdge + width - panelWidth)}px`;
      panel.style.top = `${flip ? above - Math.min(wantedHeight, maxHeight) : below}px`;
    }

    function WeirStatusPopover({ anchor, id, close, ...props }) {
      const panel = useRef(null);
      const document = anchor?.ownerDocument;
      useLayoutEffect(() => {
        const node = panel.current;
        const window = document?.defaultView;
        if (!node || !window) return;
        node.showPopover?.();
        const place = event => { if (event?.target !== node) placePopover(anchor, node, window); };
        place();
        node.focus({ preventScroll: true });
        const observer = window.ResizeObserver ? new window.ResizeObserver(() => place()) : null;
        observer?.observe(anchor);
        observer?.observe(node);
        window.addEventListener("resize", place);
        window.addEventListener("scroll", place, true);
        window.visualViewport?.addEventListener("resize", place);
        window.visualViewport?.addEventListener("scroll", place);
        const onOutside = event => {
          const trigger = event.target?.closest?.("[data-weir-status-trigger]");
          if (trigger?.dataset.weirStatusTrigger === props.snapshot.sessionId || node.contains(event.target)) return;
          close();
        };
        const onKey = event => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          close();
        };
        document.addEventListener("click", onOutside, true);
        document.addEventListener("keydown", onKey, true);
        return () => {
          document.removeEventListener("click", onOutside, true);
          document.removeEventListener("keydown", onKey, true);
          window.removeEventListener("resize", place);
          window.removeEventListener("scroll", place, true);
          window.visualViewport?.removeEventListener("resize", place);
          window.visualViewport?.removeEventListener("scroll", place);
          observer?.disconnect();
          node.hidePopover?.();
        };
      }, [anchor, close, document, props.snapshot?.sessionId]);
      if (!props.snapshot?.isWeir || !document?.body) return null;
      return createPortal(jsx("div", {
        ref: panel, id, role: "dialog", tabIndex: -1, "aria-label": props.t("title"),
        className: "weir-ui-overlay weir-status-popover", "data-weir-status-popover": "",
        popover: typeof document.defaultView?.HTMLElement?.prototype.showPopover === "function" ? "manual" : undefined,
        children: jsx(StatusDetails, { ...props, close }),
      }), document.body);
    }

    function StatusTrigger({ sessionId, reader, model, ui, t, surface, ...navigation }) {
      // Resolve the shared store during subscription as well as render: both
      // slots may render before either has committed its first subscription.
      const store = useMemo(() => ({
        subscribe: listener => reader.acquire(sessionId).subscribe(listener),
        getSnapshot: () => reader.get(sessionId)?.getSnapshot() ?? empty,
      }), [reader, sessionId]);
      const { snapshot, popover } = useSyncExternalStore(store.subscribe, store.getSnapshot);
      const id = useId();
      const ownsPopover = popover?.owner === id;
      const active = reader.get(sessionId);
      useEffect(() => () => {
        const current = reader.get(sessionId);
        if (current?.getSnapshot().popover?.owner === id) current.close(false);
      }, [reader, sessionId, id]);
      if (!snapshot?.isWeir || (surface === "dock" && snapshot.settings?.statusBarDock === false)) return null;
      const gate = t(model.notifyGateSummary(snapshot.notifyGate));
      const duration = model.formatDuration(snapshot.episode?.elapsedMs, t);
      const isDock = surface === "dock";
      return jsxs("span", { className: isDock ? "weir-status-dock-shell" : undefined, children: [
        jsxs("button", {
          type: "button", className: `weir-ui-button weir-status-${surface}`, "data-weir-status-trigger": sessionId,
          "data-weir-status-surface": surface, "aria-haspopup": "dialog", "aria-expanded": ownsPopover,
          "aria-controls": ownsPopover ? id : undefined, title: isDock ? gate : t("title"),
          onClick: event => reader.get(sessionId)?.toggle(event.currentTarget, id, surface),
          children: [phaseLabel(snapshot.phase, model, t), isDock ? jsxs("span", { className: "weir-status-dock-meta", children: [
            jsx("span", { children: t("active", { count: snapshot.activeChildrenCount ?? 0 }) }),
            jsx("span", { children: duration }),
            jsx("span", { className: "weir-ui-truncate", children: gate }),
          ] }) : null],
        }),
        ownsPopover && jsx(WeirStatusPopover, { ...navigation, anchor: popover.anchor, id, close: active.close, snapshot, model, ui, t }),
      ] });
    }
    const WeirStatusPill = props => jsx(StatusTrigger, { ...props, surface: "pill" });
    const WeirStatusDockBar = props => jsx(StatusTrigger, { ...props, surface: "dock" });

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
      return notice ? jsxs("div", { className: "weir-status-meta weir-status-muted", children: [
        dot(notice.tone), t(notice.label), t("active", { count: snapshot.activeChildrenCount }),
        snapshot.elapsedMs > 0 ? model.formatDuration(snapshot.elapsedMs, t) : null,
      ] }) : null;
    }
    return { createStatusReader, createSidebarReader, WeirStatusPill, WeirStatusPopover, WeirStatusDockBar, WeirSidebarRowTrailing, WeirSidebarRowHover };
  },
});
