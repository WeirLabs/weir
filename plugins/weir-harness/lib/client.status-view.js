window.__ModuleLoader__.load({
  id: "weir-harness",
  chunk: "client.status-view.js",
  factory: (require) => {
    const { useEffect, useLayoutEffect, useId, useMemo, useRef, useSyncExternalStore } = require("react");
    const { jsx, jsxs } = require("react/jsx-runtime");
    const { createPortal } = require("react-dom");
    const empty = { snapshot: null, popover: null, receivedAt: 0, now: 0 };

    // The two conversation slots share one read, timer and popover per session.
    // Native status/projection changes also wake an otherwise idle reader.
    function createStatusReader({ model, fetchView, settingsBus, subscribeSession, document }) {
      const sessions = new Map();
      function session(id) {
        let state = empty, timer, tickTimer, request, refreshPending = false, queued = false;
        const listeners = new Set();
        let offSettings, offSession;
        const publish = (next) => {
          state = next;
          for (const listener of listeners) listener();
        };
        const scheduleTick = () => {
          clearTimeout(tickTimer);
          if (!listeners.size || !model.shouldTick?.({ snapshot: state.snapshot, popoverOpen: !!state.popover, hidden: document.hidden })) return;
          const delta = Math.max(0, state.now - state.receivedAt);
          const delay = model.nextTickDelayMs ? model.nextTickDelayMs(state.snapshot, delta) : 1000;
          tickTimer = setTimeout(() => {
            if (!listeners.size || document.hidden) return;
            publish({ ...state, now: Date.now() });
            scheduleTick();
          }, delay);
        };
        const close = (restoreFocus = true) => {
          const { popover } = state;
          if (!popover) return;
          publish({ ...state, popover: null });
          if (restoreFocus && popover.anchor.isConnected) popover.anchor.focus({ preventScroll: true });
          schedule();
          scheduleTick();
        };
        const schedule = () => {
          clearTimeout(timer);
          if (listeners.size && !request && model.shouldPoll({ snapshot: state.snapshot, popoverOpen: !!state.popover, hidden: document.hidden })) {
            timer = setTimeout(read, model.POLL_MS);
          }
        };
        const stabilizeSnapshot = (prev, next) => {
          if (!next?.isWeir || next.phase === "idle" || prev.snapshot?.phase === "idle") return next;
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
          const controller = request = new AbortController();
          const startedAt = Date.now();
          try {
            const raw = await fetchView(id, controller.signal);
            if (request !== controller || raw?.sessionId !== id) return;
            const now = Date.now();
            const receivedAt = now - Math.floor(Math.max(0, now - startedAt) / 2);
            const snapshot = stabilizeSnapshot(state, raw);
            if (!snapshot.isWeir || (state.popover?.surface === "dock" && snapshot.settings?.statusBarDock === false)) close(false);
            publish({ ...state, snapshot, receivedAt, now });
            scheduleTick();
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
          clearTimeout(tickTimer);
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
            scheduleTick();
            refresh();
          },
          close,
        };
        return store;
      }
      return {
        get: (id) => sessions.get(id),
        acquire(id) {
          let store = sessions.get(id);
          if (!store) sessions.set(id, store = session(id));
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
      let timer, request;
      function schedule(delay) {
        clearTimeout(timer);
        if (!document.hidden && rows.size && !request) timer = setTimeout(read, delay);
      }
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

    const icon = (d, size = 14) => jsx("svg", {
      width: size, height: size, viewBox: "0 0 16 16", fill: "none", "aria-hidden": true,
      stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round",
      children: jsx("path", { d }),
    });
    const arrowRightIcon = () => icon("M6 4.2 9.8 8 6 11.8", 12);
    const arrowUpRightIcon = () => icon("M5 11 11 5M6.2 5H11v4.8", 12);

    const dot = (tone, size) => jsx("span", { className: "weir-status-dot", "data-tone": tone, "data-size": size, "aria-hidden": true });
    const phaseLabel = (phase, model, t) => {
      const { tone, label } = model.phasePresentation(phase);
      return jsxs("span", { className: "weir-status-phase", children: [dot(tone), jsx("span", { className: "weir-status-phase-label weir-ui-truncate", children: t(label) })] });
    };
    const driverNote = (driver, t) => {
      if (!driver) return null;
      if (driver.retrying) return { text: t("driverRetrying"), tone: "attention" };
      if (!driver.enabled) return { text: t("driverOff"), tone: "neutral" };
      if (!driver.armed || driver.pausedReason) return { text: t("driverPaused"), tone: "neutral" };
      return null;
    };
    const contextMetric = (context, t) => {
      const level = ["normal", "soft", "hard"].includes(context?.level) ? context.level : null;
      const pct = Number.isFinite(context?.ratio) ? `${Math.round(context.ratio * 100)}%` : null;
      const tone = level === "hard" ? "error" : level === "soft" ? "attention" : "neutral";
      if (pct && (level === "soft" || level === "hard")) return { value: pct, sub: t(level), tone };
      if (pct) return { value: pct, sub: null, tone };
      return { value: level ? t(level) : t("unavailable"), sub: null, tone };
    };

    function StatusDetails({ snapshot, model, t, openSession, openWorktrees, openBlackboard, close }) {
      const { mode, todos, todoDriver, context, worktree, blackboard } = snapshot.telemetry ?? {};
      const phase = model.phasePresentation(snapshot.phase);
      const gateKey = model.notifyGateSummary(snapshot.notifyGate);
      const gateTone = model.notifyGateTone(snapshot.notifyGate);
      const groups = model.groupChildren(snapshot.children);
      const totalChildren = groups.reduce((sum, [, rows]) => sum + rows.length, 0);
      const activeCount = snapshot.activeChildrenCount ?? 0;
      const elapsed = Number.isFinite(snapshot.episode?.elapsedMs) && snapshot.episode.elapsedMs > 0
        ? model.formatDuration(snapshot.episode.elapsedMs, t) : null;
      const ctxInfo = contextMetric(context, t);
      const todoSub = driverNote(todoDriver, t);
      const todoValue = Number.isFinite(todos?.completed) && Number.isFinite(todos?.total)
        ? `${todos.completed}/${todos.total}` : t("unavailable");

      function navigate(action) {
        close();
        action();
      }
      const shortcutTile = (labelKey, count, open) => {
        const display = Number.isFinite(count) ? String(count) : t("unavailable");
        const content = [
          jsx("span", { className: "weir-status-shortcut-label weir-ui-truncate", children: t(labelKey) }, "label"),
          jsxs("span", { className: "weir-status-shortcut-right", children: [
            jsx("span", { className: "weir-status-shortcut-count", children: display }, "count"),
            open ? jsx("span", { className: "weir-status-shortcut-arrow", children: arrowUpRightIcon() }, "arrow") : null,
          ] }, "right"),
        ];
        return open
          ? jsx("button", { type: "button", className: "weir-status-shortcut", onClick: () => navigate(open), children: content }, labelKey)
          : jsx("div", { className: "weir-status-shortcut", "data-static": "true", children: content }, labelKey);
      };

      return [
        jsxs("header", { className: "weir-status-hero", children: [
          jsxs("div", { className: "weir-status-hero-row", children: [
            jsxs("div", { className: "weir-status-hero-main", children: [
              dot(phase.tone, "lg"),
              jsx("strong", { className: "weir-status-hero-title weir-ui-truncate", children: t(phase.label) }),
            ] }),
            elapsed ? jsx("span", { className: "weir-status-hero-elapsed", children: elapsed }) : null,
          ] }),
          gateTone ? jsx("div", { className: "weir-status-banner", "data-tone": gateTone, children: t(gateKey) }) : null,
        ] }, "hero"),

        jsxs("section", { className: "weir-status-section", "aria-label": t("children"), children: [
          jsxs("div", { className: "weir-status-section-head", children: [
            jsx("span", { className: "weir-status-section-label", children: t("children") }),
            activeCount > 0
              ? jsx("span", { className: "weir-status-section-count", "data-tone": "activity", children: t("active", { count: activeCount }) })
              : totalChildren > 0
                ? jsx("span", { className: "weir-status-section-count", children: t("totalChildren", { count: totalChildren }) })
                : null,
          ] }),
          groups.length ? jsx("div", { className: "weir-status-child-list", children: groups.flatMap(([group, rows]) => [
            group === null ? null : jsx("div", { className: "weir-status-group", title: group, children: group }, `group:${group}`),
            ...rows.map(({ key, child }) => {
              const info = model.childSummary(child, t);
              const navigable = Boolean(child.childId && openSession);
              const subLine = [info.lane, info.retries].filter(Boolean).join(" · ");
              const inner = [
                jsxs("div", { className: "weir-status-child-top", children: [
                  jsxs("span", { className: "weir-status-child-identity", children: [
                    dot(info.tone),
                    jsx("span", { className: "weir-status-child-name weir-ui-truncate", title: info.label, children: info.label }),
                  ] }),
                  jsxs("span", { className: "weir-status-child-status", children: [
                    jsx("span", { className: "weir-status-child-state", "data-tone": info.tone, children: info.state }),
                    info.elapsed ? jsx("span", { className: "weir-status-child-elapsed", children: info.elapsed }) : null,
                    navigable ? jsx("span", { className: "weir-status-child-arrow", children: arrowRightIcon() }) : null,
                  ] }),
                ] }, "top"),
                subLine ? jsx("div", { className: "weir-status-child-sub", children: subLine }, "sub") : null,
                info.summary ? jsx("div", { className: "weir-status-child-note weir-ui-truncate", title: info.summary, children: info.summary }, "note") : null,
              ];
              return navigable
                ? jsx("button", { type: "button", className: "weir-status-child", "data-interactive": "true", onClick: () => navigate(() => openSession(child.childId)), children: inner }, key)
                : jsx("div", { className: "weir-status-child", children: inner }, key);
            }),
          ]) }) : jsx("div", { className: "weir-status-empty", children: t("noChildren") }),
        ] }, "children"),

        jsxs("footer", { className: "weir-status-footer", children: [
          jsxs("div", { className: "weir-status-metrics", children: [
            jsxs("div", { className: "weir-status-metric", children: [
              jsx("span", { className: "weir-status-metric-label", children: t("modeLabel") }),
              jsx("span", { className: "weir-status-metric-value weir-ui-truncate", title: mode?.label ?? undefined, children: mode?.label ?? t("unavailable") }),
            ] }, "mode"),
            jsxs("div", { className: "weir-status-metric", children: [
              jsx("span", { className: "weir-status-metric-label", children: t("contextLabel") }),
              jsx("span", { className: "weir-status-metric-value", "data-tone": ctxInfo.tone, children: ctxInfo.value }),
              ctxInfo.sub ? jsx("span", { className: "weir-status-metric-sub", "data-tone": ctxInfo.tone, children: ctxInfo.sub }) : null,
            ] }, "context"),
            jsxs("div", { className: "weir-status-metric", children: [
              jsx("span", { className: "weir-status-metric-label", children: t("todosLabel") }),
              jsx("span", { className: "weir-status-metric-value", children: todoValue }),
              todoSub ? jsx("span", { className: "weir-status-metric-sub", "data-tone": todoSub.tone, children: todoSub.text }) : null,
            ] }, "todos"),
          ] }),
          jsxs("div", { className: "weir-status-shortcuts", children: [
            shortcutTile("worktreesLabel", worktree?.activeCount, openWorktrees),
            shortcutTile("blackboardLabel", blackboard?.entryCount, openBlackboard),
          ] }),
        ] }, "footer"),
      ];
    }

    function placePopover(anchor, panel, window, surface) {
      const viewport = window.visualViewport;
      const leftEdge = (viewport?.offsetLeft ?? 0) + 8;
      const topEdge = (viewport?.offsetTop ?? 0) + 8;
      const width = Math.max(0, (viewport?.width ?? window.innerWidth) - 16);
      const height = Math.max(0, (viewport?.height ?? window.innerHeight) - 16);
      const bottomEdge = topEdge + height;
      const rect = anchor.getBoundingClientRect();
      const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
      const panelWidth = Math.min(340, width);
      panel.style.width = `${panelWidth}px`;
      const wantedHeight = Math.min(440, panel.scrollHeight);
      const below = clamp(rect.bottom + 6, topEdge, bottomEdge);
      const above = clamp(rect.top - 6, topEdge, bottomEdge);
      const flip = wantedHeight > bottomEdge - below && above - topEdge > bottomEdge - below;
      const maxHeight = Math.min(440, flip ? above - topEdge : bottomEdge - below);
      panel.style.maxHeight = `${maxHeight}px`;
      const preferredLeft = surface === "dock" && Number.isFinite(rect.left) ? rect.left : rect.right - panelWidth;
      panel.style.left = `${clamp(preferredLeft, leftEdge, leftEdge + width - panelWidth)}px`;
      panel.style.top = `${flip ? above - Math.min(wantedHeight, maxHeight) : below}px`;
    }

    function WeirStatusPopover({ anchor, surface, id, close, ...props }) {
      const panel = useRef(null);
      const document = anchor?.ownerDocument;
      useLayoutEffect(() => {
        const node = panel.current;
        const window = document?.defaultView;
        if (!node || !window) return;
        node.showPopover?.();
        const place = event => { if (event?.target !== node) placePopover(anchor, node, window, surface); };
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
      }, [anchor, surface, close, document, props.snapshot?.sessionId]);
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
      const { snapshot, popover, receivedAt, now } = useSyncExternalStore(store.subscribe, store.getSnapshot);
      const id = useId();
      const ownsPopover = popover?.owner === id;
      const active = reader.get(sessionId);
      useEffect(() => () => {
        const current = reader.get(sessionId);
        if (current?.getSnapshot().popover?.owner === id) current.close(false);
      }, [reader, sessionId, id]);
      if (!snapshot?.isWeir || (surface === "dock" && snapshot.settings?.statusBarDock === false)) return null;
      const liveSnapshot = model.projectLiveElapsed ? model.projectLiveElapsed(snapshot, Math.max(0, now - receivedAt)) : snapshot;
      const phase = model.phasePresentation(liveSnapshot.phase);
      const isDock = surface === "dock";
      const summary = isDock ? model.dockSummary(liveSnapshot, t).join(" · ") : "";
      const gateTone = model.notifyGateTone(liveSnapshot.notifyGate);
      const activeCount = liveSnapshot.activeChildrenCount ?? 0;
      const button = jsxs("button", {
        type: "button",
        className: isDock ? "weir-status-dock" : "weir-status-pill",
        "data-tone": phase.tone,
        "data-weir-status-trigger": sessionId,
        "data-weir-status-surface": surface,
        "aria-haspopup": "dialog",
        "aria-expanded": ownsPopover,
        "aria-controls": ownsPopover ? id : undefined,
        title: isDock && gateTone ? t(model.notifyGateSummary(liveSnapshot.notifyGate)) : t("title"),
        onClick: event => reader.get(sessionId)?.toggle(event.currentTarget, id, surface),
        children: isDock ? [
          phaseLabel(liveSnapshot.phase, model, t),
          summary ? jsx("span", { className: "weir-status-dock-summary weir-ui-truncate", children: `· ${summary}` }) : null,
        ] : [
          phaseLabel(liveSnapshot.phase, model, t),
          activeCount > 0 ? jsx("span", { className: "weir-status-pill-count", children: String(activeCount) }) : null,
        ],
      });
      const portal = ownsPopover && jsx(WeirStatusPopover, { ...navigation, anchor: popover.anchor, surface: popover.surface, id, close: active.close, snapshot: liveSnapshot, model, ui, t });
      return jsxs("span", { className: isDock ? "weir-status-dock-shell" : "weir-status-pill-shell", children: [button, portal] });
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
      return notice ? jsxs("div", { className: "weir-status-hover-line", children: [
        dot(notice.tone), t(notice.label), t("active", { count: snapshot.activeChildrenCount }),
        snapshot.elapsedMs > 0 ? model.formatDuration(snapshot.elapsedMs, t) : null,
      ] }) : null;
    }
    return { createStatusReader, createSidebarReader, WeirStatusPill, WeirStatusPopover, WeirStatusDockBar, WeirSidebarRowTrailing, WeirSidebarRowHover };
  },
});
