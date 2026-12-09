window.__ModuleLoader__.load({
  id: "weir-harness",
  chunk: "client.masking-view.js",
  factory: (require) => {
    const { useId, useState } = require("react");
    const { jsx, jsxs } = require("react/jsx-runtime");
    const noProjection = () => undefined;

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

    function WeirMaskingTimelineRow({ model, ui, t, node, cwd, openFile, useProjection = noProjection }) {
      const projection = useProjection(model.CONTEXT_TRACKER_PROJECTION_KEY);
      const { expanded, toggle } = useLocalDisclosure();
      const bodyId = useId();
      const resolved = model.resolveBatchForNode(projection, node?.data);
      if (resolved.kind !== "batch") return null;
      const { batch, rereadSet } = resolved;
      const tr = (key, values) => translate(t, model, key, values);
      const count = batch.items.length;
      const reclaimed = tokens => tr("reclaimed", { tokens: model.formatTokenCount(tokens) });
      const summary = [tr(count === 1 ? "maskedOne" : "maskedMany", { count }), reclaimed(batch.totalReclaimedTokens)].join(" · ");
      return jsxs("div", { className: "weir-masking-row", children: [
        heading({ ui, icon: "filter", title: tr("title"), meta: summary, open: expanded, toggle, bodyId }),
        expanded ? jsx("ul", { id: bodyId, className: "weir-masking-list", children: batch.items.map(item =>
          jsxs("li", { className: "weir-masking-item", children: [
            tag(item.toolName), PathLabel({ item, model, cwd, openFile }), jsx("span", { children: `#${item.originalSeq}` }),
            jsx("span", { children: tr("originalChars", { count: model.formatCharCount(item.originalCharCount) }) }),
            jsx("span", { children: reclaimed(item.reclaimedTokens) }),
            item.supersededByEdit ? tag(tr("superseded"), "warn") : null,
            rereadSet.has(item.originalSeq) ? tag(tr("reread"), "success") : null,
          ] }, item.seq)), }) : null,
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

    return { WeirMaskingTimelineRow, WeirRereadObservationToolView };
  },
});
