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
      scope: entry?.scope ?? "global", tier: entry?.tier ?? "auto",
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

    function scopeLabel(entry, t) {
      return entry.scope === "global" ? t("tasteScopeGlobal") : entry.repoLabel || t("tasteScopeRepository");
    }

    function EntryBadges({ ui, model, t, entry }) {
      const badges = [
        ["scope", scopeLabel(entry, t)],
        ["tier", model.TASTE_TIERS.includes(entry.tier) && t(`tasteTier${cap(entry.tier)}`)],
        ["status", model.TASTE_STATUSES.includes(entry.status) && t(`tasteStatus${cap(entry.status)}`), entry.status === "trial" ? "warn" : undefined],
        ...list(entry.categories).filter(cat => model.TASTE_CATEGORIES.includes(cat)).map(cat => [cat, t(`tasteCat${cap(cat)}`)]),
        ["locked", entry.userLocked && t("tasteLockedBadge")],
      ];
      return h("div", { className: "weir-taste-badges", children: badges.map(([key, label, variant]) => label ? h(ui.Badge, { role: "presentation", variant, children: label }, key) : null) });
    }

    function TextList({ items }) {
      return h("ul", { className: "weir-da-memory-summary weir-taste-text-list", children: items.map((item, index) => h("li", { children: item }, index)) });
    }

    function EntryText({ entry, t, partial = false }) {
      const fields = TUPLE.filter(field => !partial || typeof entry[field] === "string");
      const exceptions = list(entry.exceptions);
      return h("dl", { className: "weir-taste-tuple", children: [
        ...fields.map(field => hs("div", { className: "weir-taste-tuple-row", children: [
          h("dt", { children: t(`tasteField${cap(field)}`) }), h("dd", { children: entry[field] }),
        ] }, field)),
        exceptions.length ? hs("div", { className: "weir-taste-tuple-row", children: [
          h("dt", { children: t(partial ? "tasteSuggestionProposedExceptions" : "tasteFieldExceptions") }),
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
      return hs("div", { className: "weir-taste-tuple-row", children: [
        h("h3", { className: "weir-taste-sources-title weir-da-caption", children: t("tasteSourceExcerpts") }),
        result === null ? h("span", { className: "weir-da-caption", children: t("tasteSourcesLoading") }) :
          result === false ? hs("div", { className: "weir-da-actions", children: [t("tasteSourcesFailed"), h(ui.Button, { onClick: () => retry(n => n + 1), children: t("tasteRetry") })] }) :
          excerpts.length ? h(TextList, { items: excerpts }) : h("span", { className: "weir-da-caption", children: t("tasteNoSources") }),
      ] });
    }

    function SelectField({ ui, label, value, options, onChange, disabled }) {
      const id = react.useId();
      return h(ui.Field, { id, label, children: h("select", {
        id, className: "weir-da-select", value, disabled, onChange: event => onChange(event.target.value),
        children: options.map(([key, text]) => h("option", { value: key, children: text }, key)),
      }) });
    }

    function FilterBar({ ui, model, t, filter, onChange, hasWorkspace, disabled }) {
      const searchId = react.useId();
      const select = (field, label, options) => h(SelectField, { ui, label: t(label), options, disabled, value: filter[field], onChange: value => onChange({ ...filter, [field]: value }) }, field);
      return hs("div", { className: "weir-da-filters weir-taste-filters", children: [
        select("scope", "tasteFilterScope", [["all", t("tasteFilterScopeAll")], ["global", t("tasteFilterScopeGlobal")], ["workspace", t(hasWorkspace ? "tasteFilterScopeWorkspace" : "tasteScopeRepository")]]),
        select("category", "tasteFilterCategory", [["all", t("tasteFilterCategoryAll")], ...model.TASTE_CATEGORIES.map(cat => [cat, t(`tasteCat${cap(cat)}`)])]),
        select("tier", "tasteFilterTier", [["all", t("tasteFilterTierAll")], ...model.TASTE_TIERS.map(tier => [tier, t(`tasteTier${cap(tier)}`)])]),
        h(ui.Field, { id: searchId, label: t("tasteFilterSearch"), children: h("input", {
          id: searchId, type: "search", value: filter.query, placeholder: t("tasteFilterSearchPlaceholder"), disabled,
          onChange: event => onChange({ ...filter, query: event.target.value }),
        }) }, "search"),
      ] });
    }

    function Editor({ ui, model, t, editor, hasWorkspace, busy, change, save, cancel, fieldRef }) {
      const prefix = react.useId();
      const { draft, initial, errors, entry, mode } = editor;
      const fieldError = field => errors[field] ? h("span", { role: "alert", className: "weir-da-field-error", children: t(ERROR_KEYS[errors[field]]) }) : null;
      const chip = (label, selected, onClick, disabled = busy) => h("button", {
        type: "button", className: "weir-taste-chip", "aria-pressed": selected, disabled, onClick, children: label,
      }, label);
      const scopeHintId = `${prefix}-scope-hint`;
      return hs("form", { className: "weir-da-card weir-da-agent-editor", noValidate: true,
        onSubmit: event => { event.preventDefault(); return save(); }, children: [
          h("div", { className: "weir-da-card-header", children: h("h2", { children: t(entry ? "tasteEditHeading" : "tasteCreateHeading") }) }),
          ...TUPLE.map(field => {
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
          }),
          hs("fieldset", { className: "weir-da-question weir-da-scope-editor", children: [
            h("legend", { children: t("tasteFieldExceptions") }),
            h("span", { className: "weir-da-caption", children: t("tasteFieldExceptionsHint") }),
            fieldError("exceptions"),
            hs("div", { className: "weir-da-scope-list", children: [
              ...draft.exceptions.map((exception, index) => hs("div", { className: "weir-da-scope-row", children: [
                h("input", {
                  value: exception, maxLength: 400, disabled: busy, "aria-label": t("tasteExceptionNumber", { number: index + 1 }),
                  placeholder: t("tasteExceptionPlaceholder"), onChange: event => change({ exceptions: draft.exceptions.map((item, at) => at === index ? event.target.value : item) }),
                }),
                h(ui.Button, { disabled: busy, onClick: () => change({ exceptions: draft.exceptions.filter((_, at) => index !== at) }), children: t("tasteRemoveException") }),
              ] }, index)),
              h(ui.Button, { disabled: busy || draft.exceptions.length >= 32, onClick: () => change({ exceptions: [...draft.exceptions, ""] }), children: t("tasteAddException") }),
            ] }),
          ] }),
          hs("fieldset", { className: "weir-da-question weir-da-scope-editor", "aria-describedby": hasWorkspace ? undefined : scopeHintId, children: [
            h("legend", { children: t("tasteFieldScope") }),
            hs("div", { className: "weir-da-primary-nav", children: [
              chip(t("tasteScopeGlobal"), draft.scope === "global", () => change({ scope: "global" })),
              chip(t("tasteScopeWorkspace"), draft.scope === "workspace", () => change({ scope: "workspace" }), busy || !hasWorkspace),
            ] }),
            !hasWorkspace ? h("span", { id: scopeHintId, className: "weir-da-caption", children: t(initial.scope === "workspace" ? "tasteExistingScopeHint" : "tasteScopeWorkspaceHint") }) : null,
            fieldError("scope"),
          ] }),
          hs("fieldset", { className: "weir-da-question weir-da-scope-editor", children: [
            h("legend", { children: t("tasteFieldCategories") }),
            h("div", { className: "weir-taste-chip-row", children: model.TASTE_CATEGORIES.map(cat => {
              const selected = draft.categories.includes(cat);
              return chip(t(`tasteCat${cap(cat)}`), selected, () => change({ categories: selected ? draft.categories.filter(value => value !== cat) : [...draft.categories, cat] }));
            }) }),
          ] }),
          h(SelectField, { ui, label: t("tasteFieldTier"), value: draft.tier, options: model.TASTE_TIERS.map(tier => [tier, t(`tasteTier${cap(tier)}`)]), onChange: tier => change({ tier }), disabled: busy }),
          hs("div", { className: "weir-da-actions", children: [
            h(ui.Button, { type: "submit", disabled: busy, children: t(busy ? "tasteSaving" : mode === "adopt" ? "tasteEditAndAdopt" : "tasteSave") }),
            h(ui.Button, { variant: "ghost", disabled: busy, onClick: cancel, children: t("tasteCancel") }),
          ] }),
        ],
      });
    }

    function MarkdownSnippet({ ui, t, snippet, copyLabel }) {
      const [copy, setCopy] = react.useState(null);
      return hs("div", { className: "weir-taste-markdown", children: [
        h("pre", { tabIndex: 0, className: "weir-taste-snippet", children: snippet }),
        h("div", { className: "weir-da-actions", children: h(ui.Button, { onClick: async () => {
          try { await globalThis.navigator.clipboard.writeText(snippet); setCopy("tasteCopied"); }
          catch { setCopy("tasteCopyManually"); }
        }, children: t(copyLabel) }) }),
        copy ? h("span", { className: "weir-da-caption", role: "status", children: t(copy) }) : null,
      ] });
    }

    function Promotion({ ui, model, t, entry }) {
      return h(ui.Disclosure, { label: t("tastePromoteDoc"), children: hs("div", { className: "weir-da-agent-advanced", children: [
        h("p", { className: "weir-da-caption", children: t("tastePromoteDocHint") }),
        h(MarkdownSnippet, { ui, t, snippet: model.formatPromotionSnippet(entry), copyLabel: "tasteCopySnippet" }),
      ] }) });
    }

    function RevisionList({ ui, t, entry, rpc, confirm, busy, mutate }) {
      const [opened, setOpened] = react.useState(false);
      const [result, setResult] = react.useState(null);
      const [attempt, retry] = react.useState(0);
      react.useEffect(() => {
        if (!opened) return undefined;
        const request = new AbortController();
        setResult(null);
        rpc("revisions", { entryId: entry.entryId }, request.signal).then(
          value => { if (!request.signal.aborted) setResult(list(value)); },
          () => { if (!request.signal.aborted) setResult(false); },
        );
        return () => request.abort();
      }, [opened, rpc, entry.entryId, entry.revision, attempt]);
      const revisions = list(result).filter(revision => revision.revision < entry.revision);
      return h(ui.Disclosure, { label: t("tasteRevisions"), onOpen: () => setOpened(true), children:
        result === null ? h(ui.LoadingState, { children: t("tasteRevisionsLoading") }) :
        result === false ? hs(ui.ErrorState, { children: [t("tasteLoadFailed"), " ", h(ui.Button, { onClick: () => retry(value => value + 1), children: t("tasteRetry") })] }) :
        revisions.length === 0 ? h(ui.EmptyState, { children: t("tasteRevisionsEmpty") }) :
        h("ol", { className: "weir-taste-revisions", children: revisions.map(({ revision, actor, snapshot }) => hs("li", { children: [
          h("strong", { children: t("tasteRevisionLabel", { revision }) }),
          ACTOR_KEYS[actor] ? h("span", { className: "weir-da-caption", children: t(ACTOR_KEYS[actor]) }) : null,
          snapshot ? h(EntryText, { t, entry: snapshot }) : null,
          h("div", { className: "weir-da-actions", children: h(ui.Button, {
            disabled: busy, onClick: event => confirm(event, "tasteRestoreConfirmTitle", "tasteRestoreConfirmBody", "tasteRestoreConfirmAction",
              () => mutate("rollbackEntry", { entryId: entry.entryId, targetRevision: revision }), { values: { revision } }),
            children: t("tasteRestoreRevision"),
          }) }),
        ] }, revision)) }),
      });
    }

    function ActiveDetail({ ui, model, t, entry, rpc, confirm, busy, edit, mutate, status, remove, titleRef }) {
      return hs("article", { className: "weir-da-card weir-da-agent-editor", children: [
        h("div", { className: "weir-da-card-header", children: h("h2", { ref: titleRef, tabIndex: -1, children: entry.prefer }) }),
        h(EntryBadges, { ui, model, t, entry }),
        h(EntryText, { t, entry }),
        h(SourceExcerpts, { ui, t, entryId: entry.entryId, revision: entry.revision, rpc }),
        h("p", { className: "weir-da-caption", children: t("tasteStatsLine", { applied: entry.appliedCount ?? 0, recalled: entry.recallCount ?? 0, overridden: entry.overriddenCount ?? 0 }) }),
        hs("div", { className: "weir-da-actions", children: [
          h(ui.Button, { disabled: busy, onClick: event => edit(event, entry), children: t("tasteEdit") }),
          h(SelectField, { ui, label: t("tasteFieldTier"), value: entry.tier, options: model.TASTE_TIERS.map(tier => [tier, t(`tasteTier${cap(tier)}`)]),
            onChange: tier => mutate("setTier", { entryId: entry.entryId, tier }), disabled: busy }),
          h(ui.Button, { disabled: busy, onClick: () => status(entry, "disabled"), children: t("tasteDisable") }),
        ] }),
        h(Promotion, { ui, model, t, entry }, entry.revision),
        h(RevisionList, { ui, t, entry, rpc, confirm, busy, mutate }),
        h("div", { className: "weir-taste-danger-row", children: h(ui.Button, { variant: "danger", disabled: busy, onClick: event => remove(event, entry), children: t("tasteDeletePermanent") }) }),
      ] });
    }

    function TrialNotice({ ui, t, trials, busy, writeDisabled, select, edit, status, reject }) {
      return h(ui.Notice, { tone: "warn", children: hs("div", { className: "weir-taste-banner", children: [
        h("strong", { children: t("tasteTrialNoticeTitle") }),
        h("span", { children: t("tasteTrialNoticeBody") }),
        h("div", { className: "weir-taste-trial-list", children: trials.map(entry => hs("article", { className: "weir-taste-trial-item", children: [
          hs("div", { className: "weir-taste-trial-copy", children: [
            h("button", { type: "button", className: "weir-taste-title-button", disabled: busy, onClick: event => select(event, entry), children: entry.prefer }),
            h("span", { className: "weir-da-caption", children: entry.when }),
          ] }),
          hs("div", { className: "weir-da-actions", children: [
            h(ui.Button, { disabled: writeDisabled, onClick: () => status(entry, "active"), children: t("tasteKeepAndPromote") }),
            h(ui.Button, { disabled: busy, onClick: event => edit(event, entry), children: t("tasteEdit") }),
            h(ui.Button, { variant: "danger", disabled: writeDisabled, onClick: event => reject(event, entry, true), children: t("tasteWithdrawAndSuppress") }),
          ] }),
        ] }, entry.entryId)) }),
      ] }) });
    }

    function PendingView({ ui, model, t, entries, docSuggestions, rpc, busy, edit, status, reject, mutate }) {
      const candidates = entries.filter(entry => entry.status === "candidate");
      const suggested = entries.filter(entry => entry.userLocked && list(entry.pendingSuggestions).length);
      if (candidates.length + suggested.length + docSuggestions.length === 0) return h(ui.EmptyState, { children: t("tasteEmptyPending") });
      return hs("div", { className: "weir-taste-scroll-view", children: [
        candidates.length ? h(ui.Section, { id: `${PAGE_ID}-candidates`, title: t("tastePendingCandidatesTitle"), children: candidates.map(entry => hs("article", { className: "weir-da-card weir-da-agent-editor", children: [
          h(EntryBadges, { ui, model, t, entry }), h(EntryText, { t, entry }),
          h(SourceExcerpts, { ui, t, entryId: entry.entryId, revision: entry.revision, rpc }),
          hs("div", { className: "weir-da-actions", children: [
            h(ui.Button, { disabled: busy, onClick: () => status(entry, "active"), children: t("tasteAdopt") }),
            h(ui.Button, { disabled: busy, onClick: event => edit(event, entry, "adopt"), children: t("tasteEditAndAdopt") }),
            h(ui.Button, { variant: "danger", disabled: busy, onClick: event => reject(event, entry), children: t("tasteDismissAndSuppress") }),
          ] }),
        ] }, entry.entryId)) }) : null,
        suggested.length ? h(ui.Section, { id: `${PAGE_ID}-suggestions`, title: t("tastePendingSuggestionsTitle"), children: suggested.map(entry => hs("article", { className: "weir-da-card weir-da-agent-editor", children: [
          h("strong", { children: entry.prefer }),
          ...entry.pendingSuggestions.map(suggestion => {
            const patch = suggestion.patch ?? {};
            const added = list(patch.exceptions).filter(exception => !list(entry.exceptions).includes(exception));
            const changes = { ...patch, exceptions: added };
            const args = { entryId: entry.entryId, suggestionId: suggestion.suggestionId };
            const badges = [patch.scope && scopeLabel(patch, t), model.TASTE_TIERS.includes(patch.tier) && t(`tasteTier${cap(patch.tier)}`),
              model.TASTE_STATUSES.includes(patch.status) && t(`tasteStatus${cap(patch.status)}`),
              ...list(patch.categories).filter(cat => model.TASTE_CATEGORIES.includes(cat)).map(cat => t(`tasteCat${cap(cat)}`))].filter(Boolean);
            return hs("div", { className: "weir-da-answer-summary", children: [
              h("strong", { children: t("tasteSuggestionProposedUpdate") }),
              h(EntryText, { t, entry: changes, partial: true }),
              badges.length ? h("div", { className: "weir-taste-badges", children: badges.map(badge => h(ui.Badge, { role: "presentation", children: badge }, badge)) }) : null,
              hs("div", { className: "weir-da-actions", children: [
                h(ui.Button, { disabled: busy, onClick: () => mutate("acceptSuggestion", args), children: t("tasteMergeSuggestion") }),
                h(ui.Button, { disabled: busy, onClick: () => mutate("dismissSuggestion", args), children: t("tasteIgnoreSuggestion") }),
              ] }),
            ] }, suggestion.suggestionId);
          }),
        ] }, entry.entryId)) }) : null,
        docSuggestions.length ? h(ui.Section, { id: `${PAGE_ID}-repo-docs`, title: t("tasteDocSuggestionsTitle"), children: docSuggestions.map(suggestion => hs("article", { className: "weir-da-card weir-da-agent-editor", children: [
          h("strong", { children: suggestion.title }),
          hs("div", { className: "weir-taste-badges", children: [
            h("span", { className: "weir-da-caption", children: t("tasteDocTargetLabel") }),
            h(ui.Badge, { role: "presentation", children: suggestion.targetDoc }),
          ] }),
          h(MarkdownSnippet, { ui, t, snippet: suggestion.content, copyLabel: "tasteDocCopy" }),
          h("div", { className: "weir-da-actions", children: h(ui.Button, {
            disabled: busy, onClick: () => mutate("dismissDocSuggestion", { suggestionId: suggestion.suggestionId }), children: t("tasteDocMarkHandled"),
          }) }),
        ] }, suggestion.suggestionId)) }) : null,
      ] });
    }

    function InactiveView({ ui, model, t, entries, suppressions, busy, status, remove, mutate }) {
      if (!entries.length && !suppressions.length) return h(ui.EmptyState, { children: t("tasteEmptyInactive") });
      return hs("div", { className: "weir-taste-scroll-view", children: [
        entries.length ? h(ui.Section, { id: `${PAGE_ID}-disabled`, title: t("tasteDisabledSectionTitle"), children: entries.map(entry => hs("article", { className: "weir-da-card weir-da-agent-editor", children: [
          h(EntryBadges, { ui, model, t, entry }), h(EntryText, { t, entry }),
          hs("div", { className: "weir-da-actions", children: [
            h(ui.Button, { disabled: busy, onClick: () => status(entry, "active"), children: t("tasteReenable") }),
            h(ui.Button, { variant: "danger", disabled: busy, onClick: event => remove(event, entry), children: t("tasteDeletePermanent") }),
          ] }),
        ] }, entry.entryId)) }) : null,
        suppressions.length ? h(ui.Section, { id: `${PAGE_ID}-suppressions`, title: t("tasteSuppressionsSectionTitle"), description: t("tasteSuppressionsHint"),
          children: suppressions.map(item => hs("article", { className: "weir-taste-trial-item", children: [
            hs("div", { className: "weir-taste-trial-copy", children: [h("strong", { children: item.summary }), h("span", { className: "weir-da-caption", children: scopeLabel(item, t) })] }),
            h(ui.Button, { disabled: busy, onClick: () => mutate("removeSuppression", { suppressionId: item.suppressionId }), children: t("tasteRemoveSuppression") }),
          ] }, item.suppressionId)),
        }) : null,
      ] });
    }

    const HISTORY_STATE_KEYS = {
      grace_countdown: ["tasteCardStateCountdown", "warn"],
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

    function HistoryView({ ui, model, t, history, sessionId, busy, mutate, jumpToEntry }) {
      const [correctId, setCorrectId] = react.useState(null);
      const [note, setNote] = react.useState("");
      const [statusNote, setStatusNote] = react.useState({});
      if (!history.length) return h(ui.EmptyState, { children: t("tasteEmptyHistory") });
      return h("div", {
        className: "weir-taste-history-list",
        "data-taste-history": "true",
        children: history.map((item) => {
          const [stateKey, stateVariant] = HISTORY_STATE_KEYS[item.state] ?? ["tasteCardStateApplied", "idle"];
          const feedbackMeta = HISTORY_FEEDBACK_KEYS[item.feedbackState];
          const questions = list(item.questions);
          const answers = list(item.finalAnswers ?? item.proposedAnswers);
          const cited = list(item.citedEntries);
          const hasTrial = cited.some((entry) => entry?.status === "trial");
          const isEditing = correctId === item.caseId && item.feedbackState !== "corrected";
          const created = Number.isFinite(item.createdAt) ? new Date(item.createdAt) : null;
          const timeText = created && !Number.isNaN(created.getTime()) ? created.toLocaleString() : "";
          const stateLabel = item.state === "grace_countdown"
            ? t(stateKey, { seconds: model.remainingSecondsOf(item.graceDeadlineAt) })
            : t(stateKey);
          return hs("article", {
            className: "weir-da-card weir-da-agent-editor",
            "data-history-state": item.state,
            children: [
              hs("div", {
                className: "weir-da-card-header",
                children: [
                  h("strong", { children: questions[0]?.question || t("tasteTabHistory") }, "title"),
                  hs("div", {
                    className: "weir-taste-history-meta",
                    children: [
                      h(ui.Badge, { role: "presentation", variant: stateVariant, children: stateLabel }, "state"),
                      feedbackMeta ? h(ui.Badge, { role: "presentation", variant: feedbackMeta[1], children: t(feedbackMeta[0]) }, "feedback") : null,
                      item.repoLabel ? h(ui.Badge, { role: "presentation", children: item.repoLabel }, "repo") : null,
                      sessionId && item.rootSessionId === sessionId ? h(ui.Badge, { role: "presentation", children: t("tasteHistoryCurrentSession") }, "current") : null,
                      timeText ? h("time", { className: "weir-da-caption", dateTime: created.toISOString(), children: timeText }, "time") : null,
                    ],
                  }, "meta"),
                ],
              }, "header"),
              h("div", {
                className: "weir-da-record-answers",
                children: questions.map((question, index) => {
                  const answer = answers.find((entry) => entry?.id === question.id);
                  return hs("div", {
                    className: "weir-da-answer-summary",
                    children: [
                      h("strong", { children: question.question }, "q"),
                      h("div", { children: model.formatAnswerText(answer) || t("tasteCardNoAnswer") }, "a"),
                    ],
                  }, question.id ?? index);
                }),
              }, "answers"),
              item.rationale ? hs("div", {
                className: "weir-taste-tuple-row",
                children: [
                  h("span", { className: "weir-da-caption", children: t("tasteCardRationale") }, "label"),
                  h("p", { children: item.rationale }, "text"),
                ],
              }, "rationale") : null,
              cited.length ? hs("div", {
                className: "weir-taste-cited-chips",
                children: [
                  h("span", { className: "weir-da-caption", children: t("tasteCardCited") }, "label"),
                  ...cited.map((entry) => h("button", {
                    type: "button",
                    className: "weir-taste-cited-chip",
                    disabled: busy,
                    title: t("tasteHistoryJumpPreference"),
                    onClick: () => jumpToEntry(entry.entryId),
                    children: entry.prefer,
                  }, entry.entryId)),
                ],
              }, "cited") : null,
              item.state === "applied" ? hs("div", {
                className: "weir-da-feedback-editor",
                children: [
                  hs("div", {
                    className: "weir-da-actions",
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
                    className: "weir-da-feedback-editor",
                    children: [
                      h(ui.Field, {
                        id: `${PAGE_ID}-history-correct-${item.caseId}`,
                        label: t("tasteCardCorrectLabel"),
                        children: h("textarea", {
                          id: `${PAGE_ID}-history-correct-${item.caseId}`,
                          className: "weir-da-answer-textarea",
                          rows: 2,
                          disabled: busy,
                          placeholder: t("tasteCardCorrectPlaceholder"),
                          value: note,
                          onChange: (event) => setNote(event.target.value),
                        }),
                      }, "field"),
                      h("div", {
                        className: "weir-da-actions",
                        children: h(ui.Button, {
                          variant: "primary",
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
                  statusNote[item.caseId] ? h("p", { className: "weir-da-caption", role: "status", children: t(statusNote[item.caseId]) }, "status") : null,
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
      return h(ui.Disclosure, { label: t("tasteDecayTitle", { count: grouped.size }), children: h("div", {
        className: "weir-taste-trial-list", children: [...grouped].map(([id, reasons]) => {
          const entry = byId.get(id);
          return hs("article", { className: "weir-taste-trial-item", children: [
            hs("div", { className: "weir-taste-trial-copy", children: [h("strong", { children: entry.prefer }),
              h("span", { className: "weir-da-caption", children: reasons.join(" · ") })] }),
            hs("div", { className: "weir-da-actions", children: [
              h(ui.Button, { disabled: busy, onClick: event => edit(event, entry), children: t("tasteEdit") }),
              h(ui.Button, { disabled: writeDisabled, onClick: () => status(entry, "disabled"), children: t("tasteDisable") }),
            ] }),
          ] }, id);
        }),
      }) });
    }

    function DataSync({ ui, model, t, disabled, run }) {
      const id = react.useId();
      const [openImport, setOpenImport] = react.useState(false);
      const [jsonl, setJsonl] = react.useState("");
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
          setOpenImport(false);
          setPreview(null);
          report("tasteSyncImported", result);
        }, { onError: fail });
      };
      return h("div", { className: "weir-taste-sync", children: h(ui.Disclosure, { label: t("tasteSyncTitle"), children: hs("div", {
        className: "weir-taste-banner", children: [
          h("div", { className: "weir-da-actions", children: [
            ...model.SYNC_EXPORTS.map(item => h(ui.Button, { disabled, "data-action": item.action, onClick: () => {
              setFeedback(null);
              setPreview(null);
              return run(item.method, {}, result => {
                const content = result[item.field];
                const downloaded = model.downloadTasteExport(result.fileName, content, item.mime);
                if (!downloaded || item.action === "export-ops") setPreview({ content });
                report(item.summary, { ...result.counts, fileName: result.fileName, entryCount: result.entryCount, opCount: result.opCount });
              }, { refresh: false, onError: fail });
            }, children: t(item.label) }, item.action)),
            h(ui.Button, { disabled, "data-action": "open-import-ops", "aria-expanded": openImport, "aria-controls": `${id}-import`,
              onClick: () => { setOpenImport(!openImport); setFeedback(null); }, children: t("tasteSyncOpenImport") }, "import-toggle"),
          ] }),
          openImport ? hs("form", { id: `${id}-import`, className: "weir-taste-sync-form", onSubmit: submit, children: [
            h(ui.Field, { id: `${id}-file`, label: t("tasteSyncFile"), children: h("input", {
              id: `${id}-file`, type: "file", accept: ".jsonl,.txt,application/x-ndjson", disabled, onChange: readFile,
            }) }),
            h(ui.Field, { id: `${id}-jsonl`, label: t("tasteSyncPaste"), children: h("textarea", {
              id: `${id}-jsonl`, rows: 5, value: jsonl, disabled, spellCheck: false, onChange: event => {
                fileGeneration.current++;
                setReading(false);
                setJsonl(event.target.value);
                setFeedback(null);
              },
            }) }),
            h("div", { className: "weir-da-actions", children: h(ui.Button, { type: "submit", "data-action": "import-ops",
              disabled: disabled || reading || !jsonl.trim(), children: t("tasteSyncSubmit") }) }),
          ] }) : null,
          h("div", { role: "status", className: "weir-da-caption", children: feedback && !feedback.error ? t(feedback.key, feedback.values) : null }),
          feedback?.error ? h(ui.ErrorState, { children: t(feedback.key) }) : null,
          preview ? h(ui.Disclosure, { label: t("tasteSyncPreview"), children: h(MarkdownSnippet, { ui, t, snippet: preview.content || "", copyLabel: "tasteSyncCopy" }) }) : null,
        ],
      }) }) });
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
      const [busy, setBusy] = react.useState(false);
      const [actionError, setActionError] = react.useState(null);
      const [resource, setResource] = react.useState({ loading: true });
      const requestRef = react.useRef(null);
      const busyRef = react.useRef(false);
      const newRef = react.useRef(null);
      const backRef = react.useRef(null);
      const detailRef = react.useRef(null);
      const fieldRef = react.useRef(null);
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
          const [overview, entries, suppressions, docSuggestions, notifications, history] = await Promise.all([
            rpc("overview", scope, request.signal), rpc("listEntries", scope, request.signal), rpc("listSuppressions", {}, request.signal),
            rpc("listDocSuggestions", scope, request.signal), rpc("listNotifications", { unacknowledgedOnly: true }, request.signal),
            rpc("autoAnswerHistory", { limit: 100 }, request.signal).catch(() => []),
          ]);
          if (request.signal.aborted) return;
          if (!overview?.counts || ![entries, suppressions, docSuggestions, notifications].every(Array.isArray)) throw new Error("Invalid taste overview");
          const visible = overview.workspace ? suppressions.filter(item => item.scope === "global" || item.repoKey === overview.workspace.repoKey) : suppressions;
          setResource({ sessionId, data: { overview, entries, suppressions: visible, docSuggestions, notifications, history: Array.isArray(history) ? history : [] } });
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
        const targets = focus === "editor" ? [fieldRef.current] : focus === "detail" ? [backRef.current, detailRef.current] : [originRef.current, newRef.current];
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
      const active = model.filterEntries(entries, { tab: "active" });
      const matching = model.filterEntries(active, { ...filter, tab: "active" });
      const pending = model.filterEntries(entries, { tab: "pending" });
      const inactive = model.filterEntries(entries, { tab: "inactive" });
      const counts = {
        active: active.length,
        pending: docSuggestions.length + pending.reduce((sum, entry) => sum + Number(entry.status === "candidate") + (entry.userLocked ? list(entry.pendingSuggestions).length : 0), 0),
        inactive: inactive.length + suppressions.length,
        history: history.length,
      };
      const selected = matching.find(entry => entry.entryId === selectedId);
      const editorIsCurrent = editor?.sessionId === sessionId && editor != null;
      const confirm = (event, title, body, label, run, { values, danger = false } = {}) => {
        setDialog({ title, body, label, run, values, danger, origin: event.currentTarget });
      };
      const switchTarget = (event, next) => {
        if (busyRef.current) return;
        const dirty = editorIsCurrent && JSON.stringify(editor.draft) !== JSON.stringify(editor.initial);
        if (dirty) confirm(event, "tasteUnsavedTitle", "tasteUnsavedBody", "tasteUnsavedConfirm", next, { danger: true });
        else next();
      };
      const chooseTab = (event, next) => {
        if (tab === next) return;
        switchTarget(event, () => { setEditor(null); selectId(null); setTab(next); });
      };
      const select = (event, entry) => {
        const origin = event.currentTarget;
        switchTarget(event, () => { originRef.current = origin; setEditor(null); selectId(entry.entryId); setFocus("detail"); });
      };
      const jumpToEntry = (entryId) => {
        if (!entryId || busyRef.current) return;
        setTab("active");
        setFilter(NO_FILTER);
        setEditor(null);
        selectId(entryId);
        setFocus("detail");
      };
      const edit = (event, entry, mode = "edit") => {
        const origin = event.currentTarget;
        switchTarget(event, () => {
          if (!editorIsCurrent) originRef.current = origin;
          const initial = draftOf(entry);
          setEditor({ initial, draft: initial, errors: {}, entry, mode, sessionId });
          setFocus("editor");
        });
      };
      const cancel = event => switchTarget(event, () => {
        setEditor(null);
        if (tab === "active" && editor.entry && selected) setFocus("detail");
        else setFocus("origin");
      });
      const mutate = async (method, args, onSaved, afterFocus, { refresh = true, onError } = {}) => {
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
        } catch (reason) {
          if (onError) onError(reason);
          else setActionError(reason?.code === "REVISION_CONFLICT" ? "tasteRevisionConflict" : "tasteActionFailed");
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      };
      const status = (entry, next) => mutate("setStatus", { ...entryArgs(entry), status: next }, () => {
        if (next === "disabled" || next === "rejected") selectId(id => id === entry.entryId ? null : id);
      });
      const reject = (event, entry, trial = false) => confirm(event, trial ? "tasteWithdrawAndSuppress" : "tasteDismissAndSuppress",
        "tasteSuppressConfirmBody", trial ? "tasteWithdrawAndSuppress" : "tasteDismissAndSuppress", () => status(entry, "rejected"), { danger: true });
      const remove = (event, entry) => confirm(event, "tasteDeleteConfirmTitle", "tasteDeleteConfirmBody", "tasteDeleteConfirmAction",
        () => mutate("deleteEntry", { entryId: entry.entryId, hard: true }, () => selectId(id => id === entry.entryId ? null : id)), { danger: true });
      const change = patch => setEditor(current => ({ ...current, draft: { ...current.draft, ...patch }, errors: { ...current.errors, ...Object.fromEntries(Object.keys(patch).map(field => [field, undefined])) } }));
      const save = () => {
        if (!editorIsCurrent || busyRef.current) return;
        const { entry, draft, mode } = editor;
        const checked = model.validateEntryDraft(draft, { hasWorkspace: Boolean(workspace) || (!sessionId && entry?.scope === "workspace") });
        if (!checked.ok) { setEditor(current => ({ ...current, errors: checked.errors })); return; }
        const scope = sessionId ? { sessionId } : {};
        return mutate(entry ? "updateEntry" : "createEntry", entry ? {
          ...entryArgs(entry), ...scope, patch: checked.payload, ...(mode === "adopt" ? { adopt: true } : {}),
        } : { ...scope, entry: checked.payload }, result => {
          setTab("active");
          setEditor(null);
          selectId(result.entryId);
          if (!model.filterEntries([result], filter).length) setFilter(NO_FILTER);
        }, "detail");
      };
      const pageId = react.useId();
      const filters = h(FilterBar, { ui, model, t, filter, onChange: setFilter, hasWorkspace: Boolean(workspace), disabled: busy || editorIsCurrent });
      const editorPane = editorIsCurrent ? h(Editor, { ui, model, t, editor, busy, hasWorkspace: Boolean(workspace), fieldRef, change, save, cancel }) : null;
      const actions = { ui, model, t, busy, edit, status, reject, remove, mutate };
      const workspaceLabel = workspace?.repoLabel;
      const summary = workspaceLabel ? t("tastePageSummaryWorkspace", { repo: workspaceLabel }) : t(entries.some(entry => entry.scope === "workspace") ? "tastePageSummaryAll" : "tastePageSummaryGlobal");
      const trialEntries = matching.filter(entry => entry.status === "trial");

      return hs("main", { className: "weir-da-page weir-taste-page", "data-page": PAGE_ID,
        "data-visual-viewport": visual?.compact ? "compact" : undefined, style: visual?.style, children: [
          h(ui.DecisionStyles, {}, "styles"),
          hs("div", { className: "weir-da-page-inner", children: [
            h(ui.PageHeader, { title: t("tastePageTitle"), description: summary, actions: h(ui.Button, {
              ref: newRef, variant: "primary", size: "md", disabled: busy || !data, onClick: event => edit(event, null), children: t("tasteNewPreference"),
            }) }, "header"),
            h("nav", { className: "weir-da-primary-nav", "aria-label": t("tastePageTitle"), children: TABS.map(view => hs(ui.Button, {
              "aria-pressed": view === tab, onClick: event => chooseTab(event, view), disabled: busy, children: [
                t(`tasteTab${cap(view)}`), data ? h("span", { className: "weir-da-count", children: counts[view] }) : null,
              ],
            }, view)) }, "nav"),
            hs("div", { className: "weir-taste-scroll-view", children: [
              data ? h(CaptureNotices, { ...actions, notifications: data.notifications }, "notices") : null,
              legacy?.count > 0 ? h(ui.Notice, { children: hs("div", { className: "weir-taste-banner weir-taste-full-width", children: [
                hs("div", { className: "weir-taste-banner-row", children: [
                  h("strong", { children: t("tasteLegacyBannerTitle") }),
                  h(ui.Button, { disabled: busy || !data || editorIsCurrent, onClick: event => confirm(event, "tasteLegacyConfirmTitle", "tasteLegacyConfirmBody", "tasteLegacyConfirmAction",
                    () => mutate("importLegacyDecision", {}, result => setLegacy({ imported: result.imported, skipped: result.skipped }))), children: t("tasteLegacyImportButton") }),
                ] }),
                h("span", { children: t("tasteLegacyBannerBody", { count: legacy.count }) }),
              ] }) }, "legacy") : legacy ? h(ui.Notice, { children: t("tasteLegacyResult", legacy) }, "legacy-result") : null,
              actionError ? h(ui.ErrorState, { children: t(actionError) }, "action-error") : null,
              resource.failed && resource.sessionId === sessionId ? hs(ui.ErrorState, { children: [t("tasteLoadFailed"), " ", h(ui.Button, { disabled: busy, onClick: load, children: t("tasteRetry") })] }, "read-error") : null,
              !data && !resource.failed ? h(ui.LoadingState, { children: t("tasteLoading") }, "loading") : null,
              data ? (tab === "active" ? hs("div", { className: "weir-da-records-layout weir-taste-layout", "data-drill-in": Boolean(selected || editorPane), children: [
                hs("div", { className: "weir-da-record-list", children: [
                  trialEntries.length ? h(TrialNotice, { ...actions, trials: trialEntries, select, writeDisabled: busy || editorIsCurrent }, "trial") : null,
                  data.overview.decayHints?.length ? h(DecayHints, { ...actions, hints: data.overview.decayHints, entries: active, writeDisabled: busy || editorIsCurrent }, "decay") : null,
                  filters,
                  ...matching.filter(entry => entry.status !== "trial").map(entry => hs("button", {
                    type: "button", className: "weir-da-record-row", "aria-pressed": entry.entryId === selectedId, disabled: busy,
                    onClick: event => select(event, entry), children: [h("strong", { children: entry.prefer }), h("span", { children: entry.when }), h("span", { children: scopeLabel(entry, t) })],
                  }, entry.entryId)),
                  matching.length === 0 ? h(ui.EmptyState, { children: t("tasteEmptyActive") }, "empty") : null,
                ] }),
                hs("div", { className: "weir-da-record-detail-pane", children: [
                  h(ui.Button, { ref: backRef, variant: "ghost", className: "weir-da-record-back", disabled: busy, onClick: event => switchTarget(event, () => { setEditor(null); selectId(null); setFocus("origin"); }), children: t("tasteBackToList") }),
                  editorPane ?? (selected ? h(ActiveDetail, { ...actions, entry: selected, rpc, confirm, titleRef: detailRef }, selected.entryId) : h(ui.EmptyState, { children: t("tasteSelectPrompt") })),
                ] }),
              ] }, "active") : editorPane ?? (tab === "pending" ? h(PendingView, { ...actions, entries: pending, docSuggestions, rpc }, "pending") : tab === "inactive" ? h(InactiveView, { ...actions, entries: inactive, suppressions }, "inactive") : h(HistoryView, { ...actions, history, sessionId, jumpToEntry }, "history"))) : null,
              data ? h(DataSync, { ui, model, t, disabled: busy || editorIsCurrent,
                run: (method, args, done, options) => mutate(method, args, done, undefined, options) }, "data-sync") : null,
            ] }, "scroll"),
            dialog ? h(ui.ConfirmDialog, {
              id: `${pageId}-confirm`, title: t(dialog.title), body: t(dialog.body, dialog.values), confirmLabel: t(dialog.label), cancelLabel: t("tasteCancel"),
              danger: dialog.danger, returnFocus: dialog.origin, returnFocusFallback: () => newRef.current, openErrorLabel: t("tasteDialogFailed"), dismissLabel: t("tasteCancel"),
              onCancel: () => setDialog(null), onConfirm: () => { setDialog(null); return dialog.run(); },
            }, "dialog") : null,
          ] }, "page"),
        ],
      });
    }

    return { PAGE_ID, TastePage };
  },
});
