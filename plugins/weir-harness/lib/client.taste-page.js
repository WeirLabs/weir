window.__ModuleLoader__.load({
  id: "weir-harness",
  chunk: "client.taste-page.js",
  factory: (require) => {
    const react = require("react");
    const { jsx: h, jsxs: hs } = require("react/jsx-runtime");
    const PAGE_ID = "weir-taste";
    const TABS = ["active", "pending", "inactive", "history"];
    const TUPLE = ["when", "prefer", "over", "because"];
    const NO_FILTER = { scope: "all", category: "all", tier: "all", query: "" };
    const ERROR_KEYS = { required: "tasteErrRequired", tooLong: "tasteErrTooLong", invalid: "tasteErrInvalid", tooMany: "tasteErrTooManyExceptions", workspaceUnavailable: "tasteErrWorkspaceUnavailable" };
    const ACTOR_KEYS = { user: "tasteActorUser", auto_extract: "tasteActorAutoExtract", auto_refine: "tasteActorAutoRefine", migration: "tasteActorMigration", sync: "tasteActorSync" };
    const cap = value => value[0].toUpperCase() + value.slice(1);
    const list = value => Array.isArray(value) ? value : [];
    const entryArgs = entry => ({ entryId: entry.entryId, expectedRevision: entry.revision });
    const draftOf = entry => ({
      ...Object.fromEntries(TUPLE.map(field => [field, entry?.[field] ?? ""])),
      exceptions: list(entry?.exceptions), categories: entry?.categories ?? ["general"],
      tier: entry?.tier ?? "auto",
    });

    function visualPageOf(view) {
      const viewport = view?.visualViewport;
      if (!viewport || !Number.isFinite(viewport.scale) || viewport.scale <= 1) return null;
      const { width, height, offsetLeft, offsetTop } = viewport;
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
      return {
        compact: width <= 760,
        style: {
          position: "fixed", left: `${Number.isFinite(offsetLeft) ? offsetLeft : 0}px`, top: `${Number.isFinite(offsetTop) ? offsetTop : 0}px`,
          width, height, margin: 0, maxWidth: "none", maxHeight: "none", zIndex: 1000,
        },
      };
    }

    function useVisualPage() {
      const [visual, setVisual] = react.useState(() => visualPageOf(globalThis.window));
      react.useEffect(() => {
        const view = globalThis.window;
        const viewport = view?.visualViewport;
        if (!viewport?.addEventListener) return undefined;
        const update = () => setVisual(visualPageOf(view));
        viewport.addEventListener("resize", update);
        viewport.addEventListener("scroll", update);
        update();
        return () => {
          viewport.removeEventListener("resize", update);
          viewport.removeEventListener("scroll", update);
        };
      }, []);
      return visual;
    }

    const workspaceKey = id => `workspace:${id}`;
    const pendingKey = id => `pending:${id}`;
    const isGlobal = entry => entry.ownerId === null;

    function workspaceLabel(workspace, workspaces) {
      return workspaces.some(other => other.workspaceId !== workspace.workspaceId && other.title === workspace.title)
        ? `${workspace.title} — ${workspace.path}` : workspace.title;
    }

    function scopeLabelOf(ownerId, inventory, t) {
      if (ownerId === null) return t("tasteScopeGlobal");
      const owner = inventory.owners.find(item => item.ownerId === ownerId);
      return inventory.workspaces.find(item => item.ownerId === ownerId)?.title ??
        (owner ? t("tasteScopePending", { name: owner.name }) : t("tasteScopeWorkspace"));
    }

    function ScopeSelect({ ui, id, label, hint, value, options, disabled, invalid, change, className, controlRef }) {
      const select = h("select", { id, ref: controlRef, className, "aria-label": id ? undefined : label, "aria-invalid": invalid,
        disabled, value, onChange: event => change(event.target.value),
        children: options.map(({ key, name }) => h("option", { value: key, children: name }, key)),
      });
      return id ? h(ui.Field, { id, label, hint, children: select }) : select;
    }

    const tierOptions = t => [
      { value: "hot", icon: "pin", accent: "business" },
      { value: "auto", icon: "sparkles" },
      { value: "warm", icon: "book", accent: "done" },
    ].map(option => ({ ...option, label: t(`tasteTierShort${cap(option.value)}`), title: t(`tasteTier${cap(option.value)}`) }));
    const icon = (ui, name, size = 14) => h(ui.WeirIcon, { name, size });
    const iconText = (ui, name, text) => [h(ui.WeirIcon, { name, size: 14 }, "icon"), text];

    function EntryMeta({ ui, model, t, entry, scopeLabel }) {
      const category = list(entry.categories).find(cat => model.TASTE_CATEGORIES.includes(cat)) ?? "general";
      const status = entry.status === "active" ? "success" : entry.status === "trial" || entry.status === "candidate" ? "warn" : undefined;
      return hs("div", { className: "weir-taste-detail-meta", children: [
        h("span", { className: "weir-taste-icon-badge", role: "img", "aria-label": t(`tasteCat${cap(category)}`), children: icon(ui, model.categoryIconOf(category)) }, "category"),
        h(ui.Badge, { role: "presentation", variant: status, children: t(`tasteStatus${cap(entry.status)}`) }, "status"),
        h(ui.Badge, { role: "presentation", children: iconText(ui, isGlobal(entry) ? "globe" : "folder", scopeLabel(entry.ownerId)) }, "scope"),
        entry.userLocked ? h(ui.Badge, { role: "presentation", children: iconText(ui, "lock", t("tasteLockedBadge")) }, "locked") : null,
      ] });
    }

    function Capacity({ ui, model, t, hotCard }) {
      const metrics = model.hotCardMetricsOf(hotCard);
      if (!metrics) return null;
      const { includedCount, pinnedCount, maxEntries, pinnedPct, autoPct, estimatedTokens, maxTokens } = metrics;
      const label = t("tasteHotCardLabel");
      const description = t("tasteHotCardTooltip", { included: includedCount, max: maxEntries, pinned: pinnedCount, tokens: estimatedTokens, maxTokens });
      return hs("div", { className: "weir-taste-capacity", role: "meter", "aria-label": label,
        "aria-valuemin": 0, "aria-valuenow": includedCount, "aria-valuemax": maxEntries, "aria-valuetext": description, title: description,
        children: [
          h("span", { className: "weir-taste-capacity-label", children: iconText(ui, "pin", label) }, "label"),
          hs("span", { className: "weir-taste-capacity-track", "aria-hidden": true, children: [
            h("span", { className: "weir-taste-capacity-pinned", style: { width: `${pinnedPct}%` } }, "pinned"),
            h("span", { className: "weir-taste-capacity-auto", style: { width: `${autoPct}%` } }, "auto"),
          ] }, "track"),
          h("span", { className: "weir-taste-capacity-ratio", children: t("tasteHotCardRatio", { included: includedCount, max: maxEntries }) }, "ratio"),
        ]
      });
    }

    function TextList({ items }) {
      return h("ul", { className: "weir-ui-memory-summary weir-taste-text-list", children: items.map((item, index) => h("li", { children: item }, index)) });
    }

    function EntryText({ entry, t, previous }) {
      const fields = TUPLE.filter(field => !previous || typeof entry[field] === "string" && entry[field] !== previous[field]);
      const exceptions = list(entry.exceptions);
      return h("dl", { className: "weir-taste-tuple", children: [
        ...fields.map(field => hs("div", { className: "weir-taste-tuple-row", children: [
          h("dt", { children: t(`tasteField${cap(field)}`) }),
          previous ? hs("dd", { className: "weir-taste-change", children: [h("del", { children: previous[field] }), h("ins", { children: entry[field] })] }) : h("dd", { children: entry[field] }),
        ] }, field)),
        exceptions.length ? hs("div", { className: "weir-taste-tuple-row", children: [
          h("dt", { children: t(previous ? "tasteSuggestionProposedExceptions" : "tasteFieldExceptions") }),
          h("dd", { children: h(TextList, { items: exceptions }) }),
        ] }, "exceptions") : null,
      ] });
    }

    function SourceExcerpts({ ui, t, entryId, revision, rpc }) {
      const [result, setResult] = react.useState(null);
      const [attempt, retry] = react.useState(0);
      react.useEffect(() => {
        const request = new AbortController();
        setResult(null);
        rpc("listEvidence", { entryId }, request.signal).then(
          value => { if (!request.signal.aborted) setResult(list(value)); },
          () => { if (!request.signal.aborted) setResult(false); },
        );
        return () => request.abort();
      }, [entryId, revision, rpc, attempt]);
      const excerpts = [...new Set(list(result).map(item => item.excerpt).filter(Boolean))].slice(0, 2);
      return hs("div", { className: "weir-taste-sources-box", children: [
        h("h3", { className: "weir-taste-sources-title", children: iconText(ui, "book", t("tasteDrawerSources")) }),
        result === null ? h("span", { className: "weir-ui-caption", children: t("tasteSourcesLoading") }) :
          result === false ? hs("div", { className: "weir-ui-actions", children: [t("tasteSourcesFailed"), h(ui.Button, { onClick: () => retry(n => n + 1), children: t("tasteRetry") })] }) :
          excerpts.length ? h(TextList, { items: excerpts }) : h("span", { className: "weir-ui-caption", children: t("tasteNoSources") }),
      ] });
    }

    function FilterBar({ ui, model, t, filter, onChange, scopes, disabled, searchRef }) {
      const [more, setMore] = react.useState(false);
      const moreId = react.useId();
      const set = (field, value) => onChange({ ...filter, [field]: value });
      const select = (field, label, options) => h("select", {
        className: "weir-taste-filter-select", "aria-label": t(label), value: filter[field], disabled,
        onChange: event => set(field, event.target.value),
        children: options.map(([key, text]) => h("option", { value: key, children: text }, key)),
      }, field);
      return hs("div", { className: "weir-taste-toolbar", role: "group", "aria-label": t("tasteFilterMore"), children: [
        h(ScopeSelect, { label: t("tasteFilterScope"), className: "weir-taste-filter-select weir-taste-scope-filter", value: filter.scope, options: scopes, disabled, change: scope => set("scope", scope) }, "scope"),
        hs("div", { className: "weir-taste-search-wrap", children: [
          h("span", { className: "weir-taste-search-icon", children: icon(ui, "search") }, "icon"),
          h("input", { ref: searchRef, type: "search", className: "weir-taste-search-input", value: filter.query, disabled,
            "aria-label": t("tasteFilterSearch"), placeholder: t("tasteFilterSearchPlaceholder"), onChange: event => set("query", event.target.value) }, "input"),
          filter.query ? h(ui.Button, { variant: "ghost", className: "weir-taste-search-clear", disabled, "aria-label": t("tasteSearchClear"),
            onClick: () => { set("query", ""); searchRef.current?.focus(); }, children: icon(ui, "close") }, "clear") : null,
        ] }, "search"),
        h(ui.Button, { variant: "ghost", disabled, "aria-expanded": more, "aria-controls": moreId,
          onClick: () => setMore(!more), children: iconText(ui, "filter", t("tasteFilterMore")) }, "more"),
        hs("div", { id: moreId, className: "weir-taste-filter-options", hidden: !more, children: [
          select("category", "tasteFilterCategory", [["all", t("tasteFilterCategoryAll")], ...model.TASTE_CATEGORIES.map(cat => [cat, t(`tasteCat${cap(cat)}`)])]),
          select("tier", "tasteFilterTier", [["all", t("tasteFilterTierAll")], ...tierOptions(t).map(option => [option.value, option.label])]),
        ] }, "advanced"),
        model.hasActiveFilter(filter) ? h(ui.Button, { variant: "ghost", disabled, onClick: () => { onChange(NO_FILTER); searchRef.current?.focus(); }, children: t("tasteClearFilters") }, "reset") : null,
      ] });
    }

    function Editor({ ui, model, t, editor, scopes, scopeValue, setScope, busy, change, save, cancel, fieldRef, scopeRef, modalOpen }) {
      const prefix = react.useId();
      const { draft, errors, entry, mode } = editor;
      const fieldError = field => errors[field] ? h("span", { role: "alert", className: "weir-ui-field-error", children: t(ERROR_KEYS[errors[field]]) }) : null;
      const chip = (label, selected, onClick, disabled = busy) => h("button", {
        type: "button", className: "weir-taste-chip", "aria-pressed": selected, disabled, onClick, children: label,
      }, label);
      const tupleField = field => {
        const id = `${prefix}-${field}`;
        const max = model.TUPLE_LIMITS[field];
        const label = `tasteField${cap(field)}`;
        return h(ui.Field, { id, label: t(label), hint: hs("div", { className: "weir-taste-field-meta", children: [
          fieldError(field) ?? h("span", { children: t(`${label}Hint`) }),
          h("span", { id: `${id}-count`, "aria-live": "polite", children: t("tasteCharCount", { count: draft[field].length, max }) }),
        ] }), children: h("textarea", {
          id, ref: field === "when" ? fieldRef : undefined, rows: 2, required: true, maxLength: max, disabled: busy,
          "aria-invalid": Boolean(errors[field]), value: draft[field], onChange: event => change({ [field]: event.target.value }),
        }) }, field);
      };
      return hs("form", { className: "weir-ui-card weir-taste-editor weir-taste-surface-card", noValidate: true,
        onSubmit: event => { event.preventDefault(); return save(); }, children: [
          h("div", { className: "weir-ui-card-header", children: h("h2", { children: t(entry ? "tasteEditHeading" : "tasteCreateHeading") }) }, "heading"),
          tupleField("when"),
          hs("div", { className: "weir-taste-editor-grid", children: [tupleField("prefer"), tupleField("over")] }, "compare"),
          tupleField("because"),
          hs("fieldset", { className: "weir-ui-question weir-ui-scope-editor", children: [
            h("legend", { children: t("tasteFieldExceptions") }),
            h("span", { className: "weir-ui-caption", children: t("tasteFieldExceptionsHint") }),
            fieldError("exceptions"),
            hs("div", { className: "weir-ui-scope-list", children: [
              ...draft.exceptions.map((exception, index) => hs("div", { className: "weir-ui-scope-row", children: [
                h("input", {
                  value: exception, maxLength: 400, disabled: busy, "aria-label": t("tasteExceptionNumber", { number: index + 1 }),
                  placeholder: t("tasteExceptionPlaceholder"), onChange: event => change({ exceptions: draft.exceptions.map((item, at) => at === index ? event.target.value : item) }),
                }),
                h(ui.Button, { disabled: busy, onClick: () => change({ exceptions: draft.exceptions.filter((_, at) => index !== at) }), children: t("tasteRemoveException") }),
              ] }, index)),
              h(ui.Button, { disabled: busy || draft.exceptions.length >= 32, onClick: () => change({ exceptions: [...draft.exceptions, ""] }), children: t("tasteAddException") }),
            ] }),
          ] }),
          h(ScopeSelect, { ui, id: `${prefix}-scope`, label: t("tasteFieldScope"), controlRef: scopeRef, className: "weir-taste-filter-select weir-taste-scope-field",
            disabled: busy, value: scopeValue, options: scopes, change: setScope, invalid: Boolean(errors.scope),
            hint: fieldError("scope") ?? (scopes.length === 1 ? t("tasteScopeWorkspaceHint") : undefined),
          }, "scope"),
          hs("fieldset", { className: "weir-ui-question weir-ui-scope-editor", children: [
            h("legend", { children: t("tasteFieldCategories") }),
            h("div", { className: "weir-taste-chip-row", children: model.TASTE_CATEGORIES.map(cat => {
              const selected = draft.categories.includes(cat);
              return chip(t(`tasteCat${cap(cat)}`), selected, () => change({ categories: selected ? draft.categories.filter(value => value !== cat) : [...draft.categories, cat] }));
            }) }),
          ] }),
          hs("div", { className: "weir-ui-field", children: [
            h("span", { children: t("tasteFieldTier") }),
            h(ui.SegmentedControl, { label: t("tasteFieldTier"), value: draft.tier, options: tierOptions(t), disabled: busy, onChange: tier => change({ tier }) }),
          ] }, "tier"),
          hs("div", { className: "weir-ui-actions", children: [
            h(ui.Button, { type: "submit", variant: modalOpen ? "secondary" : "primary", disabled: busy, children: t(busy ? "tasteSaving" : mode === "adopt" ? "tasteEditAndAdopt" : "tasteSave") }),
            h(ui.Button, { variant: "ghost", disabled: busy, onClick: cancel, children: t("tasteCancel") }),
          ] }),
        ],
      });
    }

    function MarkdownSnippet({ ui, t, snippet, copyLabel }) {
      const [copy, setCopy] = react.useState(null);
      return hs("div", { className: "weir-taste-markdown", children: [
        h("pre", { tabIndex: 0, className: "weir-taste-snippet", children: snippet }),
        h("div", { className: "weir-ui-actions", children: h(ui.Button, { onClick: async () => {
          try { await globalThis.navigator.clipboard.writeText(snippet); setCopy("tasteCopied"); }
          catch { setCopy("tasteCopyManually"); }
        }, children: t(copyLabel) }) }),
        copy ? h("span", { className: "weir-ui-caption", role: "status", children: t(copy) }) : null,
      ] });
    }

    function RevisionList({ ui, t, entry, rpc, confirm, busy, mutate, scopeLabel }) {
      const [result, setResult] = react.useState(null);
      const [attempt, retry] = react.useState(0);
      react.useEffect(() => {
        const request = new AbortController();
        setResult(null);
        rpc("revisions", { entryId: entry.entryId }, request.signal).then(
          value => { if (!request.signal.aborted) setResult(list(value)); },
          () => { if (!request.signal.aborted) setResult(false); },
        );
        return () => request.abort();
      }, [rpc, entry.entryId, entry.revision, attempt]);
      const revisions = list(result).filter(revision => revision.revision < entry.revision);
      return result === null ? h(ui.LoadingState, { children: t("tasteRevisionsLoading") }) :
        result === false ? hs(ui.ErrorState, { children: [t("tasteLoadFailed"), " ", h(ui.Button, { onClick: () => retry(value => value + 1), children: t("tasteRetry") })] }) :
        revisions.length === 0 ? h(ui.EmptyState, { children: t("tasteRevisionsEmpty") }) :
        h("ol", { className: "weir-taste-revisions", children: revisions.map(({ revision, actor, snapshot }) => hs("li", { children: [
          h("strong", { children: t("tasteRevisionLabel", { revision }) }),
          ACTOR_KEYS[actor] ? h("span", { className: "weir-ui-caption", children: t(ACTOR_KEYS[actor]) }) : null,
          snapshot ? hs("div", { children: [h("span", { className: "weir-ui-caption", children: scopeLabel(snapshot.ownerId) }), h(EntryText, { t, entry: snapshot })] }) : null,
          h("div", { className: "weir-ui-actions", children: h(ui.Button, {
            disabled: busy, onClick: event => confirm(event, "tasteRestoreConfirmTitle", "tasteRestoreConfirmBody", "tasteRestoreConfirmAction",
              () => mutate("rollbackEntry", { entryId: entry.entryId, targetRevision: revision }), { values: { revision } }),
            children: t("tasteRestoreRevision"),
          }) }),
        ] }, revision)) });
    }

    function ContextStrip({ ui, iconName, label, children }) {
      return hs("div", { className: "weir-taste-context-strip", children: [
        h("span", { className: "weir-taste-context-icon", children: icon(ui, iconName) }, "icon"),
        hs("div", { children: [h("strong", { className: "weir-taste-context-label", children: label }), children] }, "copy"),
      ] });
    }

    function UsageMetrics({ ui, model, t, entry }) {
      const { total, items } = model.usageMetricsOf(entry);
      if (!total) return h("span", { className: "weir-ui-caption", children: t("tasteUsageEmpty") });
      const icons = { applied: "check", recalled: "book", overridden: "warning" };
      return h("div", { className: "weir-taste-metrics", children: items.map(({ key, count, pct }) => hs("div", {
        className: "weir-taste-metric", "data-metric": key, children: [
          hs("div", { className: "weir-taste-metric-head", children: [
            h("span", { className: "weir-taste-metric-label", children: iconText(ui, icons[key], t(`tasteUsage${cap(key)}`)) }),
            h("strong", { className: "weir-taste-metric-value", children: count }),
          ] }),
          h("div", { className: "weir-taste-metric-track", "aria-hidden": true, children: h("div", { className: "weir-taste-metric-fill", style: { width: `${pct}%` } }) }),
        ],
      }, key)) });
    }

    function DetailDrawer({ ui, model, t, entry, rpc, confirm, busy, mutate, scopeLabel, ownerName }) {
      const [active, setActive] = react.useState("sources");
      const id = react.useId();
      const sections = [
        ["sources", "book", t("tasteDrawerSources")], ["revisions", "history", t("tasteDrawerRevisions", { count: entry.revision })],
        ["doc", "copy", t("tasteDrawerDoc")],
      ];
      return hs("div", { className: "weir-taste-drawer", children: [
        h("div", { className: "weir-taste-drawer-bar", children: sections.map(([key, name, label]) => h(ui.Button, {
          className: "weir-taste-drawer-tab", id: `${id}-${key}`, "aria-expanded": active === key,
          "aria-controls": active === key ? `${id}-panel` : undefined,
          onClick: () => setActive(active === key ? null : key), children: iconText(ui, name, label),
        }, key)) }, "buttons"),
        active ? h("div", { className: "weir-taste-drawer-panel", id: `${id}-panel`, role: "region", "aria-labelledby": `${id}-${active}`,
          children: active === "sources" ? h(SourceExcerpts, { ui, t, entryId: entry.entryId, revision: entry.revision, rpc }) :
            active === "revisions" ? h(RevisionList, { ui, t, entry, rpc, confirm, busy, mutate, scopeLabel }) :
              hs("div", { className: "weir-taste-markdown", children: [
                h("p", { className: "weir-ui-caption", children: t("tastePromoteDocHint") }),
                h(MarkdownSnippet, { ui, t, snippet: model.formatPromotionSnippet(entry, ownerName(entry.ownerId)), copyLabel: "tasteCopySnippet" }, entry.revision),
              ] }),
        }, active) : null,
      ] });
    }

    function ActiveDetail({ ui, model, t, entry, rpc, confirm, busy, edit, mutate, status, remove, titleRef, onTier, scopeLabel, ownerName }) {
      const exceptions = list(entry.exceptions);
      return hs("article", { className: "weir-taste-detail-card", children: [
        hs("div", { className: "weir-taste-detail-head", children: [
          h(EntryMeta, { ui, model, t, entry, scopeLabel }),
          hs("div", { className: "weir-ui-actions", children: [
            h(ui.Button, { disabled: busy, onClick: event => edit(event, entry), children: iconText(ui, "edit", t("tasteEdit")) }),
            h(ui.Button, { disabled: busy, onClick: () => status(entry, "disabled"), children: iconText(ui, "pause", t("tasteDisable")) }),
            h(ui.Button, { variant: "danger", disabled: busy, onClick: event => remove(event, entry), children: iconText(ui, "trash", t("tasteDeletePermanent")) }),
          ] }),
        ] }, "head"),
        hs("div", { className: "weir-taste-detail-tier-bar", children: [
          h("span", { className: "weir-ui-caption", children: t("tasteFieldTier") }),
          h(ui.SegmentedControl, { label: t("tasteFieldTier"), value: entry.tier, options: tierOptions(t), pending: busy, onChange: tier => onTier(entry, tier) }),
        ] }, "tier"),
        h(ContextStrip, { ui, iconName: "compass", label: t("tasteFieldWhen"), children: entry.when }, "when"),
        hs("div", { className: "weir-taste-compare", children: [
          hs("div", { className: "weir-taste-prefer-box", children: [
            h("span", { className: "weir-taste-box-kicker", children: iconText(ui, "thumb-up", t("tasteFieldPrefer")) }),
            h("h2", { className: "weir-taste-prefer-heading", ref: titleRef, tabIndex: -1, children: entry.prefer }),
          ] }),
          hs("div", { className: "weir-taste-over-box", children: [
            h("span", { className: "weir-taste-box-kicker", children: iconText(ui, "arrow-right", t("tasteFieldOver")) }),
            h("p", { className: "weir-taste-over-copy", children: entry.over }),
          ] }),
        ] }, "compare"),
        h(ContextStrip, { ui, iconName: "bulb", label: t("tasteFieldBecause"), children: entry.because }, "because"),
        exceptions.length ? hs("div", { className: "weir-taste-exceptions-box", children: [
          h("strong", { className: "weir-taste-box-kicker", children: iconText(ui, "info", t("tasteFieldExceptions")) }), h(TextList, { items: exceptions }),
        ] }, "exceptions") : null,
        h(UsageMetrics, { ui, model, t, entry }, "usage"),
        h(DetailDrawer, { ui, model, t, entry, rpc, confirm, busy, mutate, scopeLabel, ownerName }, "drawer"),
      ] });
    }

    function EntryRow({ ui, model, t, entry, selected, decay, disabled, onClick, scopeLabel }) {
      const category = list(entry.categories).find(cat => model.TASTE_CATEGORIES.includes(cat)) ?? "general";
      const mark = (name, label, className) => h("span", { className, title: label, role: "img", "aria-label": label, children: icon(ui, name, 12) }, name);
      return hs("button", { className: "weir-taste-row", type: "button", "aria-pressed": selected, "data-tier": entry.tier, disabled, onClick, children: [
        h("span", { className: "weir-taste-icon-badge", title: t(`tasteCat${cap(category)}`), children: icon(ui, model.categoryIconOf(category), 16) }, "category"),
        hs("span", { className: "weir-taste-row-body", children: [
          hs("span", { className: "weir-taste-row-top", children: [
            h("strong", { className: "weir-taste-row-title weir-ui-clamp-2", children: entry.prefer }),
            hs("span", { className: "weir-taste-row-icons", children: [
              entry.tier === "hot" ? mark("pin", t("tasteTierShortHot"), "weir-taste-pin-mark") :
                entry.tier === "warm" ? mark("book", t("tasteTierShortWarm"), "weir-taste-warm-mark") : null,
              entry.status === "trial" ? mark("warning", t("tasteStatusTrial"), "weir-taste-trial-mark") : null,
              decay ? h("span", { className: "weir-taste-decay-dot", title: t("tasteDecayBadge"), role: "img", "aria-label": t("tasteDecayBadge") }, "decay") : null,
            ] }),
          ] }),
          h("span", { className: "weir-taste-row-when weir-ui-truncate", children: `${scopeLabel(entry.ownerId)} · ${entry.when}` }),
        ] }, "body"),
      ] });
    }

    function TrialNotice({ ui, t, trials, busy, writeDisabled, select, edit, status, reject, scopeLabel }) {
      const [expanded, setExpanded] = react.useState(false);
      const id = react.useId();
      const collapsible = trials.length > 3;
      const shown = collapsible && !expanded ? trials.slice(0, 2) : trials;
      return hs("section", { className: "weir-taste-trial-strip", "aria-labelledby": `${id}-title`, children: [
        hs("div", { className: "weir-taste-trial-head", children: [
          h("h2", { id: `${id}-title`, className: "weir-taste-trial-title", children: iconText(ui, "warning", t("tasteTrialNoticeTitle")) }),
          collapsible ? h(ui.Button, { variant: "ghost", "aria-expanded": expanded, "aria-controls": id,
            onClick: () => setExpanded(!expanded), children: t(expanded ? "tasteTrialStripCollapse" : "tasteTrialStripExpand", { count: trials.length }) }) : null,
        ] }),
        h("div", { className: "weir-ui-caption", children: t("tasteTrialNoticeBody") }),
        h("div", { id, className: "weir-taste-trial-list", children: shown.map(entry => hs("article", { className: "weir-taste-trial-item", children: [
          hs("div", { className: "weir-taste-trial-copy", children: [
            h("button", { type: "button", className: "weir-taste-title-button weir-ui-clamp-2", disabled: busy, onClick: event => select(event, entry), children: entry.prefer }),
            h("span", { className: "weir-ui-caption weir-ui-truncate", children: `${scopeLabel(entry.ownerId)} · ${entry.when}` }),
          ] }),
          hs("div", { className: "weir-ui-actions", children: [
            h(ui.Button, { disabled: writeDisabled, onClick: () => status(entry, "active"), children: iconText(ui, "check", t("tasteKeepAndPromote")) }),
            h(ui.Button, { disabled: busy, onClick: event => edit(event, entry), children: iconText(ui, "edit", t("tasteEdit")) }),
            h(ui.Button, { variant: "danger", disabled: writeDisabled, onClick: event => reject(event, entry, true), children: iconText(ui, "trash", t("tasteWithdrawAndSuppress")) }),
          ] }),
        ] }, entry.entryId)) }),
      ] });
    }

    function PendingView({ ui, model, t, entries, docSuggestions, rpc, busy, edit, status, reject, mutate, scopeLabel }) {
      const candidates = entries.filter(entry => entry.status === "candidate");
      const suggested = entries.filter(entry => entry.userLocked && list(entry.pendingSuggestions).length);
      if (candidates.length + suggested.length + docSuggestions.length === 0) return h(ui.EmptyState, { children: t("tasteEmptyPending") });
      return hs("div", { className: "weir-taste-view-scroll", children: [
        candidates.length ? h(ui.Section, { id: `${PAGE_ID}-candidates`, title: t("tastePendingCandidatesTitle"), children: candidates.map(entry => hs("article", { className: "weir-ui-card weir-taste-surface-card", children: [
          h(EntryMeta, { ui, model, t, entry, scopeLabel }),
          h("h3", { children: t("tasteCandidateProposal") }), h(EntryText, { t, entry }),
          h(SourceExcerpts, { ui, t, entryId: entry.entryId, revision: entry.revision, rpc }),
          hs("div", { className: "weir-ui-actions", children: [
            h(ui.Button, { disabled: busy, onClick: () => status(entry, "active"), children: t("tasteAdopt") }),
            h(ui.Button, { disabled: busy, onClick: event => edit(event, entry, "adopt"), children: t("tasteEditAndAdopt") }),
            h(ui.Button, { variant: "danger", disabled: busy, onClick: event => reject(event, entry), children: t("tasteDismissAndSuppress") }),
          ] }),
        ] }, entry.entryId)) }) : null,
        suggested.length ? h(ui.Section, { id: `${PAGE_ID}-suggestions`, title: t("tastePendingSuggestionsTitle"), children: suggested.map(entry => hs("article", { className: "weir-ui-card weir-taste-surface-card", children: [
          h("h3", { children: entry.prefer }),
          h(EntryMeta, { ui, model, t, entry, scopeLabel }),
          h(SourceExcerpts, { ui, t, entryId: entry.entryId, revision: entry.revision, rpc }),
          ...entry.pendingSuggestions.map(suggestion => {
            const patch = suggestion.patch ?? {};
            const added = list(patch.exceptions).filter(exception => !list(entry.exceptions).includes(exception));
            const changes = { ...patch, exceptions: added };
            const args = { entryId: entry.entryId, suggestionId: suggestion.suggestionId };
            const badges = [Object.hasOwn(patch, "ownerId") && scopeLabel(patch.ownerId), model.TASTE_TIERS.includes(patch.tier) && t(`tasteTier${cap(patch.tier)}`),
              model.TASTE_STATUSES.includes(patch.status) && t(`tasteStatus${cap(patch.status)}`),
              ...list(patch.categories).filter(cat => model.TASTE_CATEGORIES.includes(cat)).map(cat => t(`tasteCat${cap(cat)}`))].filter(Boolean);
            return hs("div", { className: "weir-ui-answer-summary", children: [
              h("strong", { children: t("tasteSuggestionProposedUpdate") }),
              h(EntryText, { t, entry: changes, previous: entry }),
              badges.length ? h("div", { className: "weir-taste-badges", children: badges.map(badge => h(ui.Badge, { role: "presentation", children: badge }, badge)) }) : null,
              hs("div", { className: "weir-ui-actions", children: [
                h(ui.Button, { disabled: busy, onClick: () => mutate("acceptSuggestion", args), children: t("tasteMergeSuggestion") }),
                h(ui.Button, { disabled: busy, onClick: () => mutate("dismissSuggestion", args), children: t("tasteIgnoreSuggestion") }),
              ] }),
            ] }, suggestion.suggestionId);
          }),
        ] }, entry.entryId)) }) : null,
        docSuggestions.length ? h(ui.Section, { id: `${PAGE_ID}-repo-docs`, title: t("tasteDocSuggestionsTitle"), children: docSuggestions.map(suggestion => hs("article", { className: "weir-ui-card weir-taste-surface-card", children: [
          h("strong", { children: suggestion.title }),
          hs("div", { className: "weir-taste-badges", children: [
            h(ui.Badge, { role: "presentation", children: scopeLabel(suggestion.ownerId) }),
            h("span", { className: "weir-ui-caption", children: t("tasteDocTargetLabel") }),
            h(ui.Badge, { role: "presentation", children: suggestion.targetDoc }),
          ] }),
          h(MarkdownSnippet, { ui, t, snippet: suggestion.content, copyLabel: "tasteDocCopy" }),
          h("div", { className: "weir-ui-actions", children: h(ui.Button, {
            disabled: busy, onClick: () => mutate("dismissDocSuggestion", { suggestionId: suggestion.suggestionId }), children: t("tasteDocMarkHandled"),
          }) }),
        ] }, suggestion.suggestionId)) }) : null,
      ] });
    }

    function InactiveRow({ ui, name, title, subtitle, actions, rowRef }) {
      return hs("article", { className: "weir-taste-inactive-row", ref: rowRef, tabIndex: rowRef ? -1 : undefined,
        "aria-label": rowRef ? title : undefined, children: [
        h("span", { className: "weir-taste-icon-badge", children: icon(ui, name) }),
        hs("div", { className: "weir-taste-row-body", children: [h("strong", { children: title }), h("span", { className: "weir-ui-caption", children: subtitle })] }),
        h("div", { className: "weir-ui-actions weir-taste-inactive-actions", children: actions }),
      ] });
    }

    function InactiveView({ ui, t, entries, suppressions, busy, status, remove, mutate, selectedId, detailRef, scopeLabel }) {
      if (!entries.length && !suppressions.length) return h(ui.EmptyState, { children: t("tasteEmptyInactive") });
      return hs("div", { className: "weir-taste-view-scroll", children: [
        entries.length ? h(ui.Section, { id: `${PAGE_ID}-disabled`, title: t("tasteDisabledSectionTitle"), children: entries.map(entry => h(InactiveRow, {
          ui, name: "pause", title: entry.prefer, subtitle: `${scopeLabel(entry.ownerId)} · ${entry.when}`,
          rowRef: entry.entryId === selectedId ? detailRef : undefined,
          actions: [
            h(ui.Button, { disabled: busy, onClick: () => status(entry, "active"), children: iconText(ui, "refresh", t("tasteReenable")) }, "restore"),
            h(ui.Button, { variant: "danger", disabled: busy, onClick: event => remove(event, entry), children: iconText(ui, "trash", t("tasteDeletePermanent")) }, "delete"),
          ],
        }, entry.entryId)) }) : null,
        suppressions.length ? h(ui.Section, { id: `${PAGE_ID}-suppressions`, title: t("tasteSuppressionsSectionTitle"), description: t("tasteSuppressionsHint"),
          children: suppressions.map(item => h(InactiveRow, { ui, name: "lock", title: item.summary, subtitle: scopeLabel(item.ownerId),
            actions: h(ui.Button, { disabled: busy, onClick: () => mutate("removeSuppression", { suppressionId: item.suppressionId }), children: iconText(ui, "refresh", t("tasteRemoveSuppression")) }),
          }, item.suppressionId)),
        }) : null,
      ] });
    }

    const HISTORY_STATE_KEYS = {
      grace_countdown: ["tasteHistoryStatePending", "warn"],
      held: ["tasteCardStateHeld", "warn"],
      applied: ["tasteCardStateApplied", "success"],
      cancelled: ["tasteCardStateCancelled", "idle"],
      interrupted: ["tasteCardStateInterrupted", "error"],
    };

    const HISTORY_FEEDBACK_KEYS = {
      acknowledged: ["tasteCardFeedbackAcknowledged", "success"],
      corrected: ["tasteCardFeedbackCorrected", "idle"],
      overridden: ["tasteCardFeedbackOverridden", "idle"],
    };

    function HistoryView({ ui, model, t, history, sessionId, busy, mutate, jumpToEntry, correctId, setCorrectId, modalOpen, scopeLabel, entries }) {
      const [note, setNote] = react.useState("");
      const [statusNote, setStatusNote] = react.useState({});
      if (!history.length) return h(ui.EmptyState, { children: t("tasteEmptyHistory") });
      return h("div", {
        className: "weir-taste-view-scroll",
        "data-taste-history": "true",
        children: history.map((item) => {
          const [stateKey, stateVariant] = HISTORY_STATE_KEYS[item.state] ?? ["tasteHistoryStateUnknown", "idle"];
          const feedbackMeta = HISTORY_FEEDBACK_KEYS[item.feedbackState];
          const questions = list(item.questions);
          const applied = item.state === "applied";
          const answers = list(applied ? item.finalAnswers : item.proposedAnswers);
          const single = questions.length === 1;
          const cited = list(item.citedEntries);
          const hasTrial = cited.some((entry) => entry?.status === "trial");
          const isEditing = correctId === item.caseId && item.feedbackState !== "corrected";
          const created = Number.isFinite(item.createdAt) ? new Date(item.createdAt) : null;
          const timeText = created && !Number.isNaN(created.getTime()) ? created.toLocaleString() : "";
          return hs("article", {
            className: "weir-ui-card weir-taste-editor",
            "data-history-state": item.state,
            children: [
              hs("div", {
                className: "weir-ui-card-header",
                children: [
                  h("h2", { children: single ? questions[0].question : t("tasteHistoryQuestionCount", { count: questions.length }) }, "title"),
                  hs("div", {
                    className: "weir-taste-history-meta",
                    children: [
                      h(ui.Badge, { role: "presentation", variant: stateVariant, children: t(stateKey) }, "state"),
                      feedbackMeta ? h(ui.Badge, { role: "presentation", variant: feedbackMeta[1], children: t(feedbackMeta[0]) }, "feedback") : null,
                      item.ownerId ? h(ui.Badge, { role: "presentation", children: scopeLabel(item.ownerId) }, "scope") : null,
                      sessionId && item.rootSessionId === sessionId ? h(ui.Badge, { role: "presentation", children: t("tasteHistoryCurrentSession") }, "current") : null,
                      timeText ? h("time", { className: "weir-ui-caption", dateTime: created.toISOString(), children: timeText }, "time") : null,
                    ],
                  }, "meta"),
                ],
              }, "header"),
              h("div", {
                className: "weir-ui-record-answers",
                children: questions.map((question, index) => {
                  const answer = answers.find((entry) => entry?.id === question.id);
                  return hs("div", {
                    className: "weir-taste-history-answer", "data-applied": applied,
                    children: [
                      single ? null : h("strong", { className: "weir-taste-history-question", children: question.question }, "q"),
                      h("span", { className: "weir-taste-history-answer-label", children: iconText(ui, applied ? "check" : "sparkles",
                        t(applied ? "tasteHistoryAppliedLabel" : "tasteHistoryProposedLabel")) }, "label"),
                      h("span", { className: "weir-taste-history-answer-value", children: model.formatAnswerText(answer) || t("tasteCardNoAnswer") }, "a"),
                    ],
                  }, question.id ?? index);
                }),
              }, "answers"),
              item.rationale ? hs("div", {
                className: "weir-taste-tuple-row",
                children: [
                  h("span", { className: "weir-ui-caption", children: t("tasteCardRationale") }, "label"),
                  h("p", { children: item.rationale }, "text"),
                ],
              }, "rationale") : null,
              cited.length ? hs("div", {
                className: "weir-taste-cited-chips",
                children: [
                  h("span", { className: "weir-ui-caption", children: t("tasteCardCited") }, "label"),
                  ...cited.map((entry) => h("button", {
                    type: "button",
                    className: "weir-taste-cited-chip",
                    disabled: busy,
                    title: `${t("tasteHistoryJumpPreference")} · ${scopeLabel(entries.get(entry.entryId)?.ownerId)}`,
                    onClick: () => jumpToEntry(entry.entryId),
                    children: entry.prefer,
                  }, entry.entryId)),
                ],
              }, "cited") : null,
              item.state === "applied" ? hs("div", {
                className: "weir-ui-feedback-editor",
                children: [
                  hs("div", {
                    className: "weir-ui-actions",
                    children: [
                      item.feedbackState === "none" ? h(ui.Button, {
                        disabled: busy,
                        onClick: () => mutate("acknowledgeCase", { caseId: item.caseId, promoteTrial: false }),
                        children: t("tasteCardAcknowledge"),
                      }, "ack") : null,
                      item.feedbackState === "none" && hasTrial ? h(ui.Button, {
                        disabled: busy,
                        onClick: () => mutate("acknowledgeCase", { caseId: item.caseId, promoteTrial: true }),
                        children: t("tasteCardAcknowledgePromote"),
                      }, "ack-promote") : null,
                      item.feedbackState !== "corrected" ? h(ui.Button, {
                        variant: "ghost",
                        disabled: busy,
                        onClick: () => {
                          if (isEditing) { setCorrectId(null); setNote(""); }
                          else { setCorrectId(item.caseId); setNote(""); }
                        },
                        children: t("tasteCardCorrect"),
                      }, "open-correct") : null,
                    ],
                  }, "actions"),
                  isEditing ? hs("div", {
                    className: "weir-ui-feedback-editor",
                    children: [
                      h(ui.Field, {
                        id: `${PAGE_ID}-history-correct-${item.caseId}`,
                        label: t("tasteCardCorrectLabel"),
                        children: h("textarea", {
                          id: `${PAGE_ID}-history-correct-${item.caseId}`,
                          className: "weir-ui-answer-textarea",
                          rows: 2,
                          disabled: busy,
                          placeholder: t("tasteCardCorrectPlaceholder"),
                          value: note,
                          onChange: (event) => setNote(event.target.value),
                        }),
                      }, "field"),
                      h("div", {
                        className: "weir-ui-actions",
                        children: h(ui.Button, {
                          variant: modalOpen ? "secondary" : "primary",
                          disabled: busy || !note.trim(),
                          onClick: () => mutate("correctCase", { caseId: item.caseId, note: note.trim() }, (result) => {
                            setCorrectId(null);
                            setNote("");
                            setStatusNote((current) => ({ ...current, [item.caseId]: result?.delivered ? "tasteCardCorrectDelivered" : "tasteCardCorrectRecorded" }));
                          }),
                          children: t("tasteCardCorrectSubmit"),
                        }, "submit"),
                      }, "submit-row"),
                    ],
                  }, "editor") : null,
                  statusNote[item.caseId] ? h("p", { className: "weir-ui-caption", role: "status", children: t(statusNote[item.caseId]) }, "status") : null,
                ],
              }, "feedback") : null,
            ],
          }, item.caseId);
        }),
      });
    }

    function CaptureNotices({ ui, model, t, notifications, busy, mutate }) {
      const items = notifications.filter(item => Object.hasOwn(model.NOTICE_KEYS, item.kind));
      if (!items.length) return null;
      return h(ui.Notice, { children: hs("div", { className: "weir-taste-banner", children: [
        h("strong", { children: t("tasteNoticeTitle") }),
        h("ul", { className: "weir-taste-notice-list", children: items.map(item => hs("li", { className: "weir-taste-banner-row", children: [
          h("span", { children: t(model.NOTICE_KEYS[item.kind], { summary: item.summary }) }),
          h(ui.Button, { variant: "ghost", disabled: busy, onClick: () => mutate("ackNotification", { notificationId: item.notificationId }), children: t("tasteNoticeAck") }),
        ] }, item.notificationId)) }),
      ] }) });
    }

    function DecayHints({ ui, t, hints, entries, busy, edit, status, writeDisabled }) {
      const byId = new Map(entries.map(entry => [entry.entryId, entry]));
      const grouped = new Map();
      for (const hint of hints) {
        if (!byId.has(hint.entryId)) continue;
        const reasons = grouped.get(hint.entryId) ?? [];
        if (hint.reason === "frequently_overridden") reasons.push(t("tasteDecayOverridden", { count: hint.overriddenCount }));
        if (hint.reason === "stale_unused") reasons.push(t("tasteDecayUnused", { days: hint.daysSinceUpdate }));
        if (reasons.length) grouped.set(hint.entryId, reasons);
      }
      if (!grouped.size) return null;
      return h("div", { className: "weir-taste-decay-strip", children: h(ui.Disclosure, { label: t("tasteDecayTitle", { count: grouped.size }), children: h("div", {
        className: "weir-taste-trial-list", children: [...grouped].map(([id, reasons]) => {
          const entry = byId.get(id);
          return hs("article", { className: "weir-taste-trial-item", children: [
            hs("div", { className: "weir-taste-trial-copy", children: [h("strong", { children: entry.prefer }),
              h("span", { className: "weir-ui-caption", children: reasons.join(" · ") })] }),
            hs("div", { className: "weir-ui-actions", children: [
              h(ui.Button, { disabled: busy, onClick: event => edit(event, entry), children: t("tasteEdit") }),
              h(ui.Button, { disabled: writeDisabled, onClick: () => status(entry, "disabled"), children: t("tasteDisable") }),
            ] }),
          ] }, id);
        }),
      }) }) });
    }

    function WorkspaceBindings({ ui, t, inventory, disabled, run, confirm }) {
      const prefix = react.useId();
      const groupRef = react.useRef(null);
      const [choice, setChoice] = react.useState(null);
      const [target, setTarget] = react.useState("");
      const [notice, setNotice] = react.useState(null);
      const [returnToGroup, setReturnToGroup] = react.useState(false);
      const owners = [...inventory.owners].sort((a, b) => Number(a.workspaceId !== null) - Number(b.workspaceId !== null));
      const pendingCount = owners.filter(owner => owner.workspaceId === null).length;
      const group = owners.find(owner => owner.ownerId === choice) ?? owners[0];
      const workspace = inventory.workspaces.find(item => item.workspaceId === target);
      const localName = item => workspaceLabel(item, inventory.workspaces);
      const changeGroup = value => { setChoice(value); setTarget(""); setNotice(null); };
      const changeTarget = value => { setTarget(value); setNotice(null); };
      react.useEffect(() => {
        if (!disabled && returnToGroup) { groupRef.current?.focus(); setReturnToGroup(false); }
      }, [disabled, returnToGroup]);
      if (!group) return null;
      const label = pendingCount ? t("tasteBindingPending", { count: pendingCount }) : t("tasteBindings");
      const bound = inventory.workspaces.find(item => item.workspaceId === group.workspaceId);
      const fail = reason => {
        setNotice({ error: true, key: reason?.code === "BINDING_CONFIRMATION_REQUIRED" ? "tasteBindingStale" :
          reason?.code === "WORKSPACE_NOT_FOUND" ? "tasteBindingWorkspaceMissing" : reason?.code === "OWNER_NOT_FOUND" ? "tasteBindingGroupMissing" : "tasteActionFailed" });
        if (reason?.code === "WORKSPACE_NOT_FOUND" || reason?.code === "OWNER_NOT_FOUND") setTarget("");
        setReturnToGroup(true);
      };
      const apply = event => {
        if (!workspace || workspace.workspaceId === group.workspaceId) return;
        const origin = event.currentTarget;
        const args = { ownerId: group.ownerId, workspaceId: workspace.workspaceId };
        setChoice(group.ownerId);
        setNotice(null);
        const commit = preview => run("bindWorkspace", { ...args, confirmation: preview.confirmation }, result => {
          setTarget("");
          setNotice({ key: "tasteBindingSaved", values: { group: result.owner.name, workspace: localName(result.workspace) } });
          setReturnToGroup(true);
        }, { onError: fail, refreshOnError: true });
        // Finish the read before opening the confirmation or starting another mutation.
        return run("previewWorkspaceBinding", args, undefined, { refresh: false, onError: fail, refreshOnError: true }).then(preview => {
          if (!preview) return;
          if (!preview.requiresConfirmation) return commit(preview);
          const values = { group: preview.owner.name, workspace: localName(preview.workspace) };
          const body = [t("tasteBindingMove", values),
            preview.previousWorkspace ? t("tasteBindingRelease", { workspace: localName(preview.previousWorkspace) }) : null,
            preview.displacedOwner ? t("tasteBindingDisplace", { group: preview.displacedOwner.name }) : null,
          ].filter(Boolean).join(" ");
          return confirm({ currentTarget: origin }, "tasteBindingConfirmTitle", null, "tasteBindingConfirm", () => commit(preview), { body });
        });
      };
      return h(ui.Disclosure, { label, defaultOpen: pendingCount > 0, children: hs("div", { className: "weir-taste-bindings", children: [
        h(ScopeSelect, { ui, id: `${prefix}-group`, label: t("tasteBindingGroup"), className: "weir-taste-filter-select weir-taste-scope-field",
          controlRef: groupRef, disabled, value: group.ownerId, change: changeGroup, options: owners.map(owner => ({ key: owner.ownerId, name: t("tasteBindingGroupCount", {
            name: owner.workspaceId === null ? t("tasteScopePending", { name: owner.name }) : owner.name, count: owner.entryCount,
          }) })) }, "group"),
        h("span", { className: "weir-ui-caption", children: bound ? t("tasteBindingCurrent", { workspace: bound.title }) : t("tasteBindingPendingHint") }, "current"),
        h(ScopeSelect, { ui, id: `${prefix}-target`, label: t("tasteBindingTarget"), className: "weir-taste-filter-select weir-taste-scope-field",
          disabled: disabled || !inventory.workspaces.length, value: workspace?.workspaceId ?? "", change: changeTarget,
          options: [{ key: "", name: t("tasteBindingChoose") }, ...inventory.workspaces.map(item => ({ key: item.workspaceId, name: localName(item) }))],
          hint: inventory.workspaces.length ? undefined : t("tasteScopeWorkspaceHint"),
        }, "target"),
        h("div", { className: "weir-ui-actions", children: h(ui.Button, { disabled: disabled || !workspace || workspace.workspaceId === group.workspaceId,
          onClick: apply, children: t("tasteBindingAction") }) }, "apply"),
        notice?.error ? h(ui.ErrorState, { children: t(notice.key) }, "error") :
          notice ? h("div", { role: "status", className: "weir-ui-caption", children: t(notice.key, notice.values) }, "notice") : null,
      ] }) });
    }
    function DataSync({ ui, model, t, disabled, run, legacy, openLegacy, origin, close, closeRef, returnFocusFallback, confirming, inventory, confirm }) {
      const id = react.useId();
      const [openImport, setOpenImport] = react.useState(false);
      const [jsonl, setJsonl] = react.useState("");
      const [fileName, setFileName] = react.useState("");
      const [feedback, setFeedback] = react.useState(null);
      const [preview, setPreview] = react.useState(null);
      const [reading, setReading] = react.useState(false);
      const fileGeneration = react.useRef(0);
      const report = (key, values = {}) => setFeedback({ key, values });
      const fail = reason => setFeedback({ error: true, key: ({
        INVALID_SYNC_OPS: "tasteSyncInvalid", EXPORT_TOO_LARGE: "tasteSyncExportTooLarge", EXPORT_WRITE_FAILED: "tasteSyncWriteFailed",
      })[reason?.code] ?? "tasteActionFailed" });
      const readFile = async event => {
        const input = event.currentTarget;
        const file = input.files?.[0];
        if (!file) return;
        input.value = ""; // Allow selecting the same file again.
        setFileName(file.name);
        const generation = ++fileGeneration.current;
        setJsonl("");
        setFeedback(null);
        if (file.size > model.SYNC_MAX_BYTES) {
          setReading(false);
          setFeedback({ error: true, key: "tasteSyncTooLarge" });
          return;
        }
        setReading(true);
        try {
          const text = await file.text();
          if (fileGeneration.current === generation) setJsonl(text);
        } catch {
          if (fileGeneration.current === generation) setFeedback({ error: true, key: "tasteSyncFileFailed" });
        } finally {
          if (fileGeneration.current === generation) setReading(false);
        }
      };
      const submit = event => {
        event.preventDefault();
        if (disabled || reading || !jsonl.trim()) return;
        setFeedback(null);
        return run("importSyncOps", { jsonl }, result => {
          setJsonl("");
          setFileName("");
          setOpenImport(false);
          setPreview(null);
          report("tasteSyncImported", result);
        }, { onError: fail });
      };
      return h(ui.ModalFrame, { className: "weir-ui-overlay weir-ui-dialog weir-taste-sync-dialog",
        "aria-labelledby": `${id}-title`, "aria-describedby": `${id}-description`, tabIndex: -1,
        pending: disabled, onRequestClose: close, closeOnBackdrop: true, initialFocus: closeRef, returnFocus: origin, returnFocusFallback,
        openErrorLabel: t("tasteDialogFailed"), dismissLabel: t("tasteClose"), children: [
          hs("header", { className: "weir-taste-sync-header", children: [
            hs("div", { children: [h("h2", { id: `${id}-title`, children: t("tasteSyncDialogTitle") }),
              h("p", { id: `${id}-description`, children: t("tasteSyncDialogDesc") })] }),
            h(ui.Button, { buttonRef: closeRef, variant: "ghost", disabled, "aria-label": t("tasteClose"), onClick: close, children: icon(ui, "close", 16) }),
          ] }, "heading"),
          h("div", { className: "weir-taste-sync-cards", children: model.SYNC_EXPORTS.map(item => h("button", {
            type: "button", className: "weir-taste-sync-card-btn", disabled, "data-action": item.action, onClick: () => {
              setFeedback(null);
              setPreview(null);
              return run(item.method, {}, result => {
                const content = result[item.field];
                model.downloadTasteExport(result.fileName, content, item.mime);
                setPreview({ content });
                report(item.summary, { ...result.counts, fileName: result.fileName, entryCount: result.entryCount, opCount: result.opCount });
              }, { refresh: false, onError: fail });
            }, children: iconText(ui, "download", t(item.label)) }, item.action)) }, "exports"),
          h("div", { className: "weir-ui-actions", children: h(ui.Button, { disabled, "data-action": "open-import-ops", "aria-expanded": openImport,
            "aria-controls": openImport ? `${id}-import` : undefined,
            onClick: () => { setOpenImport(!openImport); setFeedback(null); }, children: iconText(ui, "upload", t("tasteSyncOpenImport")) }) }, "import-toggle"),
          openImport ? hs("form", { id: `${id}-import`, className: "weir-taste-sync-form", onSubmit: submit, children: [
            hs("div", { className: "weir-taste-sync-file", children: [
              h("input", { type: "file", accept: ".jsonl,.txt,application/x-ndjson", disabled,
                "aria-describedby": `${id}-file-status`, onChange: readFile }),
              h("span", { id: `${id}-file-status`, className: "weir-ui-caption", role: "status", children: fileName || t("tasteSyncFile") }),
            ] }),
            h(ui.Field, { id: `${id}-jsonl`, label: t("tasteSyncPaste"), children: h("textarea", {
              id: `${id}-jsonl`, rows: 5, value: jsonl, disabled, spellCheck: false, onChange: event => {
                fileGeneration.current++;
                setReading(false);
                setJsonl(event.target.value);
                setFeedback(null);
              },
            }) }),
            h("div", { className: "weir-ui-actions", children: h(ui.Button, { type: "submit", variant: confirming ? "secondary" : "primary", "data-action": "import-ops",
              disabled: disabled || reading || !jsonl.trim(), children: t("tasteSyncSubmit") }) }),
          ] }) : null,
          h("div", { role: "status", className: "weir-ui-caption", children: feedback && !feedback.error ? t(feedback.key, feedback.values) : null }),
          feedback?.error ? h(ui.ErrorState, { children: t(feedback.key) }) : null,
          preview ? h(ui.Disclosure, { label: t("tasteSyncPreview"), children: h(MarkdownSnippet, { ui, t, snippet: preview.content ?? "", copyLabel: "tasteSyncCopy" }) }, "preview") : null,
          h(WorkspaceBindings, { ui, t, inventory, disabled, run, confirm }, "bindings"),
          legacy?.count > 0 ? h(ui.Notice, { children: hs("div", { className: "weir-taste-banner", children: [
            h("span", { children: t("tasteLegacyBannerBody", { count: legacy.count }) }),
            h("div", { className: "weir-ui-actions", children: h(ui.Button, { disabled, onClick: openLegacy(fail), children: t("tasteLegacyImportButton") }) }),
          ] }) }, "legacy") : legacy ? h(ui.Notice, { children: t("tasteLegacyResult", legacy) }, "legacy-result") : null,
        ],
      });
    }
    function TastePage({ ui, model, t, connection, getSessionId, consumeOpenEntry, publishPendingCount, refreshPending, subscribePendingChanges }) {
      const visual = useVisualPage();
      const sessionId = getSessionId?.() || undefined;
      const rpc = react.useCallback((method, args, signal) => model.tasteRpc(connection, method, args, signal), [connection, model]);
      const [tab, setTab] = react.useState("active");
      const [filter, setFilter] = react.useState(NO_FILTER);
      const [selectedId, selectId] = react.useState(null);
      const [editor, setEditor] = react.useState(null);
      const [legacy, setLegacy] = react.useState(null);
      const [dialog, setDialog] = react.useState(null);
      const [sync, setSync] = react.useState(null);
      const [correctId, setCorrectId] = react.useState(null);
      const [announcement, announce] = react.useState("");
      const [busy, setBusy] = react.useState(false);
      const [actionError, setActionError] = react.useState(null);
      const [resource, setResource] = react.useState({ loading: true });
      const requestRef = react.useRef(null);
      const busyRef = react.useRef(false);
      const newRef = react.useRef(null);
      const backRef = react.useRef(null);
      const searchRef = react.useRef(null);
      const syncRef = react.useRef(null);
      const syncCloseRef = react.useRef(null);
      const detailRef = react.useRef(null);
      const fieldRef = react.useRef(null);
      const scopeRef = react.useRef(null);
      const originRef = react.useRef(null);
      const [focus, setFocus] = react.useState(null);
      const publishRef = react.useRef(publishPendingCount);
      publishRef.current = publishPendingCount;

      const load = react.useCallback(async () => {
        requestRef.current?.abort();
        const request = new AbortController();
        requestRef.current = request;
        const scope = sessionId ? { sessionId } : {};
        setResource(current => current.sessionId === sessionId && current.data ? current : { sessionId, loading: true });
        try {
          const [overview, inventory, entries, suppressions, docSuggestions, notifications, history] = await Promise.all([
            rpc("overview", scope, request.signal), rpc("listWorkspaces", scope, request.signal),
            rpc("listEntries", {}, request.signal), rpc("listSuppressions", {}, request.signal),
            rpc("listDocSuggestions", {}, request.signal), rpc("listNotifications", { unacknowledgedOnly: true }, request.signal),
            rpc("autoAnswerHistory", { limit: 100 }, request.signal).catch(() => []),
          ]);
          if (request.signal.aborted) return;
          if (!overview?.counts || !inventory?.defaultTarget || ![inventory.workspaces, inventory.owners, entries, suppressions, docSuggestions, notifications].every(Array.isArray)) throw new Error("Invalid Taste inventory");
          setResource({ sessionId, data: { overview, inventory, entries, suppressions, docSuggestions, notifications, history: list(history) } });
          publishRef.current?.(model.badgeCountOf(overview), sessionId, notifications, overview.storeVersion);
        } catch {
          if (!request.signal.aborted) setResource(current => ({ ...current, loading: false, failed: true }));
        }
      }, [sessionId, rpc, model]);
      react.useEffect(() => {
        load();
        return () => requestRef.current?.abort();
      }, [load]);
      react.useEffect(() => subscribePendingChanges?.(() => { if (!busyRef.current) load(); }), [subscribePendingChanges, load]);
      react.useEffect(() => {
        const request = new AbortController();
        rpc("inspectLegacyDecision", {}, request.signal).then(value => {
          if (!request.signal.aborted && value?.ok === true && value.count > 0) setLegacy({ count: value.count });
        }, () => { /* The optional legacy store may not exist. */ });
        return () => request.abort();
      }, [rpc]);
      react.useEffect(() => {
        if (!focus || busy) return;
        const targets = focus === "editor" ? [fieldRef.current] : focus === "scope" ? [scopeRef.current] : focus === "detail" ? [detailRef.current, backRef.current, searchRef.current, newRef.current] :
          focus === "search" ? [searchRef.current, newRef.current] : [originRef.current, searchRef.current, newRef.current];
        targets.find(node => node?.isConnected && !node.disabled && node.getClientRects?.().length)?.focus?.();
        setFocus(null);
      }, [focus, busy]);
      react.useEffect(() => {
        const targetId = consumeOpenEntry?.();
        if (!targetId) return;
        setTab("active");
        setFilter(NO_FILTER);
        setEditor(null);
        selectId(targetId);
      }, [consumeOpenEntry]);

      const data = resource.sessionId === sessionId ? resource.data : null;
      const entries = data?.entries ?? [];
      const suppressions = data?.suppressions ?? [];
      const docSuggestions = data?.docSuggestions ?? [];
      const history = data?.history ?? [];
      const workspace = data?.overview.workspace;
      const inventory = data?.inventory ?? { workspaces: [], owners: [], defaultTarget: { scope: "global" } };
      const scopeLabel = ownerId => scopeLabelOf(ownerId, inventory, t);
      const ownerName = ownerId => inventory.owners.find(owner => owner.ownerId === ownerId)?.name;
      const workspaceOptions = inventory.workspaces.map(item => ({ key: workspaceKey(item.workspaceId), name: workspaceLabel(item, inventory.workspaces), item }));
      const globalOption = { key: "global", name: t("tasteScopeGlobal") };
      const scopes = [{ key: "all", name: t("tasteFilterScopeAll") }, globalOption, ...workspaceOptions,
        ...inventory.owners.filter(owner => owner.workspaceId === null).map(owner => ({ key: pendingKey(owner.ownerId), name: scopeLabel(owner.ownerId), owner }))];
      const selectedScope = scopes.find(option => option.key === filter.scope);
      if (!selectedScope) scopes.push({ key: filter.scope, name: t("tasteScopeMissing") });
      const filterArgs = { ...filter, ownerId: filter.scope === "all" ? undefined : filter.scope === "global" ? null :
        selectedScope?.item?.ownerId ?? selectedScope?.owner?.ownerId ?? "" };
      const active = model.filterEntries(entries, { tab: "active" });
      const matching = model.filterEntries(active, { ...filterArgs, tab: "active" });
      const pending = model.filterEntries(entries, { tab: "pending" });
      const inactive = model.filterEntries(entries, { tab: "inactive" });
      const counts = {
        active: active.length,
        pending: docSuggestions.length + pending.reduce((sum, entry) => sum + Number(entry.status === "candidate") + (entry.userLocked ? list(entry.pendingSuggestions).length : 0), 0),
        inactive: inactive.length + suppressions.length,
        history: history.length,
      };
      const selected = matching.find(entry => entry.entryId === selectedId);
      const historyEditing = tab === "history" && history.some(item => item.caseId === correctId && item.state === "applied" && item.feedbackState !== "corrected");
      const modalOpen = Boolean(sync || dialog);
      const decay = new Set(list(data?.overview.decayHints).map(hint => hint.entryId));
      const editorIsCurrent = editor?.sessionId === sessionId && editor != null;
      const confirm = (event, title, bodyKey, label, run, { values, danger = false, body } = {}) => {
        setDialog({ title, body: body ?? t(bodyKey, values), label, run, danger, origin: event.currentTarget });
      };
      const switchTarget = (event, next) => {
        if (busyRef.current) return;
        const dirty = editorIsCurrent && JSON.stringify(editor.draft) !== JSON.stringify(editor.initial);
        if (dirty) confirm(event, "tasteUnsavedTitle", "tasteUnsavedBody", "tasteUnsavedConfirm", next, { danger: true });
        else next();
      };
      const chooseTab = (event, next) => {
        if (tab === next) return;
        switchTarget(event, () => { setEditor(null); selectId(null); setCorrectId(null); setTab(next); });
      };
      const select = (event, entry, resetFilter = false) => {
        const origin = event.currentTarget;
        switchTarget(event, () => {
          originRef.current = origin;
          if (resetFilter && !matching.some(item => item.entryId === entry.entryId)) setFilter(NO_FILTER);
          setEditor(null);
          selectId(entry.entryId);
          setFocus("detail");
        });
      };
      const jumpToEntry = (entryId) => {
        if (!entryId || busyRef.current) return;
        const next = inactive.some(entry => entry.entryId === entryId) ? "inactive" : "active";
        setCorrectId(null);
        setTab(next);
        setFilter(NO_FILTER);
        setEditor(null);
        selectId(entryId);
        setFocus("detail");
      };
      const edit = (event, entry, mode = "edit") => {
        const origin = event.currentTarget;
        switchTarget(event, () => {
          if (!editorIsCurrent) originRef.current = origin;
          const { defaultTarget } = inventory;
          const initial = { ...draftOf(entry), scope: entry ? "keep" : defaultTarget.scope === "workspace" ? workspaceKey(defaultTarget.workspaceId) : "global" };
          setEditor({ initial, draft: initial, errors: {}, entry, mode, sessionId });
          setFocus("editor");
        });
      };
      const cancel = event => switchTarget(event, () => {
        setEditor(null);
        if (tab === "active" && editor.entry && selected) setFocus("detail");
        else setFocus("origin");
      });
      const mutate = async (method, args, onSaved, afterFocus, { refresh = true, onError, refreshOnError = false } = {}) => {
        if (busyRef.current) return;
        busyRef.current = true;
        setBusy(true);
        setActionError(null);
        try {
          const result = await rpc(method, args);
          if (method === "importLegacyDecision" && result?.ok !== true) throw new Error("Legacy import unavailable");
          onSaved?.(result);
          if (refresh) { await load(); refreshPending?.(); }
          if (afterFocus) setFocus(afterFocus);
          return result;
        } catch (reason) {
          if (refreshOnError) await load();
          if (onError) await onError(reason);
          else {
            if (reason?.code === "REVISION_CONFLICT") await load();
            setActionError(reason?.code === "REVISION_CONFLICT" ? "tasteRevisionConflict" : "tasteActionFailed");
          }
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      };
      const setTier = (entry, tier) => {
        announce("");
        return mutate("setTier", { ...entryArgs(entry), tier }, result => {
          if (!model.filterEntries([result], filterArgs).length) {
            selectId(null);
            announce(t("tasteTierChangedAnnounce", { tier: t(`tasteTierShort${cap(result.tier)}`) }));
            setFocus("search");
          }
        });
      };
      const status = (entry, next) => mutate("setStatus", { ...entryArgs(entry), status: next }, () => {
        if (next === "disabled" || next === "rejected") selectId(id => id === entry.entryId ? null : id);
      });
      const reject = (event, entry, trial = false) => confirm(event, trial ? "tasteWithdrawAndSuppress" : "tasteDismissAndSuppress",
        "tasteSuppressConfirmBody", trial ? "tasteWithdrawAndSuppress" : "tasteDismissAndSuppress", () => status(entry, "rejected"), { danger: true });
      const remove = (event, entry) => confirm(event, "tasteDeleteConfirmTitle", "tasteDeleteConfirmBody", "tasteDeleteConfirmAction",
        () => mutate("deleteEntry", { entryId: entry.entryId, hard: true }, () => selectId(id => id === entry.entryId ? null : id)), { danger: true });
      const change = patch => setEditor(current => ({ ...current, draft: { ...current.draft, ...patch }, errors: { ...current.errors, ...Object.fromEntries(Object.keys(patch).map(field => [field, undefined])) } }));
      // An untouched scope isn't a target: a group can be unbound or move while the editor is open.
      const originalOption = editor?.entry && (isGlobal(editor.entry) ? globalOption :
        workspaceOptions.find(option => option.item.ownerId === editor.entry.ownerId) ?? { key: "keep", name: scopeLabel(editor.entry.ownerId) });
      const editorValue = editor?.draft.scope === "keep" ? originalOption?.key : editor?.draft.scope;
      const editorOptions = [globalOption, ...workspaceOptions];
      if (originalOption?.key === "keep") editorOptions.push(originalOption);
      if (editorValue && !editorOptions.some(option => option.key === editorValue)) editorOptions.push({ key: editorValue, name: t("tasteScopeMissing") });
      const save = () => {
        if (!editorIsCurrent || busyRef.current) return;
        const { entry, draft, mode } = editor;
        const checked = model.validateEntryDraft(draft);
        const option = workspaceOptions.find(item => item.key === draft.scope);
        const target = draft.scope === "global" ? { scope: "global" } : option ? { scope: "workspace", workspaceId: option.item.workspaceId } : undefined;
        if (!target && draft.scope !== "keep") checked.errors.scope = "workspaceUnavailable";
        if (Object.keys(checked.errors).length) { setEditor(current => ({ ...current, errors: checked.errors })); return; }
        const handleError = async reason => {
          if (reason?.code === "WORKSPACE_NOT_FOUND") {
            await load();
            setEditor(current => ({ ...current, errors: { ...current.errors, scope: "workspaceUnavailable" } }));
            setFocus("scope");
          } else {
            if (reason?.code === "REVISION_CONFLICT") await load();
            setActionError(reason?.code === "REVISION_CONFLICT" ? "tasteRevisionConflict" : "tasteActionFailed");
          }
        };
        return mutate(entry ? "updateEntry" : "createEntry", entry ? {
          ...entryArgs(entry), patch: checked.payload, ...(target ? { target } : {}), ...(mode === "adopt" ? { adopt: true } : {}),
        } : { entry: checked.payload, target }, result => {
          setTab("active");
          setEditor(null);
          selectId(result.entryId);
          if (!model.filterEntries([result], filterArgs).length) setFilter(NO_FILTER);
        }, "detail", { onError: handleError });
      };
      const pageId = react.useId();
      const resetFilters = () => { setFilter(NO_FILTER); setFocus("search"); };
      const editorPane = editorIsCurrent ? h(Editor, { ui, model, t, editor, busy, modalOpen, fieldRef, scopeRef, change, save, cancel,
        scopes: editorOptions, scopeValue: editorValue, setScope: value => change({ scope: value === originalOption?.key ? "keep" : value }),
      }) : null;
      const actions = { ui, model, t, busy, edit, status, reject, remove, mutate, scopeLabel, ownerName };
      const summary = workspace ? t("tastePageSummaryWorkspace", { name: workspace.title }) : t(sessionId ? "tastePageSummaryGlobal" : "tastePageSummaryAll");
      const trials = active.filter(entry => entry.status === "trial");
      const openSync = event => setSync({ origin: event.currentTarget });
      const openLegacy = callback => event => confirm(event, "tasteLegacyConfirmTitle", "tasteLegacyConfirmBody", "tasteLegacyConfirmAction",
        () => mutate("importLegacyDecision", {}, result => setLegacy({ imported: result.imported, skipped: result.skipped }), undefined, { onError: callback }));
      const listEmpty = () => active.length && model.hasActiveFilter(filter) ? hs("div", { className: "weir-taste-empty-box", children: [
        h("span", { children: t("tasteEmptyActive") }),
        h(ui.Button, { onClick: resetFilters, disabled: busy || editorIsCurrent, children: t("tasteClearFilters") }),
      ] }) : h(ui.EmptyState, { children: t("tasteEmptyNoEntries") });

      return hs("main", { className: "weir-ui-page weir-taste-page", "data-page": PAGE_ID,
        "data-visual-viewport": visual?.compact ? "compact" : undefined, style: visual?.style, children: [
          h(ui.WeirStyles, {}, "styles"),
          hs("div", { className: "weir-ui-page-inner", children: [
            h(ui.PageHeader, { title: t("tastePageTitle"), description: hs("span", { className: "weir-taste-header-meta", title: summary, children: [
              icon(ui, workspace ? "folder" : "globe"), h("span", { children: summary }),
            ] }), actions: [
              h(ui.Button, { buttonRef: syncRef, size: "md", disabled: busy || !data, "aria-haspopup": "dialog", onClick: openSync,
                children: iconText(ui, "sync", t("tasteSyncButton")) }, "sync"),
              h(ui.Button, { buttonRef: newRef, variant: editorIsCurrent || historyEditing || modalOpen ? "secondary" : "primary", size: "md",
                disabled: busy || !data, onClick: event => edit(event, null), children: t("tasteNewPreference") }, "new"),
            ] }, "header"),
            hs("div", { className: "weir-taste-nav-bar", children: [
              h("nav", { className: "weir-ui-primary-nav", "aria-label": t("tastePageTitle"), children: TABS.map(view => hs(ui.Button, {
                variant: "ghost", "aria-pressed": view === tab, onClick: event => chooseTab(event, view), disabled: busy, children: [
                  t(`tasteTab${cap(view)}`), data ? h("span", { className: "weir-taste-count-pill", "data-tone": view === "pending" && counts[view] > 0 ? "warn" : undefined, children: counts[view] }, "count") : null,
                ],
              }, view)) }, "tabs"),
              active.length ? h(Capacity, { ui, model, t, hotCard: data?.overview.hotCard }, "capacity") : null,
            ] }, "nav"),
            h("div", { className: "weir-ui-sr-only", role: "status", "aria-live": "polite", children: announcement }, "announcement"),
            hs("div", { className: "weir-taste-alerts", children: [
              data ? h(CaptureNotices, { ...actions, notifications: data.notifications }, "notices") : null,
              legacy?.count > 0 ? h(ui.Notice, { children: hs("div", { className: "weir-taste-banner weir-taste-full-width", children: [
                hs("div", { className: "weir-taste-banner-row", children: [
                  h("strong", { children: t("tasteLegacyBannerTitle") }),
                  h(ui.Button, { disabled: busy || !data, onClick: openSync, children: t("tasteLegacyReviewButton") }),
                ] }),
                h("span", { children: t("tasteLegacyBannerBody", { count: legacy.count }) }),
              ] }) }, "legacy") : legacy ? h(ui.Notice, { children: t("tasteLegacyResult", legacy) }, "legacy-result") : null,
              actionError ? h(ui.ErrorState, { children: t(actionError) }, "action-error") : null,
              resource.failed && resource.sessionId === sessionId ? hs(ui.ErrorState, { children: [t("tasteLoadFailed"), " ", h(ui.Button, { disabled: busy, onClick: load, children: t("tasteRetry") })] }, "read-error") : null,
            ] }, "alerts"),
            !data && !resource.failed ? h(ui.LoadingState, { children: t("tasteLoading") }, "loading") : null,
            data ? h("div", { className: "weir-taste-canvas", "data-detail-open": tab === "active" && Boolean(selected || editorPane),
              children: tab === "active" ? [
                trials.length || decay.size ? hs("div", { className: "weir-taste-attention", children: [
                  trials.length ? h(TrialNotice, { ...actions, trials, select: (event, entry) => select(event, entry, true), writeDisabled: busy || editorIsCurrent }, "trial") : null,
                  decay.size ? h(DecayHints, { ...actions, hints: data.overview.decayHints, entries: active, writeDisabled: busy || editorIsCurrent }, "decay") : null,
                ] }, "attention") : null,
                h(FilterBar, { ui, model, t, filter, onChange: setFilter, scopes, disabled: busy || editorIsCurrent, searchRef }, "filters"),
                hs("div", { className: "weir-ui-records-layout weir-taste-layout", "data-drill-in": Boolean(selected || editorPane), children: [
                  h("div", { className: "weir-ui-record-list", children: matching.length ? matching.map(entry => h(EntryRow, {
                    ui, model, t, entry, scopeLabel, decay: decay.has(entry.entryId), selected: entry.entryId === selectedId, disabled: busy,
                    onClick: event => select(event, entry),
                  }, entry.entryId)) : listEmpty() }),
                  hs("div", { className: "weir-ui-record-detail-pane", children: [
                    h(ui.Button, { buttonRef: backRef, variant: "ghost", className: "weir-ui-record-back", disabled: busy, onClick: event => switchTarget(event, () => { setEditor(null); selectId(null); setFocus("origin"); }), children: t("tasteBackToList") }, "back"),
                    editorPane ?? (selected ? h(ActiveDetail, { ...actions, entry: selected, rpc, confirm, titleRef: detailRef, onTier: setTier }, selected.entryId) : h(ui.EmptyState, { children: t("tasteSelectPrompt") })),
                  ] }),
                ] }, "records"),
              ] : editorPane ? h("div", { className: "weir-taste-view-scroll", children: editorPane }) :
                tab === "pending" ? h(PendingView, { ...actions, entries: pending, docSuggestions, rpc }, "pending") :
                  tab === "inactive" ? h(InactiveView, { ...actions, entries: inactive, suppressions, selectedId, detailRef }, "inactive") :
                    h(HistoryView, { ...actions, history, sessionId, jumpToEntry, correctId, setCorrectId, modalOpen, entries: new Map(entries.map(entry => [entry.entryId, entry])) }, "history"),
            }, "canvas") : null,
            sync ? h(DataSync, { ui, model, t, disabled: busy, legacy, openLegacy, origin: sync.origin, close: () => setSync(null),
              inventory, confirm,
              closeRef: syncCloseRef, returnFocusFallback: () => syncRef.current, confirming: Boolean(dialog),
              run: (method, args, done, options) => mutate(method, args, done, undefined, options) }, "data-sync") : null,
            dialog ? h(ui.ConfirmDialog, {
              id: `${pageId}-confirm`, title: t(dialog.title), body: dialog.body, confirmLabel: t(dialog.label), cancelLabel: t("tasteCancel"),
              danger: dialog.danger, returnFocus: dialog.origin, returnFocusFallback: () => syncCloseRef.current ?? searchRef.current ?? newRef.current, openErrorLabel: t("tasteDialogFailed"), dismissLabel: t("tasteCancel"),
              onCancel: () => setDialog(null), onConfirm: () => { setDialog(null); return dialog.run(); },
            }, "dialog") : null,
          ] }, "page"),
        ],
      });
    }

    return { PAGE_ID, TastePage };
  },
});
