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

    const compactSize = (width, height) => width <= 760 || height <= 520;

    function visualPageOf(view) {
      const viewport = view?.visualViewport;
      if (!viewport || !Number.isFinite(viewport.scale) || viewport.scale <= 1) return null;
      const { width, height, offsetLeft, offsetTop } = viewport;
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
      return {
        compact: compactSize(width, height),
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

    function inventoryIndex(inventory, t) {
      const names = new Map(inventory.owners.map(owner => [owner.ownerId, owner.name]));
      const labels = new Map(inventory.owners.map(owner => [owner.ownerId, t("tasteScopePending", { name: owner.name })]));
      const workspaceOptions = inventory.workspaces.map(item => {
        const name = workspaceLabel(item, inventory.workspaces);
        if (item.ownerId) labels.set(item.ownerId, inventory.defaultTarget.workspaceId === item.workspaceId ? t("tasteCurrentScope", { name }) : name);
        return { key: workspaceKey(item.workspaceId), name, item };
      });
      const scopeLabel = id => id === null ? t("tasteScopeGlobal") : labels.get(id) ?? t("tasteScopeWorkspace");
      return { scopeLabel, ownerName: id => names.get(id), workspaceOptions };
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

    function EntryMeta({ ui, t, entry, scopeLabel }) {
      return hs("div", { className: "weir-taste-detail-meta weir-ui-caption", children: [
        h("span", { children: scopeLabel(entry.ownerId) }),
        h("span", { children: list(entry.categories).map(cat => t(`tasteCat${cap(cat)}`)).join(" · ") }),
        entry.userLocked ? h("span", { children: iconText(ui, "lock", t("tasteLockedBadge")) }) : null,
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
      return h("ul", { className: "weir-taste-text-list", children: items.map((item, index) => h("li", { children: item }, index)) });
    }

    function SourceExcerpts({ ui, t, entryId, revision, rpc, heading = false }) {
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
        heading ? h("h3", { className: "weir-taste-sources-title", children: t("tasteEntrySources") }) : null,
        result === null ? h("span", { className: "weir-ui-caption", children: t("tasteSourcesLoading") }) :
          result === false ? hs("div", { className: "weir-ui-actions", children: [t("tasteSourcesFailed"), h(ui.Button, { onClick: () => retry(n => n + 1), children: t("tasteRetry") })] }) :
          excerpts.length ? excerpts.map((text, index) => h("blockquote", { children: text }, index)) : h("span", { className: "weir-ui-caption", children: t("tasteNoSources") }),
      ] });
    }

    function FilterBar({ ui, model, t, filter, onChange, scopes, disabled, searchRef, tab, count, total, trials, trialCount }) {
      const active = tab === "active";
      const filtered = model.hasActiveFilter(filter);
      const [more, setMore] = react.useState(false);
      const moreId = react.useId();
      const set = (field, value) => onChange({ ...filter, [field]: value });
      const select = (field, label, options) => h("select", {
        className: "weir-taste-filter-select", "aria-label": t(label), value: filter[field], disabled,
        onChange: event => set(field, event.target.value),
        children: options.map(([key, text]) => h("option", { value: key, children: text }, key)),
      }, field);
      return hs("div", { className: "weir-taste-toolbar", role: "group", "aria-label": t("tasteFilterMore"), children: [
        hs("div", { className: "weir-taste-search-wrap", children: [
          h("span", { className: "weir-taste-search-icon", children: icon(ui, "search") }, "icon"),
          h("input", { ref: searchRef, type: "search", className: "weir-taste-search-input", value: filter.query, disabled,
            "aria-label": t("tasteFilterSearch"), placeholder: t(active ? "tasteFilterSearchPlaceholder" : `tasteSearch${cap(tab)}`), onChange: event => set("query", event.target.value) }, "input"),
          filter.query ? h(ui.Button, { variant: "ghost", className: "weir-taste-search-clear", disabled, "aria-label": t("tasteSearchClear"),
            onClick: () => { set("query", ""); searchRef.current?.focus(); }, children: icon(ui, "close") }, "clear") : null,
        ] }, "search"),
        active ? h(ScopeSelect, { label: t("tasteFilterScope"), className: "weir-taste-filter-select weir-taste-scope-filter", value: filter.scope, options: scopes, disabled, change: scope => set("scope", scope) }, "scope") : null,
        active ? h(ui.Button, { variant: "ghost", disabled, "aria-expanded": more, "aria-controls": moreId,
          onClick: () => setMore(!more), children: iconText(ui, "filter", t("tasteFilterMore")) }, "more") : null,
        hs("div", { id: moreId, className: "weir-taste-filter-options", hidden: !active || !more, children: [
          select("category", "tasteFilterCategory", [["all", t("tasteFilterCategoryAll")], ...model.TASTE_CATEGORIES.map(cat => [cat, t(`tasteCat${cap(cat)}`)])]),
          select("tier", "tasteFilterTier", [["all", t("tasteFilterTierAll")], ...tierOptions(t).map(option => [option.value, option.label])]),
        ] }, "advanced"),
        active && (trials || filter.trialsOnly) ? h(ui.Button, { variant: "ghost", disabled, "data-taste-action": "trials",
          "aria-pressed": Boolean(filter.trialsOnly), onClick: () => { set("trialsOnly", !filter.trialsOnly); if (!trials) searchRef.current?.focus(); },
          children: t("tasteTrialsOnly", { count: trialCount }) }, "trials") : null,
        active && !more ? ["category", "tier"].map(field => {
          if (filter[field] === "all") return null;
          const value = t(`taste${field === "category" ? "Cat" : "TierShort"}${cap(filter[field])}`);
          return h(ui.Button, { disabled, "aria-label": t("tasteRemoveFilter", { value }), onClick: () => {
            set(field, "all"); searchRef.current?.focus();
          }, children: iconText(ui, "close", value) }, field);
        }) : null,
        tab === "history" ? h("span", { className: "weir-ui-caption", children: t("tasteLoadedHistory", { count: total }) }) : null,
        filtered ? h("span", { className: "weir-ui-caption", role: "status", children: t("tasteMatches", { count }) }) : null,
        filtered && count ? h(ui.Button, { variant: "ghost", disabled, onClick: () => { onChange(NO_FILTER); searchRef.current?.focus(); }, children: t("tasteClearFilters") }, "reset") : null,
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
          id, ref: field === "prefer" ? fieldRef : undefined, rows: 2, required: true, maxLength: max, disabled: busy,
          "aria-invalid": Boolean(errors[field]), value: draft[field], onChange: event => change({ [field]: event.target.value }),
        }) }, field);
      };
      const [advanced, setAdvanced] = react.useState(false);
      const form = react.useRef(null);
      react.useEffect(() => {
        if (!busy && Object.values(errors).some(Boolean)) form.current?.querySelector?.('[aria-invalid="true"]')?.focus();
      }, [editor.validation, busy]);
      const settings = [...draft.categories.map(cat => t(`tasteCat${cap(cat)}`)), t(`tasteTierShort${cap(draft.tier)}`)].join(" · ");
      return hs("form", { className: "weir-taste-editor", ref: form, noValidate: true,
        onSubmit: event => { event.preventDefault(); return save(); }, children: [
          h("div", { className: "weir-ui-card-header", children: h("h2", { children: t(entry ? "tasteEditHeading" : "tasteCreateHeading") }) }, "heading"),
          hs("div", { className: "weir-taste-field-group", children: [tupleField("prefer"), tupleField("when")] }),
          hs("div", { className: "weir-taste-field-group", children: [tupleField("over"), tupleField("because")] }),
          hs("fieldset", { className: "weir-ui-question weir-ui-scope-editor", children: [
            draft.exceptions.length ? h("legend", { children: t("tasteFieldExceptions") }) : null,
            fieldError("exceptions"),
            hs("div", { className: "weir-ui-scope-list", children: [
              ...draft.exceptions.map((exception, index) => hs("div", { className: "weir-ui-scope-row", children: [
                h("input", {
                  "aria-invalid": Boolean(errors.exceptions), value: exception, maxLength: 400, disabled: busy, "aria-label": t("tasteExceptionNumber", { number: index + 1 }),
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
          h(ui.Button, { variant: "ghost", "data-taste-action": "settings", "aria-expanded": advanced, disabled: busy,
            onClick: () => setAdvanced(!advanced), children: `${t("tasteFieldCategories")} · ${t("tasteFieldTier")} — ${settings}` }),
          advanced ? hs("div", { className: "weir-taste-field-group", children: [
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
          ] }) : null,
          hs("div", { className: "weir-ui-actions weir-taste-save", children: [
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
          snapshot ? hs("div", { children: [h("span", { className: "weir-ui-caption", children: scopeLabel(snapshot.ownerId) }), h(Reading, { t, entry: snapshot, snapshot: true })] }) : null,
          h("div", { className: "weir-ui-actions", children: h(ui.Button, {
            disabled: busy, onClick: event => confirm(event, "tasteRestoreConfirmTitle", "tasteRestoreConfirmBody", "tasteRestoreConfirmAction",
              () => mutate("rollbackEntry", { entryId: entry.entryId, targetRevision: revision }, null, { target: entry }), { values: { revision }, target: entry }),
            children: t("tasteRestoreRevision"),
          }) }),
        ] }, revision)) });
    }

    function UsageMetrics({ ui, model, t, entry }) {
      const { total, items } = model.usageMetricsOf(entry);
      if (!total) return h("span", { className: "weir-ui-caption", children: t("tasteUsageEmpty") });
      const icons = { applied: "check", recalled: "book", overridden: "warning" };
      return h(ui.Disclosure, { label: [t("tasteUsage"), ...items.filter(item => item.count).map(item => `${t(`tasteUsage${cap(item.key)}`)} ${item.count}`)].join(" · "), children:
        h("div", { className: "weir-taste-metrics", children: items.map(({ key, count, pct }) => hs("div", {
        className: "weir-taste-metric", "data-metric": key, children: [
          hs("div", { className: "weir-taste-metric-head", children: [
            h("span", { className: "weir-taste-metric-label", children: iconText(ui, icons[key], t(`tasteUsage${cap(key)}`)) }),
            h("strong", { className: "weir-taste-metric-value", children: count }),
          ] }),
          h("div", { className: "weir-taste-metric-track", "aria-hidden": true, children: h("div", { className: "weir-taste-metric-fill", style: { width: `${pct}%` } }) }),
        ],
      }, key)) }) });
    }

    function DetailDrawer({ ui, model, t, entry, rpc, confirm, busy, mutate, scopeLabel, ownerName }) {
      const [active, setActive] = react.useState(entry.status === "trial" ? "sources" : null);
      const id = react.useId();
      const sections = [
        ["sources", "book", t("tasteDrawerSources")], ["revisions", "history", t("tasteDrawerRevisions", { count: entry.revision })],
        ["doc", "copy", t("tasteDrawerDoc")],
      ];
      return hs("div", { className: "weir-taste-drawer", children: [
        h("div", { className: "weir-taste-drawer-bar", children: sections.map(([key, name, label]) => h(ui.Button, {
          variant: "ghost", "data-taste-action": key, className: "weir-taste-drawer-tab", id: `${id}-${key}`, "aria-expanded": active === key,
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

    function MoreActions({ ui, t, entry, status, remove, busy }) {
      const [open, setOpen] = react.useState(false);
      const anchorRef = react.useRef(null);
      const close = () => { setOpen(false); anchorRef.current?.focus(); };
      return hs("div", { children: [
        h(ui.Button, { buttonRef: anchorRef, variant: "ghost", disabled: busy, "data-taste-action": "more", "aria-haspopup": "menu",
          "aria-expanded": open, onClick: () => setOpen(!open), children: t("tasteMore") }),
        open ? hs(ui.Menu, { open, anchorRef, label: t("tasteMore"), onClose: close, children: [
          status ? h(ui.MenuItem, { value: "disable", onSelect: () => { close(); return status(entry, "disabled"); }, children: iconText(ui, "pause", t("tasteDisable")) }) : null,
          status ? h(ui.MenuSeparator, {}) : null,
          h(ui.MenuItem, { value: "delete", onSelect: () => { close(); remove({ currentTarget: anchorRef.current }, entry); }, children: iconText(ui, "trash", t("tasteDeletePermanent")) }),
        ] }) : null,
      ] });
    }

    function Reading({ t, entry, titleRef, snapshot = false }) {
      const exceptions = list(entry.exceptions);
      const field = (name, label, body, heading = false) => hs(heading ? (snapshot ? "p" : "h2") : "div", {
        className: heading ? "weir-taste-read-field weir-taste-context-heading" : "weir-taste-read-field",
        "data-read-field": name, ref: heading ? titleRef : undefined, tabIndex: heading && !snapshot ? -1 : undefined,
        children: [h("span", { className: "weir-taste-read-label", children: t(label) }), body],
      });
      return hs("div", { className: "weir-taste-reading", "data-snapshot": snapshot, children: [
        field("when", "tasteFieldWhen", h("span", { children: entry.when }), true),
        field("over", "tasteReadOver", h("p", { children: entry.over })),
        field("prefer", "tasteReadPrefer", h(snapshot ? "p" : "h3", { className: "weir-taste-prefer-heading", children: entry.prefer })),
        field("because", "tasteFieldBecause", h("p", { children: entry.because })),
        exceptions.length ? field("exceptions", "tasteFieldExceptions", h(TextList, { items: exceptions })) : null,
      ] });
    }

    function ActiveDetail(props) {
      const { ui, t, entry, busy, edit, status, reject, remove, onTier, primary, editRef } = props;
      return hs("article", { className: "weir-taste-detail-card", children: [
        hs("div", { className: "weir-taste-detail-head", children: [
          h(EntryMeta, props),
          hs("div", { className: "weir-ui-actions", children: [
            h(ui.Button, { buttonRef: editRef, disabled: busy, onClick: event => edit(event, entry), children: iconText(ui, "edit", t("tasteEdit")) }),
            h(MoreActions, { ui, t, busy, entry, status, remove }),
          ] }),
        ] }),
        h(Reading, props),
        entry.status === "trial" ? hs("div", { className: "weir-ui-actions weir-taste-trial-actions", children: [
          h("span", { className: "weir-taste-trial-mark", children: t("tasteTrialActive") }),
          h(ui.Button, { disabled: busy, variant: primary, onClick: () => status(entry, "active"), children: t("tasteKeepAndPromote") }),
          h(ui.Button, { disabled: busy, variant: "ghost", onClick: event => reject(event, entry, true), children: t("tasteWithdrawAndSuppress") }),
        ] }) : null,
        hs("div", { className: "weir-taste-detail-tier-bar", children: [
          h("span", { className: "weir-ui-caption", children: t("tasteFieldTier") }),
          h(ui.SegmentedControl, { label: t("tasteFieldTier"), value: entry.tier, options: tierOptions(t), pending: busy, onChange: tier => onTier(entry, tier) }),
        ] }),
        h(UsageMetrics, props), h(DetailDrawer, props, entry.status),
      ] });
    }

    const kindLabel = { update: "tasteUpdate", doc: "tasteDocument", candidate: "tasteStatusCandidate" };
    const fieldLabel = field => ({ ownerId: "tasteFieldScope", exceptions: "tasteSuggestionProposedExceptions" })[field] ?? `tasteField${cap(field)}`;
    function decisionText(item, t) {
      const change = item.changes?.[0];
      return change ? `${t(fieldLabel(change.field))}: ${change.text}` : t("tasteSame");
    }

    function EntryRow({ ui, model, t, item, selected, decay, busy, onClick, scopeLabel, query, onKeyDown, rowRef, edit, status, hint }) {
      const { entry, kind } = item;
      const category = entry?.categories?.[0] ?? "general";
      const summary = kind === "update" ? { title: decisionText(item, t), text: item.title } :
        kind === "doc" ? { title: item.title, text: item.doc.targetDoc } : model.entrySummary(entry, query);
      const { context, match } = summary;
      const secondary = match ? `${t(match.field === "over" ? "tasteReadOver" : `tasteField${cap(match.field)}`)}: ${match.text}` : summary.text;
      const tabIndex = selected ? 0 : -1;
      const trial = !kind && entry.status === "trial";
      const owner = scopeLabel(item.ownerId);
      return hs("div", { className: "weir-taste-result", "data-selected": selected, "data-review-kind": kind, children: [
        hs("button", { className: "weir-taste-row", type: "button", "aria-pressed": selected, "aria-describedby": hint,
          "data-tier": entry?.tier, disabled: busy, tabIndex, onClick, ref: rowRef, onKeyDown, children: [
            hs("span", { className: "weir-taste-row-body", children: [
              kind && kind !== "candidate" ? h("span", { className: "weir-ui-caption", children: t(kindLabel[kind]) }) : null,
              context ? h("span", { className: "weir-taste-row-context weir-ui-truncate", title: context, children: context }) : null,
              hs("span", { className: "weir-taste-row-top", children: [
                h("span", { className: "weir-taste-icon-badge", role: kind === "doc" ? undefined : "img", "aria-label": kind === "doc" ? undefined : t(`tasteCat${cap(category)}`), children: icon(ui, kind === "doc" ? "book" : model.categoryIconOf(category), 16) }),
                h("strong", { className: "weir-taste-row-title weir-ui-clamp-2", children: summary.title }),
                !kind && entry.tier !== "auto" ? h("span", { role: "img", className: "weir-taste-row-icons", "aria-label": t(`tasteTierShort${cap(entry.tier)}`), children: icon(ui, entry.tier === "hot" ? "pin" : "book") }) : null,
                decay ? h("span", { className: "weir-taste-decay-dot", title: t("tasteDecayBadge"), role: "img", "aria-label": t("tasteDecayBadge") }) : null,
              ] }),
              secondary ? h("span", { className: "weir-ui-caption weir-ui-truncate", title: secondary, children: secondary }) : null,
              hs("span", { className: "weir-taste-row-when", children: [
                kind === "candidate" ? h("span", { children: t(kindLabel[kind]) }) : null,
                trial ? h("span", { className: "weir-taste-trial-mark", children: t("tasteStatusTrial") }) : null,
                h("span", { className: "weir-ui-truncate", title: owner, children: owner }),
              ] }),
            ] }),
          ] }),
        kind ? null : hs("div", { className: "weir-ui-actions", children: [
          trial ? h(ui.Button, { tabIndex, variant: "ghost", disabled: busy, "data-taste-action": "keep", title: t("tasteKeepAndPromote"),
            "aria-label": t("tasteKeepAndPromote"), onClick: () => status(entry, "active"), children: icon(ui, "check", 16) }) : null,
          h(ui.Button, { tabIndex, variant: "ghost", disabled: busy, title: t("tasteEdit"), "data-taste-action": "edit-row",
            "aria-label": t("tasteEditRow", { title: entry.prefer }), onClick: event => edit(event, entry, "row"), children: icon(ui, "edit", 16) }),
        ] }),
      ] });
    }

    function PendingDetail(props) {
      const { ui, t, item, rpc, busy, edit, status, reject, mutate, scopeLabel, titleRef, primary, editRef } = props;
      const { kind, entry, doc, suggestion, changes } = item;
      const args = suggestion && { entryId: entry.entryId, suggestionId: suggestion.suggestionId };
      return hs("article", { className: "weir-taste-detail-card", "data-review": kind, children: [
        h("span", { className: "weir-ui-caption", children: [t(kindLabel[kind]), scopeLabel(item.ownerId),
          doc ? doc.targetDoc : kind === "candidate" ? t("tasteNotActive") : t("tasteNotMerged", { status: t(`tasteStatus${cap(entry.status)}`) })].join(" · ") }),
        kind === "candidate" ? h(Reading, { entry, titleRef, t }) : h("h2", { className: "weir-taste-prefer-heading", ref: titleRef, tabIndex: -1, children: item.title }),
        doc ? h(MarkdownSnippet, { ui, t, snippet: doc.content, copyLabel: "tasteDocCopy" }) : null,
        changes ? changes.length ? h("dl", { className: "weir-taste-tuple", children: changes.map(change => hs("div", { className: "weir-taste-tuple-row", children: [
          h("dt", { children: t(fieldLabel(change.field)) }),
          hs("dd", { className: "weir-taste-change", children: [change.original ? h("del", { children: change.original }) : null, h("ins", { children: change.text })] }),
        ] }, change.field)) }) : h("p", { children: t("tasteSame") }) : null,
        entry ? h(SourceExcerpts, { ui, t, entryId: entry.entryId, revision: entry.revision, rpc, heading: true }, item.key) : null,
        hs("div", { className: "weir-ui-actions", children: doc ? [
          h(ui.Button, { disabled: busy, variant: primary, onClick: () => mutate("dismissDocSuggestion", { suggestionId: doc.suggestionId }), children: t("tasteDocMarkHandled") }),
        ] : suggestion ? [
          h(ui.Button, { disabled: busy, variant: primary, onClick: () => mutate("acceptSuggestion", args), children: t("tasteMergeSuggestion") }),
          h(ui.Button, { disabled: busy, onClick: () => mutate("dismissSuggestion", args), children: t("tasteIgnoreSuggestion") }),
        ] : [
          h(ui.Button, { disabled: busy, variant: primary, onClick: () => status(entry, "active"), children: t("tasteAdopt") }),
          h(ui.Button, { disabled: busy, buttonRef: editRef, onClick: event => edit(event, entry, "adopt"), children: t("tasteEditAndAdopt") }),
          h(ui.Button, { variant: "ghost", disabled: busy, onClick: event => reject(event, entry), children: t("tasteDismissAndSuppress") }),
        ] }),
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

    function InactiveView({ ui, t, entries, suppressions, busy, status, remove, mutate, selectedId, detailRef, scopeLabel, listRef }) {
      if (!entries.length && !suppressions.length) return h(ui.EmptyState, { children: t("tasteEmptyInactive") });
      return hs("div", { className: "weir-taste-view-scroll", ref: listRef, children: [
        entries.length ? h(ui.Section, { id: `${PAGE_ID}-disabled`, title: t("tasteDisabledSectionTitle"), children: entries.map(entry => h(InactiveRow, {
          ui, name: "pause", title: entry.prefer, subtitle: `${scopeLabel(entry.ownerId)} · ${entry.when}`,
          rowRef: entry.entryId === selectedId ? detailRef : undefined,
          actions: [
            h(ui.Button, { disabled: busy, onClick: () => status(entry, "active"), children: iconText(ui, "refresh", t("tasteReenable")) }, "restore"),
            h(MoreActions, { ui, t, busy, entry, remove }, "more"),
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

    function HistoryView({ ui, model, t, history, sessionId, busy, mutate, jumpToEntry, correctId, setCorrectId, notes, setNotes, modalOpen, scopeLabel, entries, listRef }) {
      const [statusNote, setStatusNote] = react.useState({});
      if (!history.length) return h(ui.EmptyState, { children: t("tasteEmptyHistory") });
      return h("div", {
        className: "weir-taste-view-scroll",
        "data-taste-history": "true", ref: listRef,
        children: history.map((item, index) => {
          const [stateKey, stateVariant] = HISTORY_STATE_KEYS[item.state] ?? ["tasteHistoryStateUnknown", "idle"];
          const feedbackMeta = HISTORY_FEEDBACK_KEYS[item.feedbackState];
          const questions = list(item.questions);
          const applied = item.state === "applied";
          const answers = list(applied ? item.finalAnswers : item.proposedAnswers);
          const single = questions.length === 1;
          const cited = list(item.citedEntries);
          const hasTrial = cited.some((entry) => entry?.status === "trial");
          const isEditing = correctId === item.caseId && item.feedbackState !== "corrected";
          const note = notes.get(item.caseId) ?? "";
          const setNote = value => setNotes(previous => {
            const next = new Map(previous);
            if (value) next.set(item.caseId, value);
            else next.delete(item.caseId);
            return next;
          });
          const created = Number.isFinite(item.createdAt) ? new Date(item.createdAt) : null;
          const timeText = created && !Number.isNaN(created.getTime()) ? created.toLocaleString() : "";
          return hs("article", {
            className: "weir-taste-history-record",
            "data-history-state": item.state,
            children: [
              hs("header", {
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
              item.rationale ? h(ui.Disclosure, { label: t("tasteCardRationale"), children: h("p", { children: item.rationale }) }, "rationale") : null,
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
              applied && (item.feedbackState !== "corrected" || statusNote[item.caseId]) ? hs("footer", {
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
                          else setCorrectId(item.caseId);
                        },
                        children: t("tasteCardCorrect"),
                      }, "open-correct") : null,
                    ],
                  }, "actions"),
                  isEditing ? hs("div", {
                    className: "weir-ui-feedback-editor",
                    children: [
                      h(ui.Field, {
                        id: `${PAGE_ID}-history-correct-${index}`,
                        label: t("tasteCardCorrectLabel"),
                        children: h("textarea", {
                          id: `${PAGE_ID}-history-correct-${index}`,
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

    function CaptureNotices({ ui, model, t, notifications, busy, mutate, locate, byId, updates }) {
      const items = notifications.filter(item => Object.hasOwn(model.NOTICE_KEYS, item.kind));
      if (!items.length) return null;
      return hs("div", { role: "status", className: "weir-taste-banner", children: [
        h("strong", { children: t("tasteNoticeTitle") }),
        h("ul", { className: "weir-taste-notice-list", children: items.map(item => hs("li", { className: "weir-taste-banner-row", children: [
          h("span", { children: t(model.NOTICE_KEYS[item.kind], { summary: item.summary }) }),
          hs("div", { className: "weir-ui-actions", children: [
            (item.kind === "locked_suggestion" ? updates.has(item.entryId) : byId.get(item.entryId)?.status === "trial") ?
              h(ui.Button, { disabled: busy, onClick: () => locate(item), children: t("tasteLocate") }) : null,
            h(ui.Button, { variant: "ghost", disabled: busy, onClick: () => mutate("ackNotification", { notificationId: item.notificationId }), children: t("tasteNoticeAck") }),
          ] }),
        ] }, item.notificationId)) }),
      ] });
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
        className: "weir-taste-decay-list", children: [...grouped].map(([id, reasons]) => {
          const entry = byId.get(id);
          return hs("article", { className: "weir-taste-decay-item", children: [
            hs("div", { className: "weir-taste-decay-copy", children: [h("strong", { children: entry.prefer }),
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
    function DataSync({ ui, model, t, busy, stale, refresh, run, legacy, openLegacy, origin, close, closeRef, returnFocusFallback, confirming, inventory, confirm, scopeNotice, legacyNotice, uncertain }) {
      const id = react.useId();
      const disabled = Boolean(busy || stale || uncertain);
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
        pending: busy, onRequestClose: close, closeOnBackdrop: true, initialFocus: closeRef, returnFocus: origin, returnFocusFallback,
        openErrorLabel: t("tasteDialogFailed"), dismissLabel: t("tasteClose"), children: [
          hs("header", { className: "weir-taste-sync-header", children: [
            hs("div", { children: [h("h2", { id: `${id}-title`, children: t("tasteSyncDialogTitle") }),
              h("p", { id: `${id}-description`, children: t("tasteSyncDialogDesc") })] }),
            h(ui.Button, { buttonRef: closeRef, variant: "ghost", disabled: busy, "aria-label": t("tasteClose"), onClick: close, children: icon(ui, "close", 16) }),
          ] }, "heading"),
          uncertain,
          stale ? hs(ui.ErrorState, { children: [t("tasteSavedRefresh"), " ", h(ui.Button, { onClick: refresh, children: t("tasteRefresh") })] }) : null,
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
          scopeNotice,
          inventory ? h(WorkspaceBindings, { ui, t, inventory, disabled, run, confirm }, "bindings") : null,
          legacyNotice,
          legacy?.count > 0 ? h(ui.Notice, { children: hs("div", { className: "weir-taste-banner", children: [
            h("span", { children: t("tasteLegacyBannerBody", { count: legacy.count }) }),
            h("div", { className: "weir-ui-actions", children: h(ui.Button, { disabled, onClick: openLegacy(fail), children: t("tasteLegacyImportButton") }) }),
          ] }) }, "legacy") : legacy ? h(ui.Notice, { children: t("tasteLegacyResult", legacy) }, "legacy-result") : null,
        ],
      });
    }
    function TastePage(props) {
      const [, setSession] = react.useState(() => props.getSessionId?.());
      react.useEffect(() => props.subscribePendingChanges?.(() => setSession(props.getSessionId?.())), [props.subscribePendingChanges, props.getSessionId]);
      const sessionId = props.getSessionId?.() || undefined;
      return h(ScopedPage, { ...props, sessionId }, sessionId ?? "");
    }

    function ScopedPage({ ui, model, t, connection, sessionId, getSessionId, consumeOpenEntry, publishPendingCount, refreshPending, subscribePendingChanges }) {
      const visual = useVisualPage();
      const lifetime = react.useRef(null);
      react.useLayoutEffect(() => {
        const controller = new AbortController();
        lifetime.current = controller;
        return () => controller.abort();
      }, []);
      const rpc = react.useCallback((method, args, signal, timeout) => model.request(connection, method, args, signal ?? lifetime.current.signal, timeout), [connection, model]);
      const [tab, setTab] = react.useState("active");
      const [filters, setFilters] = react.useState({});
      const filter = filters[tab] ?? NO_FILTER;
      const [savedFilters, setSavedFilters] = react.useState({});
      const [positions, setPositions] = react.useState({});
      const [notices, setNotices] = react.useState(false);
      const [outside, setOutside] = react.useState(null);
      const [committed, setCommitted] = react.useState(null);
      const [jump, setJump] = react.useState(null);
      const [narrow, setNarrow] = react.useState(() => globalThis.window?.ResizeObserver ? null : compactSize(globalThis.window?.innerWidth, globalThis.window?.innerHeight));
      const compact = narrow !== false || Boolean(visual?.compact);
      const pageRef = react.useRef(null);
      const rowRef = react.useRef(null);
      const editRef = react.useRef(null);
      const listRef = react.useRef(null);
      const paneRef = react.useRef(null);
      const scroll = react.useRef({});
      react.useLayoutEffect(() => {
        const page = pageRef.current;
        const Observer = globalThis.window?.ResizeObserver;
        if (!page || !Observer) return;
        const measure = () => { if (page.clientWidth) setNarrow(compactSize(page.clientWidth, page.offsetHeight || globalThis.window.innerHeight)); };
        measure();
        const observer = new Observer(measure);
        observer.observe(page);
        return () => observer.disconnect();
      }, []);
      const [editor, setEditor] = react.useState(null);
      const [legacy, setLegacy] = react.useState(null);
      const [legacyAttempt, inspect] = react.useState(0);
      const [legacyState, setLegacyState] = react.useState("loading");
      const [dialog, setDialog] = react.useState(null);
      const [sync, setSync] = react.useState(null);
      const [notes, setNotes] = react.useState(new Map());
      const [correctId, setCorrectId] = react.useState(null);
      const [announcement, announce] = react.useState("");
      const [busy, setBusy] = react.useState(false);
      const [actionError, setActionError] = react.useState(null);
      const [resource, setResource] = react.useState({ data: {}, errors: {}, generations: {} });
      const writeGeneration = react.useRef(0);
      const requestRef = react.useRef(new Map());
      const busyRef = react.useRef(false);
      const newRef = react.useRef(null);
      const destination = react.useRef(null);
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

      const load = react.useCallback((only) => {
        if (lifetime.current.signal.aborted || globalThis.document?.visibilityState === "hidden") return;
        const scope = sessionId ? { sessionId } : {};
        const reads = {
          overview: ["overview", scope, value => value?.counts],
          inventory: ["listWorkspaces", scope, value => value?.defaultTarget && Array.isArray(value.workspaces) && Array.isArray(value.owners)],
          entries: ["listEntries"], suppressions: ["listSuppressions"], docSuggestions: ["listDocSuggestions"],
          notifications: ["listNotifications", { unacknowledgedOnly: true }], history: ["autoAnswerHistory", { limit: 100 }],
        };
        const requests = requestRef.current;
        for (const key of only ?? Object.keys(reads)) {
          const [method, args = {}, valid = Array.isArray] = reads[key];
          const pending = requests.get(key);
          if (pending) { pending.queued = true; continue; }
          const request = new AbortController();
          const generation = writeGeneration.current;
          requests.set(key, request);
          const finish = value => {
            if (requests.get(key) !== request) return;
            requests.delete(key);
            if (request.queued) { load([key]); return; }
            const ok = valid(value);
            setResource(current => ({
              data: ok ? { ...current.data, [key]: value } : current.data,
              errors: { ...current.errors, [key]: !ok },
              generations: ok ? { ...current.generations, [key]: generation } : current.generations,
            }));
          };
          rpc(method, args, request.signal).then(finish, () => finish());
        }
      }, [sessionId, rpc]);
      const [readiness, setStatus] = react.useState(null);
      const observing = react.useRef(null);
      const observe = react.useCallback((retry) => {
        if (lifetime.current.signal.aborted || globalThis.document?.visibilityState === "hidden") return;
        observing.current?.abort();
        const request = new AbortController();
        observing.current = request;
        request.checking = true;
        model.followReadiness(rpc, request.signal, retry, snapshot => {
          request.checking = false;
          setStatus(snapshot);
        }, load);
      }, [rpc, load, model]);
      react.useEffect(() => {
        const requests = requestRef.current;
        const doc = globalThis.document;
        const stop = () => {
          observing.current?.abort();
          observing.current = null;
          for (const request of requests.values()) request.abort();
          requests.clear();
        };
        const refresh = () => {
          if (doc?.visibilityState === "hidden" || (getSessionId?.() || undefined) !== sessionId) stop();
          else if (!busyRef.current) { load(); if (!observing.current?.checking) observe(); }
        };
        refresh();
        const unsubscribe = subscribePendingChanges?.(refresh);
        doc?.addEventListener?.("visibilitychange", refresh);
        return () => {
          unsubscribe?.();
          doc?.removeEventListener?.("visibilitychange", refresh);
          stop();
        };
      }, [subscribePendingChanges, load, observe, sessionId, getSessionId]);
      react.useEffect(() => {
        const request = new AbortController();
        setLegacyState("loading");
        rpc("inspectLegacyDecision", {}, request.signal).then(value => {
          if (request.signal.aborted) return;
          if (value?.ok && value.count > 0) setLegacy({ count: value.count });
          setLegacyState(value?.ok || ["LEGACY_MISSING", "LEGACY_EMPTY"].includes(value?.error?.code) ? "ready" : "error");
        }, () => { if (!request.signal.aborted) setLegacyState("error"); });
        return () => request.abort();
      }, [rpc, legacyAttempt]);
      react.useEffect(() => {
        const id = consumeOpenEntry?.();
        if (id) setJump({ id });
      }, [consumeOpenEntry]);

      const { data, errors } = resource;
      react.useEffect(() => {
        if (data.overview) publishRef.current?.(model.badgeCountOf(data.overview), sessionId, data.notifications, data.overview.storeVersion);
      }, [data.overview, data.notifications, sessionId, model]);
      const entries = data?.entries ?? [];
      const suppressions = data?.suppressions ?? [];
      const docSuggestions = data?.docSuggestions ?? [];
      const history = data?.history ?? [];
      const workspace = data.overview?.workspace;
      const inventory = data?.inventory ?? { workspaces: [], owners: [], defaultTarget: { scope: "global" } };
      const { scopeLabel, ownerName, workspaceOptions } = react.useMemo(() => inventoryIndex(inventory, t), [inventory, t]);
      const byId = react.useMemo(() => new Map(entries.map(entry => [entry.entryId, entry])), [entries]);
      const globalOption = { key: "global", name: t("tasteScopeGlobal") };
      const scopes = [{ key: "all", name: t("tasteFilterScopeAll") }, globalOption, ...workspaceOptions,
        ...inventory.owners.filter(owner => owner.workspaceId === null).map(owner => ({ key: pendingKey(owner.ownerId), name: scopeLabel(owner.ownerId), owner }))];
      const activeFilter = filters.active ?? NO_FILTER;
      const selectedScope = scopes.find(option => option.key === activeFilter.scope);
      if (!selectedScope) scopes.push({ key: activeFilter.scope, name: t("tasteScopeMissing") });
      const filterArgs = { ...activeFilter, ownerId: activeFilter.scope === "all" ? undefined : activeFilter.scope === "global" ? null :
        selectedScope?.item?.ownerId ?? selectedScope?.owner?.ownerId ?? "" };
      const active = react.useMemo(() => model.filterEntries(entries), [entries, model]);
      const { rows: matching, trialCount } = model.activeResults(active, filterArgs);
      const pending = react.useMemo(() => model.reviewQueue(entries, docSuggestions).map(item => {
        if (!item.changes) return item;
        const changes = item.changes.map(change => {
          const format = value => {
            if (value === undefined) return null;
            switch (change.field) {
              case "ownerId": return scopeLabel(value);
              case "categories": return value.map(cat => t(`tasteCat${cap(cat)}`)).join(" · ");
              case "exceptions": return value.join(" · ");
              case "status": return t(`tasteStatus${cap(value)}`);
              case "tier": return t(`tasteTierShort${cap(value)}`);
              default: return value;
            }
          };
          return { ...change, original: format(change.before), text: format(change.after) };
        });
        return { ...item, changes };
      }), [entries, docSuggestions, scopeLabel, t, model]);
      const reviews = model.filterReviews(pending, filters.pending?.query ?? "");
      const inactive = react.useMemo(() => model.filterEntries(entries, { tab: "inactive" }), [entries, model]);
      const disabled = model.filterEntries(inactive, { tab: "inactive", query: filters.inactive?.query });
      const topics = suppressions.filter(item => model.includesText(item.summary, filters.inactive?.query ?? ""));
      const records = model.filterHistory(history, filters.history?.query ?? "");
      const dependencies = { active: ["entries"], pending: ["entries", "docSuggestions"], inactive: ["entries", "suppressions"], history: ["history"] };
      const complete = view => dependencies[view].every(key => data[key] && !errors[key]);
      const counts = { active: active.length, pending: pending.length, inactive: inactive.length + suppressions.length, history: history.length };
      const rows = tab === "pending" ? reviews : matching.map(entry => ({ entry, key: entry.entryId, ownerId: entry.ownerId }));
      const split = tab === "active" || tab === "pending";
      const count = split ? rows.length : tab === "inactive" ? disabled.length + topics.length : records.length;
      const keys = split ? rows.map(row => row.key) : disabled.map(entry => entry.entryId);
      const position = positions[tab];
      // Do not mount a transient first-row evidence reader while advancing the queue.
      const readback = committed ? ({ importSyncOps: ["entries", "inventory", "overview"], importLegacyDecision: ["entries"],
        bindWorkspace: ["inventory"], dismissDocSuggestion: ["docSuggestions"], removeSuppression: ["suppressions"],
        ackNotification: ["notifications"], acknowledgeCase: ["history"], correctCase: ["history"] }[committed.method] ?? ["entries"]) : [];
      // A response may arrive after the receipt even though it read the pre-write state.
      const refreshed = committed && readback.every(key => !errors[key] && resource.generations[key] === committed.generation);
      const advancing = tab === "pending" && committed?.review && refreshed;
      const selectedKey = advancing ? model.adjacentKey(committed.keys, committed.current, keys) : position?.key;
      const current = split ? rows.find(row => row.key === selectedKey) ?? rows[0] : null;
      const opened = Boolean(current && (advancing || (current.key === position?.key && position.open)));
      const preview = current && (!jump || jump.id === current.entry?.entryId) && (!compact || opened) ? current : null;
      const place = (view, key, open = false) => setPositions(old => ({ ...old, [view]: { key, open } }));
      // Compact details share the page scrollport but Back still needs the list offset.
      const scrollKey = compact && opened ? `${tab}:detail` : tab;
      const remember = () => {
        if (!editorIsCurrent) scroll.current[scrollKey] = (compact ? pageRef : listRef).current?.scrollTop ?? 0;
      };
      const changeFilter = next => {
        if (JSON.stringify(next) === JSON.stringify(filter)) return;
        setFilters(old => ({ ...old, [tab]: next }));
        setSavedFilters(old => ({ ...old, [tab]: null }));
        setOutside(null);
        announce("");
        scroll.current[tab] = 0;
        if (listRef.current) listRef.current.scrollTop = 0;
        if (compact) searchRef.current?.scrollIntoView?.({ block: "nearest" });
      };
      const historyEditing = tab === "history" && records.some(item => item.caseId === correctId && item.state === "applied" && item.feedbackState !== "corrected");
      const modalOpen = Boolean(sync || dialog);
      const decay = new Set(list(data.overview?.decayHints).map(hint => hint.entryId));
      const editorIsCurrent = editor?.sessionId === sessionId && editor != null;
      react.useLayoutEffect(() => {
        const port = (compact ? pageRef : listRef).current;
        if (port && !focus) port.scrollTop = scroll.current[scrollKey] ?? 0;
      }, [tab, compact]);
      react.useLayoutEffect(() => {
        if (paneRef.current) paneRef.current.scrollTop = 0;
      }, [tab, current?.key, editorIsCurrent]);
      react.useEffect(() => {
        if (!focus || busy || dialog || sync) return;
        const row = rowRef.current;
        const targets = { editor: fieldRef.current, scope: scopeRef.current, detail: detailRef.current, row,
          search: searchRef.current, origin: originRef.current, edit: editRef.current };
        if (compact && (focus === "row" || focus === "origin")) pageRef.current.scrollTop = scroll.current[tab] ?? 0;
        if (focus === "detail" && !compact) row?.scrollIntoView?.({ block: "nearest" });
        const node = [targets[focus], focus === "origin" && row, searchRef.current, newRef.current]
          .find(node => node?.isConnected && !node.disabled && node.getClientRects?.().length);
        destination.current = node;
        node?.focus?.({ preventScroll: true });
        const reading = focus === "detail" && (tab === "active" || current?.kind === "candidate");
        node?.scrollIntoView?.({ block: reading ? "start" : "nearest" });
        setFocus(null);
      }, [focus, busy, dialog, sync, compact, tab]);
      react.useEffect(() => {
        if (!complete(tab) || busy || editorIsCurrent || committed || jump || !position?.key || keys.includes(position.key)) return;
        place(tab, null);
        announce(t("tasteRemoved"));
      }, [data, tab, position, filter, busy, committed, editorIsCurrent]);
      react.useLayoutEffect(() => {
        const target = dialog?.target;
        if (target && byId.get(target.entryId)?.revision !== target.revision) {
          setDialog(null);
          setActionError("tasteConfirmChanged");
        }
      }, [byId, dialog]);
      const confirm = (event, title, bodyKey, label, run, { values, danger = false, body, target } = {}) => {
        destination.current = null;
        const message = body ?? t(bodyKey, values);
        setDialog({ title, body: target ? `${scopeLabel(target.ownerId)} · ${target.prefer} — ${message}` : message,
          label, run, danger, target, origin: event.currentTarget });
      };
      const switchTarget = (event, next) => {
        if (busyRef.current) return;
        const dirty = editorIsCurrent && JSON.stringify(editor.draft) !== JSON.stringify(editor.initial);
        if (dirty) confirm(event, "tasteUnsavedTitle", "tasteUnsavedBody", "tasteUnsavedConfirm", next, { danger: true });
        else next();
      };
      const chooseTab = (event, next) => {
        if (tab === next) return;
        switchTarget(event, () => {
          remember();
          setEditor(null); setTab(next); setOutside(null); announce(""); setActionError(null);
        });
      };
      const select = (event, item, open) => switchTarget(event, () => {
        remember(); setEditor(null); place(tab, item.key, open); setFocus(open ? "detail" : "row");
      });
      const jumpToEntry = id => setJump({ id });
      react.useEffect(() => {
        if (!jump || !data.entries || busy || editorIsCurrent || dialog || sync) return;
        setJump(null);
        const { id, update } = jump;
        const kind = update ? "update" : "candidate";
        const group = pending.filter(item => item.kind === kind && item.entry.entryId === id);
        const next = update || group.length ? "pending" : inactive.some(entry => entry.entryId === id) ? "inactive" : "active";
        if (next === "pending" ? !group.length : !(next === "inactive" ? inactive : active).some(entry => entry.entryId === id)) {
          announce(t("tasteMissing")); return;
        }
        remember(); setNotices(false); setOutside(null); announce(""); setTab(next);
        const visible = next === "pending" ? group.every(item => reviews.includes(item)) : (next === "inactive" ? disabled : matching).some(entry => entry.entryId === id);
        if (!visible) {
          setSavedFilters(old => ({ ...old, [next]: filters[next] }));
          setFilters(old => ({ ...old, [next]: NO_FILTER }));
        }
        const single = !update || group.length === 1;
        place(next, group[0]?.key ?? id, single);
        setFocus(single ? "detail" : "row");
      }, [jump, data, busy, editorIsCurrent, dialog, sync]);
      const edit = (event, entry, mode = "edit") => {
        const origin = event.currentTarget;
        switchTarget(event, () => {
          if (!editorIsCurrent) {
            originRef.current = origin;
            if (!opened || !compact) remember();
          }
          if (mode === "row") place(tab, entry.entryId);
          else if (entry && current?.entry === entry) place(tab, current.key, opened);
          setOutside(null); announce(""); setActionError(null);
          const { defaultTarget } = inventory;
          const initial = { ...draftOf(entry), scope: entry ? "keep" : defaultTarget.scope === "workspace" ? workspaceKey(defaultTarget.workspaceId) : "global" };
          setEditor({ initial, draft: initial, errors: {}, entry, mode, sessionId, reviewKey: mode === "adopt" ? current.key : null });
          setFocus("editor");
        });
      };
      const cancel = event => switchTarget(event, () => {
        setEditor(null);
        setActionError(null);
        setFocus(editor.entry && editor.mode !== "row" && current?.entry?.entryId === editor.entry.entryId ? "edit" : "origin");
      });
      const mutate = async (method, args, onSaved, { refresh = true, onError, refreshOnError = false, target } = {}) => {
        if (busyRef.current || committed) return;
        busyRef.current = true;
        setBusy(true);
        setActionError(null);
        let dispatched = false;
        try {
          // These two endpoints have no atomic expectedRevision check. Re-read before dispatch.
          if (target) {
            const latest = await rpc("getEntry", { entryId: target.entryId });
            if (latest?.revision !== target.revision || latest.entryId !== target.entryId) {
              setActionError("tasteConfirmChanged");
              load(["entries"]);
              return;
            }
          }
          if (lifetime.current.signal.aborted) return;
          dispatched = refresh; // Preview and exports are read-only.
          const result = await rpc(method, args);
          if (lifetime.current.signal.aborted) return;
          if (result === undefined || (["createEntry", "updateEntry"].includes(method) && !result?.entryId)) throw Object.assign(new Error(), { code: "UNKNOWN" });
          if (method === "importLegacyDecision" && result?.ok !== true) throw new Error("Legacy import unavailable");
          if (refresh) {
            const review = tab === "pending" && ["updateEntry", "setStatus", "acceptSuggestion", "dismissSuggestion", "dismissDocSuggestion"].includes(method);
            setCommitted({ method, args, result, keys, review, current: editor?.reviewKey ?? current?.key, opened, tab, generation: ++writeGeneration.current });
            if (method === "createEntry" || method === "updateEntry") setEditor(null);
          }
          onSaved?.(result);
          if (refresh) { load(); observe(); refreshPending?.(); }
          return result;
        } catch (reason) {
          if (lifetime.current.signal.aborted) return;
          if (dispatched && ["UNKNOWN", "PENDING"].includes(reason?.code)) {
            setCommitted({ method, unknown: true, generation: ++writeGeneration.current });
            return;
          }
          if (refreshOnError) load(["inventory", "overview"]);
          if (onError) await onError(reason);
          else {
            if (reason?.code === "REVISION_CONFLICT") load(["entries"]);
            setActionError(reason?.code === "REVISION_CONFLICT" ? "tasteRevisionConflict" : "tasteActionFailed");
          }
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      };
      // Navigate only after a fresh snapshot, including a read-only retry after a successful write.
      react.useEffect(() => {
        if (!refreshed || busy) return;
        setCommitted(null);
        const { method, args, result, review } = committed;
        if (committed.unknown || committed.tab !== tab) return;
        if (review || method === "deleteEntry" || method === "setStatus") {
          const id = review ? committed.current : args.entryId;
          const key = !review && keys.includes(id) ? id : model.adjacentKey(committed.keys, id, keys);
          const open = review || committed.opened;
          place(tab, key, open);
          setFocus(!key ? "search" : open || tab === "inactive" ? "detail" : "row");
          if (!keys.includes(id)) announce(t("tasteRemoved"));
        } else if (method === "rollbackEntry") {
          jumpToEntry(args.entryId);
        } else if (["createEntry", "updateEntry", "setTier"].includes(method)) {
          const id = result?.entryId ?? args.entryId;
          setTab("active");
          if (matching.some(entry => entry.entryId === id)) {
            place("active", id, method !== "setTier" || committed.opened);
            if (method !== "setTier") setFocus("detail");
          } else {
            place("active", null); setOutside(id);
            const tier = method === "setTier" ? t("tasteTierChangedAnnounce", { tier: t(`tasteTierShort${cap(result.tier)}`) }) : "";
            announce([tier, t("tasteOutside")].filter(Boolean).join(" "));
            setFocus("search");
          }
        }
      }, [committed, busy, data, errors]);
      const setTier = (entry, tier) => mutate("setTier", { ...entryArgs(entry), tier });
      const status = (entry, next) => mutate("setStatus", { ...entryArgs(entry), status: next });
      const reject = (event, entry, trial = false) => confirm(event, trial ? "tasteWithdrawAndSuppress" : "tasteDismissAndSuppress",
        "tasteSuppressConfirmBody", trial ? "tasteWithdrawAndSuppress" : "tasteDismissAndSuppress", () => status(entry, "rejected"), { danger: true });
      const remove = (event, entry) => confirm(event, "tasteDeleteConfirmTitle", "tasteDeleteConfirmBody", "tasteDeleteConfirmAction",
        () => mutate("deleteEntry", { entryId: entry.entryId, hard: true }, null, { target: entry }), { danger: true, target: entry });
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
        if (Object.keys(checked.errors).length) { setEditor(current => ({ ...current, errors: checked.errors, validation: (current.validation ?? 0) + 1 })); return; }
        const handleError = async reason => {
          if (reason?.code === "WORKSPACE_NOT_FOUND") {
            load(["inventory", "overview"]);
            setEditor(current => ({ ...current, errors: { ...current.errors, scope: "workspaceUnavailable" } }));
            setFocus("scope");
          } else {
            if (reason?.code === "REVISION_CONFLICT") load(["entries"]);
            setActionError(reason?.code === "REVISION_CONFLICT" ? "tasteRevisionConflict" : "tasteActionFailed");
          }
        };
        return mutate(entry ? "updateEntry" : "createEntry", entry ? {
          ...entryArgs(entry), patch: checked.payload, ...(target ? { target } : {}), ...(mode === "adopt" ? { adopt: true } : {}),
        } : { entry: checked.payload, target }, undefined, { onError: handleError });
      };
      const pageId = react.useId();
      const stale = readback.some(key => errors[key]);
      const blocked = busy || Boolean(committed);
      const uncertain = committed?.unknown && hs(ui.ErrorState, { children: [t("tasteWriteUnknown"), " ",
        h(ui.Button, { onClick: () => load(readback), children: t("tasteRefresh") })] }, "unknown");
      const match = readiness?.matching;
      const storage = readiness?.storage;
      const storageFailed = storage?.state === "unavailable" || (storage?.state === "loading" && readiness.expired);
      const retryPart = part => {
        const { retryable, generation } = readiness[part];
        observe({ part, generation, retryable, keys: Object.keys(errors).filter(key => errors[key] && key !== "notifications") });
      };
      const storageNotice = storageFailed ? hs(ui.ErrorState, { children: [t("tasteStorageFailed"), " ",
        h(ui.Button, { onClick: () => retryPart("storage"), children: t("tasteRetry") })] }, "storage") : null;
      const matchingNotice = match?.state === "loading" && !readiness.expired ? h("span", { role: "status", className: "weir-ui-caption", children: t("tasteMatching") }, "matching") :
        readiness?.failed || (match && match.state !== "ready" && !storageFailed) ? hs(ui.ErrorState, { children: [t("tasteMatchingFailed"), " ",
          h(ui.Button, { onClick: () => match ? retryPart("matching") : observe(), children: t("tasteRetry") })] }, "matching") : null;
      const editorPane = editorIsCurrent ? h(Editor, { ui, model, t, editor, busy: blocked, modalOpen, fieldRef, scopeRef, change, save, cancel,
        scopes: editorOptions, scopeValue: editorValue, setScope: value => change({ scope: value === originalOption?.key ? "keep" : value }),
      }) : null;
      const actions = { ui, model, t, busy: blocked, edit, status, reject, remove, mutate, scopeLabel, ownerName, editRef,
        titleRef: detailRef, rpc, confirm, primary: modalOpen ? "secondary" : "primary" };
      const summary = workspace ? t("tastePageSummaryWorkspace", { name: workspace.title }) : t(sessionId ? "tastePageSummaryGlobal" : "tastePageSummaryAll");
      const trials = active.filter(entry => entry.status === "trial");
      const openSync = event => setSync({ origin: event.currentTarget });
      const openLegacy = callback => event => confirm(event, "tasteLegacyConfirmTitle", "tasteLegacyConfirmBody", "tasteLegacyConfirmAction",
        () => mutate("importLegacyDecision", {}, result => setLegacy({ imported: result.imported, skipped: result.skipped }), { onError: callback }));
      const reviewing = split && preview && (tab === "pending" || preview.entry?.status === "trial");
      const empty = model.hasActiveFilter(filter) ? hs("div", { className: "weir-taste-empty-box", children: [
        h("span", { children: t(tab === "active" ? "tasteEmptyActive" : "tasteNoMatches") }),
        h(ui.Button, { onClick: () => { changeFilter(NO_FILTER); setFocus("search"); }, disabled: blocked || editorIsCurrent, children: t("tasteClearFilters") }),
      ] }) : h(ui.EmptyState, { children: t(tab === "active" ? "tasteEmptyNoEntries" : `tasteEmpty${cap(tab)}`) });
      const updates = new Set(pending.filter(item => item.kind === "update").map(item => item.entry.entryId));
      const drill = Boolean(opened || editorPane);
      const hint = `${pageId}-keys`;
      return hs("main", { ref: pageRef, className: "weir-ui-page weir-taste-page", "data-compact": compact, "data-page": PAGE_ID,
        "data-visual-viewport": visual?.compact ? "compact" : undefined, style: visual?.style, children: [
          h(ui.WeirStyles, {}, "styles"),
          hs("div", { className: "weir-ui-page-inner", children: [
            h(ui.PageHeader, { title: t("tastePageTitle"), description: data.overview && hs("span", { className: "weir-taste-header-meta", title: summary, children: [
              icon(ui, workspace ? "folder" : "globe"), h("span", { children: summary }),
            ] }), actions: [
              data.notifications?.length ? h(ui.Button, { variant: "ghost", "data-taste-action": "notifications", disabled: blocked || editorIsCurrent || !data.entries,
                "aria-expanded": notices, onClick: () => setNotices(!notices), children: t("tasteNotifications", { count: data.notifications.length }) }, "notifications") : null,
              h(ui.Button, { "data-taste-action": "sync", buttonRef: syncRef, size: "md", disabled: blocked, "aria-haspopup": "dialog", onClick: openSync,
                children: iconText(ui, "sync", t("tasteSyncButton")) }, "sync"),
              h(ui.Button, { buttonRef: newRef, variant: reviewing || editorIsCurrent || historyEditing || modalOpen ? "secondary" : "primary", size: "md",
                disabled: blocked || !data.inventory || errors.inventory, onClick: event => edit(event, null), children: t("tasteNewPreference") }, "new"),
            ] }, "header"),
            hs("div", { className: "weir-taste-nav-bar", children: [
              h("nav", { className: "weir-ui-primary-nav", "aria-label": t("tastePageTitle"), children: TABS.map(view => hs(ui.Button, {
                variant: "ghost", "aria-pressed": view === tab, onClick: event => chooseTab(event, view), disabled: busy, children: [
                  t(`tasteTab${cap(view)}`), h("span", { className: "weir-taste-count-pill", "data-tone": view === "pending" && counts[view] > 0 ? "warn" : undefined, children: complete(view) ? counts[view] : "—" }, "count"),
                ],
              }, view)) }, "tabs"),
              data.overview ? h(Capacity, { ui, model, t, hotCard: data.overview.hotCard }, "capacity") : null,
            ] }, "nav"),
            hs("div", { className: "weir-taste-alerts", children: [
              notices && data && !editorIsCurrent ? h(CaptureNotices, { ...actions, notifications: data.notifications, byId, updates,
                locate: item => setJump({ id: item.entryId, update: item.kind === "locked_suggestion" }) }, "notices") : null,
              legacy?.count > 0 ? hs("div", { className: "weir-taste-banner-row weir-ui-caption", children: [
                t("tasteLegacyBannerTitle"), h(ui.Button, { disabled: blocked, onClick: openSync, children: t("tasteLegacyReviewButton") }),
              ] }, "legacy") : legacy ? h(ui.Notice, { children: t("tasteLegacyResult", legacy) }, "legacy-result") : null,
              actionError ? h(ui.ErrorState, { children: t(actionError) }, "action-error") : null,
              !sync && uncertain, !sync && storageNotice, !sync && matchingNotice,
              stale && !sync && !uncertain && !storageFailed ? hs(ui.ErrorState, { children: [t("tasteSavedRefresh"), " ",
                h(ui.Button, { onClick: () => load(readback.filter(key => errors[key])), children: t("tasteRefresh") })] }, "saved-refresh") : null,
              !storageFailed && (!data.inventory || !data.overview) && !errors.inventory && !errors.overview && data.entries ? h("span", { className: "weir-ui-caption", role: "status", children: t("tasteScopeLoading") }) : null,
              [...dependencies[tab], "inventory", "overview", "notifications"].map(key => {
                if (!errors[key] || (storageFailed && key !== "notifications") || readback.includes(key)) return null;
                const message = { history: "tasteHistoryFailed", inventory: "tasteInventoryFailed", overview: "tasteOverviewFailed",
                  notifications: "tasteNotificationsFailed", suppressions: "tasteSuppressionsSectionTitle", docSuggestions: "tasteDocSuggestionsTitle" }[key];
                const label = ["docSuggestions", "suppressions"].includes(key) ? `${t(message)} · ${t("tasteLoadFailed")}` : t(message ?? "tasteLoadFailed");
                return hs(ui.ErrorState, { children: [label, " ", h(ui.Button, { disabled: busy, "aria-label": `${t("tasteRetry")} · ${label}`,
                  onClick: () => load([key]), children: t("tasteRetry") })] }, key);
              }),
              announcement ? h("span", { role: "status", "aria-live": "polite", children: announcement }) : null,
              outside && !editorPane ? h(ui.Button, { disabled: blocked, onClick: () => jumpToEntry(outside), children: t("tasteLocate") }) : null,
              savedFilters[tab] && !editorPane ? h(ui.Button, { disabled: blocked, onClick: () => {
                changeFilter(savedFilters[tab]); place(tab, null); setFocus("search");
              }, children: t("tasteRestoreFilters") }) : null,
            ] }, "alerts"),
            dependencies[tab].some(key => !data[key] && !errors[key]) ? h(ui.LoadingState, { children: t(tab === "history" ? "tasteHistoryLoading" : "tasteLoading") }, "loading") : null,
            editorPane || dependencies[tab].some(key => data[key]) ? hs("div", { className: "weir-taste-canvas", "data-detail-open": drill, children: [
              tab === "active" && decay.size ? h(DecayHints, { ...actions, hints: data.overview.decayHints, entries: active, writeDisabled: blocked || editorIsCurrent }, "decay") : null,
              h(FilterBar, { ui, model, t, tab, filter, count: complete(tab) ? count : "—", total: counts[tab], trials: trials.length > 0, trialCount,
                onChange: changeFilter, scopes, disabled: blocked || editorIsCurrent, searchRef }, "filters"),
              split ? hs("div", { className: "weir-ui-records-layout weir-taste-layout", "data-drill-in": drill, children: [
                h("span", { id: hint, className: "weir-ui-sr-only", children: t("tasteRowHint") }),
                h("div", { className: "weir-ui-record-list", ref: listRef, children: count ? rows.map((item, index) => h(EntryRow, {
                  ...actions, item, query: filter.query, hint, selected: current === item, decay: tab === "active" && decay.has(item.key),
                  rowRef: current === item ? rowRef : undefined, busy: blocked || editorIsCurrent,
                  onClick: event => select(event, item, true), onKeyDown: event => {
                    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                    event.preventDefault();
                    const next = rows[index + (event.key === "ArrowDown" ? 1 : -1)];
                    if (next) select(event, next, false);
                  },
                }, item.key)) : complete(tab) ? empty : null }),
                preview || editorPane ? hs("div", { className: "weir-ui-record-detail-pane", ref: paneRef, children: [
                  h(ui.Button, { variant: "ghost", className: "weir-ui-record-back", disabled: blocked, onClick: event => switchTarget(event, () => {
                    setEditor(null); place(tab, current?.key); setFocus("row");
                  }), children: t("tasteBackToList") }, "back"),
                  editorPane ?? (tab === "pending" ? h(PendingDetail, { ...actions, item: preview }, preview.key) :
                    h(ActiveDetail, { ...actions, entry: preview.entry, onTier: setTier }, preview.key)),
                ] }) : null,
              ] }, "records") : editorPane ? h("div", { className: "weir-taste-view-scroll", children: editorPane }) :
                !count ? complete(tab) ? empty : null :
                tab === "inactive" ? h(InactiveView, { ...actions, listRef, entries: disabled, suppressions: topics, selectedId: position?.key, detailRef }, "inactive") :
                  h(HistoryView, { ...actions, listRef, history: records, sessionId, jumpToEntry, correctId, setCorrectId, notes, setNotes, modalOpen, entries: byId }, "history"),
            ] }, "canvas") : null,
            sync ? h(DataSync, { ui, model, t, busy, stale: stale && !uncertain, refresh: () => load(readback.filter(key => errors[key])), legacy, openLegacy, origin: sync.origin, close: () => setSync(null), uncertain,
              inventory: data.inventory, confirm,
              scopeNotice: storageNotice ?? matchingNotice ?? (errors.inventory ? hs(ui.ErrorState, { children: [t("tasteInventoryFailed"), h(ui.Button, { onClick: () => load(["inventory"]), children: t("tasteRetry") })] }) : !data.inventory ? h(ui.LoadingState, { children: t("tasteScopeLoading") }) : null),
              legacyNotice: legacyState === "loading" ? h(ui.LoadingState, { children: t("tasteLegacyLoading") }) : legacyState === "error" ? hs(ui.ErrorState, { children: [t("tasteLegacyFailed"), " ", h(ui.Button, { onClick: () => inspect(n => n + 1), children: t("tasteRetry") })] }) : null,
              closeRef: syncCloseRef, returnFocusFallback: () => syncRef.current, confirming: Boolean(dialog),
              run: (method, args, done, options) => mutate(method, args, done, options) }, "data-sync") : null,
            dialog ? h(ui.ConfirmDialog, {
              id: `${pageId}-confirm`, title: t(dialog.title), body: dialog.body, confirmLabel: t(dialog.label), cancelLabel: t("tasteCancel"),
              danger: dialog.danger, returnFocus: dialog.origin, returnFocusFallback: () => syncCloseRef.current ?? destination.current ?? detailRef.current ?? rowRef.current ?? searchRef.current ?? newRef.current, openErrorLabel: t("tasteDialogFailed"), dismissLabel: t("tasteCancel"),
              onCancel: () => setDialog(null), onConfirm: () => { setDialog(null); return dialog.run(); },
            }, "dialog") : null,
          ] }, "page"),
        ],
      });
    }

    return { PAGE_ID, TastePage };
  },
});
