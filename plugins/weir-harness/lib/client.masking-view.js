window.__ModuleLoader__.load({
  id: "weir-harness",
  chunk: "client.masking-view.js",
  factory: (require) => {
    const { useCallback, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } = require("react");
    const { jsx, jsxs } = require("react/jsx-runtime");
    const noProjection = () => undefined;
    const noSubscription = () => () => {};
    const emptyRun = Object.freeze([]);
    const singletons = new WeakMap();
    function singletonRun(data) {
      if (!data || typeof data !== "object") return emptyRun;
      if (!singletons.has(data)) singletons.set(data, [data]);
      return singletons.get(data);
    }

    const flowSlot = '[data-slot="conversation.chat.flow"]';
    const nodeSlot = "conversation.chat.node";
    const isEmpty = el => !el.children?.length && !el.textContent?.trim();
    function classifyFlowChild(child) {
      const { chatFlowKind, chatNodeKey, turnProcessHidden, chatMotion } = child.dataset ?? {};
      if (chatFlowKind === "weir-observation-masking" && chatNodeKey) return { kind: "masking", key: chatNodeKey };
      if (child.hasAttribute?.("hidden") || turnProcessHidden === "true" || chatMotion === "collapse") return { kind: "ignored" };
      const slot = child.children?.[0];
      if (isEmpty(child) || (child.children?.length === 1 && slot?.dataset?.slot === nodeSlot && isEmpty(slot) && !child.textContent?.trim())) {
        return { kind: "ignored" };
      }
      return { kind: "barrier" };
    }

    function createMaskingRunCoordinator({ model, MutationObserverImpl } = {}) {
      const registered = new Map(), listeners = new Map();
      let snapshots = new Map();
      let flowEl, observer, disposed = false;
      const disconnect = () => {
        observer?.disconnect();
        flowEl = observer = undefined;
      };
      const getSnapshot = (key, fallbackData) => snapshots.get(key) ?? singletonRun(fallbackData);
      function recompute() {
        const previous = snapshots;
        snapshots = new Map();
        for (const [key, data] of registered) snapshots.set(key, singletonRun(data));
        if (flowEl) {
          const runs = model.partitionMaskingRuns(Array.from(flowEl.children, classifyFlowChild));
          for (const keys of new Set(runs.values())) {
            const members = keys.filter(key => registered.has(key));
            if (members.length < 2) continue;
            const data = members.map(key => registered.get(key));
            const old = previous.get(members[0]);
            const run = old?.length === data.length && data.every((entry, index) => old[index] === entry) ? old : data;
            for (const key of members) snapshots.set(key, run);
          }
        }
        // Publish every snapshot before notifying a React subscriber.
        for (const [key, fns] of listeners) {
          if (previous.get(key) !== snapshots.get(key)) {
            for (const fn of fns) fn();
          }
        }
      }
      return {
        register(key, data) {
          if (disposed) return noSubscription();
          registered.set(key, data);
          recompute();
          return () => {
            if (!registered.has(key) || registered.get(key) !== data) return;
            registered.delete(key);
            if (registered.size === 0) disconnect();
            recompute();
          };
        },
        subscribe(key, fn) {
          if (disposed) return noSubscription();
          if (!listeners.has(key)) listeners.set(key, new Set());
          const fns = listeners.get(key);
          fns.add(fn);
          return () => {
            fns.delete(fn);
            if (!fns.size) listeners.delete(key);
          };
        },
        getSnapshot,
        attachFlow(el) {
          const flow = el?.closest?.(flowSlot);
          if (disposed || !registered.size || !flow || flow === flowEl) return false;
          disconnect();
          flowEl = flow;
          const Observer = MutationObserverImpl ?? globalThis.MutationObserver;
          if (Observer) {
            observer = new Observer(mutations => {
              if (flowEl !== flow) return;
              if (mutations.some(({ type, target }) => {
                const parent = target?.parentElement;
                if (type === "attributes") return parent === flow;
                // Content arrival in a shallow slot can turn an empty wrapper into a barrier.
                return type === "childList" && (target === flow || parent === flow ||
                  (target?.dataset?.slot === nodeSlot && parent?.parentElement === flow));
              })) recompute();
            });
            observer.observe(flow, { childList: true, attributes: true, subtree: true,
              attributeFilter: ["hidden", "data-turn-process-hidden", "data-chat-motion"] });
          }
          recompute();
          return true;
        },
        dispose() {
          disposed = true;
          disconnect();
          registered.clear();
          snapshots.clear();
          listeners.clear();
        },
      };
    }

    function translate(t, model, key, values = {}) {
      const label = t?.(key, values);
      return !label || label === key ? model.dictionaries.en[key].replace(/\{(\w+)\}/g, (_, name) => values[name]) : label;
    }

    function useLocalDisclosure() {
      const [expanded, setExpanded] = useState(false);
      return { expanded, toggle: () => setExpanded(!expanded) };
    }

    function heading({ ui, icon, title, meta, open, toggle, bodyId }) {
      const contents = [
        jsxs("span", { className: "weir-masking-leading", "aria-hidden": true, children: [
          jsx("span", { className: "weir-masking-glyph", children: jsx(ui.WeirIcon, { name: icon, size: 14 }) }),
          toggle ? jsx("span", { className: "weir-masking-chevron", children: "›" }) : null,
        ] }),
        jsx("span", { className: "weir-masking-title", children: title }),
        jsx("span", { className: "weir-masking-meta", children: meta }),
      ];
      return toggle ? jsxs("button", { type: "button", className: "weir-masking-head", "aria-expanded": open,
        "aria-controls": open ? bodyId : undefined, onClick: toggle, children: contents })
        : jsxs("div", { className: "weir-masking-head", children: contents });
    }

    function PathLabel({ item, cwd, openFile, model }) {
      const { targetPath, toolName } = item;
      const label = model.displayPath(targetPath, cwd);
      if (!label) return null;
      // `read` names a file. `grep` and `glob` may name directories, and
      // their masking metadata does not establish that a target is a file.
      return toolName === "read" && openFile ? jsx("button", {
        type: "button", className: "weir-masking-path", title: targetPath, onClick: () => openFile(targetPath), children: label,
      }) : jsx("span", { className: "weir-masking-path", title: targetPath, children: label });
    }

    const tag = (label, tone) => jsx("span", { className: "weir-masking-tag", "data-tone": tone, children: label });

    function batchSummary(tr, model, count, tokens) {
      return `${tr(count === 1 ? "maskedOne" : "maskedMany", { count })} · ${tr("reclaimed", { tokens: model.formatTokenCount(tokens) })}`;
    }

    function MaskingItemList({ bodyId, batch, rereadSet, tr, model, cwd, openFile }) {
      return jsx("ul", { id: bodyId, className: "weir-masking-list", children: batch.items.map(item =>
        jsxs("li", { className: "weir-masking-item", children: [
          tag(item.toolName), PathLabel({ item, model, cwd, openFile }), jsx("span", { children: `#${item.originalSeq}` }),
          jsx("span", { children: tr("originalChars", { count: model.formatCharCount(item.originalCharCount) }) }),
          jsx("span", { children: tr("reclaimed", { tokens: model.formatTokenCount(item.reclaimedTokens) }) }),
          item.supersededByEdit ? tag(tr("superseded"), "warn") : null,
          rereadSet.has(item.originalSeq) ? tag(tr("reread"), "success") : null,
        ] }, item.seq)), });
    }

    function MaskingPass({ batch, index, ui, tr, model, ...listProps }) {
      const { expanded, toggle } = useLocalDisclosure();
      const bodyId = useId();
      return jsxs("div", { className: "weir-masking-subrow", children: [
        heading({ ui, icon: "filter", title: tr("passLabel", { index }),
          meta: batchSummary(tr, model, batch.items.length, batch.totalReclaimedTokens), open: expanded, toggle, bodyId }),
        expanded ? jsx(MaskingItemList, { ...listProps, bodyId, batch, tr, model }) : null,
      ] });
    }

    function WeirMaskingTimelineRow({ model, ui, t, node, cwd, openFile, runCoordinator = null, useProjection = noProjection }) {
      const projection = useProjection(model.CONTEXT_TRACKER_PROJECTION_KEY);
      const { expanded, toggle } = useLocalDisclosure();
      const bodyId = useId(), rowRef = useRef(null);
      const [, refreshCommit] = useState(0);
      const { key, data } = node ?? {};
      const subscribe = useCallback(fn => runCoordinator?.subscribe(key, fn) ?? noSubscription(), [runCoordinator, key]);
      const snapshot = useCallback(() => runCoordinator?.getSnapshot(key, data) ?? singletonRun(data), [runCoordinator, key, data]);
      const runNodes = useSyncExternalStore(subscribe, snapshot, snapshot);
      useLayoutEffect(() => key && data ? runCoordinator?.register(key, data) : undefined, [runCoordinator, key, data]);
      useLayoutEffect(() => {
        const attached = runCoordinator?.attachFlow(rowRef.current);
        // The initial layout scan can precede React's store subscription.
        // Flush the committed run before painting fallback rows.
        if (attached || runNodes !== snapshot()) refreshCommit(version => version + 1);
      });
      const resolved = model.resolveMaskingNode(projection, data, runNodes);
      if (resolved.kind === "hidden") return null;
      const tr = (key, values) => translate(t, model, key, values);
      const listProps = { cwd, openFile, model, tr, rereadSet: resolved.rereadSet };
      const group = resolved.kind === "group";
      const summary = group
        ? `${tr("passesMany", { count: resolved.batches.length })} · ${batchSummary(tr, model, resolved.totalMaskedCount, resolved.totalReclaimedTokens)}`
        : batchSummary(tr, model, resolved.batch.items.length, resolved.batch.totalReclaimedTokens);
      return jsxs("div", { ref: rowRef, className: "weir-masking-row", "data-group": group ? "true" : undefined, children: [
        heading({ ui, icon: "filter", title: tr("title"), meta: summary, open: expanded, toggle, bodyId }),
        !expanded ? null : group
          ? jsx("div", { id: bodyId, className: "weir-masking-group", children: resolved.batches.map((batch, index) =>
            jsx(MaskingPass, { ...listProps, ui, batch, index: index + 1 }, batch.id)) })
          : jsx(MaskingItemList, { ...listProps, bodyId, batch: resolved.batch }),
      ] });
    }

    function WeirRereadObservationToolView({ model, ui, t, cwd, phase, block, useProjection = noProjection, useDisclosure = useLocalDisclosure }) {
      const projection = useProjection(model.CONTEXT_TRACKER_PROJECTION_KEY);
      const { expanded, toggle } = useDisclosure();
      const bodyId = useId();
      const result = model.resolveRereadToolModel(projection, { phase, block });
      const tr = (key, values) => translate(t, model, key, values);
      const { seq, item, pending, error, restoredCharCount, text } = result;
      const meta = [seq === null ? null : `#${seq}`, item?.toolName, model.displayPath(item?.targetPath, cwd),
        pending ? tr("rereadPending") : error ? tr("rereadError") : tr("restoredChars", { count: model.formatCharCount(restoredCharCount) }),
      ].filter(Boolean).join(" · ");
      const expandable = Boolean(text);
      const open = expandable && expanded;
      return jsxs("div", { className: "weir-masking-row", "data-tool": "reread_observation", "data-state": error ? "error" : undefined, children: [
        heading({ ui, icon: "history", title: tr("rereadTitle"), meta, open, toggle: expandable ? toggle : null, bodyId }),
        open ? jsx("pre", { id: bodyId, className: "weir-masking-output", tabIndex: 0, children: text }) : null,
      ] });
    }

    return { createMaskingRunCoordinator, WeirMaskingTimelineRow, WeirRereadObservationToolView };
  },
});
