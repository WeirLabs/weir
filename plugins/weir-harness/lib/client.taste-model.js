window.__ModuleLoader__.load({
  id: "weir-harness",
  chunk: "client.taste-model.js",
  factory: () => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const TASTE_PAGE_ID = "weir-taste";
    const TASTE_CATEGORIES = Object.freeze(["architecture", "ui", "coding", "writing", "workflow", "communication", "general"]);
    const TASTE_SCOPES = Object.freeze(["global", "workspace"]);
    const TASTE_TIERS = Object.freeze(["hot", "auto", "warm"]);
    const TASTE_STATUSES = Object.freeze(["candidate", "trial", "active", "disabled", "rejected"]);
    const TUPLE_LIMITS = Object.freeze({ when: 400, prefer: 400, over: 400, because: 600 });

    async function tasteRpc(connection, method, args, signal) {
      if (typeof connection?.rpc?.call !== "function") {
        const error = new Error("Taste service is unavailable.");
        error.code = "TASTE_UNAVAILABLE";
        throw error;
      }
      // Once dispatched, only the inner service envelope can prove rejection.
      let transport;
      try {
        transport = await connection.rpc.call("/api", `weirTaste/${method}`, { args: { args: args ?? {} } }, signal);
      } catch {
        throw Object.assign(new Error("Taste transport interrupted"), { code: "UNKNOWN" });
      }
      const service = transport?.ok === true ? transport.value : null;
      const failure = service?.ok === false && service.error;
      if (failure) {
        const error = new Error(typeof failure?.message === "string" && failure.message ? failure.message : "The taste request failed.");
        error.code = typeof failure?.code === "string" && failure.code ? failure.code : "TASTE_REMOTE_FAILED";
        throw error;
      }
      if (service?.ok !== true || !Object.hasOwn(service, "value")) {
        throw Object.assign(new Error("Missing Taste receipt"), { code: "UNKNOWN" });
      }
      return service.value;
    }

    // The gateway may not propagate cancellation to the operation. Stop waiting
    // locally as well; a late reply has no authority over a new subscription.
    exports.request = async (connection, method, args, signal, timeout = 6500) => {
      const controller = new AbortController();
      const cancel = () => controller.abort();
      signal?.addEventListener("abort", cancel);
      const timer = setTimeout(cancel, timeout);
      try {
        signal?.throwIfAborted();
        const cancelled = new Promise((_, reject) => controller.signal.addEventListener("abort", () =>
          reject(Object.assign(new Error("Taste request interrupted"), { code: "UNKNOWN" }))));
        return await Promise.race([tasteRpc(connection, method, args, controller.signal), cancelled]);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      }
    };
    // Only follow a live preparation. No changes are delivered by the readiness RPC itself.
    exports.followReadiness = (rpc, signal, retry, publish, refresh) => {
      const deadline = performance.now() + 6500;
      let timer, remaining = 12, refreshScope = retry?.part === "matching";
      let recover = retry?.part === "storage";
      signal.addEventListener("abort", () => clearTimeout(timer));
      const check = async action => {
        try {
          const time = deadline - performance.now();
          if (time <= 0) throw new Error("Readiness expired");
          const snapshot = await rpc(action ? "retry" : "readiness", action ?? {}, signal, time);
          if (signal.aborted) return;
          const { matching, storage } = snapshot;
          publish(snapshot);
          if (storage.state === "ready" && recover) {
            refresh(retry.keys); recover = false;
          }
          if (!retry && storage.state !== "unavailable" && matching.state === "idle" && matching.retryable && !action) {
            refreshScope = true;
            return check({ part: "matching", generation: matching.generation });
          }
          if (matching.state === "ready" && refreshScope) {
            refresh(["inventory", "overview"]); refreshScope = false;
          }
          if (matching.state === "loading" || storage.state === "loading") {
            refreshScope ||= matching.state === "loading";
            if (remaining-- > 0) timer = setTimeout(() => check(), 500);
            else publish({ ...snapshot, expired: true });
          }
        } catch {
          if (!signal.aborted) publish({ failed: true });
        }
      };
      void check(retry?.retryable ? { part: retry.part, generation: retry.generation } : undefined);
    };
    function matchesQuery(entry, query) {
      const needle = typeof query === "string" ? query.trim().toLowerCase() : "";
      if (!needle) return true;
      const haystack = [
        entry?.when,
        entry?.prefer,
        entry?.over,
        entry?.because,
        ...(Array.isArray(entry?.exceptions) ? entry.exceptions : []),
      ]
        .filter((part) => typeof part === "string" && part)
        .join("\n")
        .toLowerCase();
      return haystack.includes(needle);
    }

    function filterEntries(entries, filter = {}) {
      const list = Array.isArray(entries) ? entries : [];
      const tab = filter?.tab ?? "active";
      const ownerId = filter?.ownerId;
      const category = filter?.category && filter.category !== "all" ? filter.category : null;
      const tier = filter?.tier && filter.tier !== "all" ? filter.tier : null;
      const query = filter?.query ?? "";
      return list.filter((entry) => {
        if (!entry || entry.deletedAt != null) return false;
        const suggestions = Array.isArray(entry.pendingSuggestions) ? entry.pendingSuggestions : [];
        if (tab === "active") {
          if (entry.status !== "active" && entry.status !== "trial") return false;
          if (filter.trialsOnly && entry.status !== "trial") return false;
        } else if (tab === "pending") {
          if (entry.status !== "candidate" && (!entry.userLocked || suggestions.length === 0)) return false;
        } else if (tab === "inactive") {
          if (entry.status !== "disabled") return false;
        }
        if (ownerId !== undefined && entry.ownerId !== ownerId) return false;
        if (category && !(Array.isArray(entry.categories) && entry.categories.includes(category))) return false;
        if (tier && entry.tier !== tier) return false;
        return matchesQuery(entry, query);
      });
    }

    const includesText = (text, query) => String(text ?? "").toLowerCase().includes(query.trim().toLowerCase());

    function excerpt(text, query) {
      const start = query.trim() ? String(text).toLowerCase().indexOf(query.trim().toLowerCase()) : -1;
      if (start < 8) return text;
      const before = Array.from(text.slice(0, start)).slice(-4).join("");
      return `…${before}${text.slice(start)}`;
    }

    function entrySummary(entry, query = "") {
      const summary = { context: excerpt(entry.when, query), title: excerpt(entry.prefer, query) };
      if (!includesText(entry.prefer, query) && !includesText(entry.when, query)) {
        for (const field of ["over", "because", "exceptions"]) {
          const values = field === "exceptions" ? entry.exceptions ?? [] : [entry[field]];
          const hit = values.find(value => includesText(value, query));
          if (hit) return { ...summary, match: { field, text: excerpt(hit, query) } };
        }
      }
      return summary;
    }

    function activeResults(entries, filter) {
      const matches = filterEntries(entries, { ...filter, trialsOnly: false });
      const trials = matches.filter(entry => entry.status === "trial");
      return { rows: filter.trialsOnly ? trials : matches, trialCount: trials.length };
    }

    // The store unions exceptions but replaces other fields. Compare the resulting values.
    function changedFields(entry, patch) {
      const changes = [];
      // Like the store's canonicalFields, a global result always clears ownership.
      if ((patch.scope ?? entry.scope) === "global") patch = { ...patch, ownerId: null };
      for (const field of ["prefer", "when", "over", "because", "exceptions", "categories", "tier", "status", "ownerId"]) {
        if (!Object.hasOwn(patch, field)) continue;
        const before = entry[field], after = patch[field];
        if (field === "exceptions") {
          const additions = after.filter(value => !before?.includes(value));
          if (additions.length) changes.push({ field, after: additions });
        } else if (JSON.stringify(before) !== JSON.stringify(after)) changes.push({ field, before, after });
      }
      return changes;
    }

    function reviewQueue(entries, docs) {
      const pending = filterEntries(entries, { tab: "pending" });
      return [
        ...pending.filter(entry => entry.status === "candidate").map(entry => ({
          key: `candidate:${entry.entryId}`, kind: "candidate", entry, title: entry.prefer, ownerId: entry.ownerId,
        })),
        ...pending.flatMap(entry => !entry.userLocked ? [] : (entry.pendingSuggestions ?? []).map(suggestion => ({
          key: `update:${entry.entryId}:${suggestion.suggestionId}`, kind: "update", entry, suggestion,
          title: entry.prefer, ownerId: entry.ownerId, changes: changedFields(entry, suggestion.patch ?? {}),
        }))),
        ...docs.map(doc => ({ key: `doc:${doc.suggestionId}`, kind: "doc", doc, title: doc.title, ownerId: doc.ownerId })),
      ];
    }

    function filterReviews(queue, query) {
      return queue.filter(item => includesText(item.title, query) || (item.kind === "candidate" ? matchesQuery(item.entry, query) :
        item.kind === "doc" ? includesText(item.doc.content, query) || includesText(item.doc.targetDoc, query) :
          item.changes.some(change => includesText(change.text ?? change.after, query) || includesText(change.original ?? change.before, query))));
    }

    function filterHistory(history, query) {
      return history.filter(item => {
        const answers = item.state === "applied" ? item.finalAnswers : item.proposedAnswers;
        return includesText(item.rationale, query) || item.questions?.some(question => includesText(question.question, query) ||
          includesText(formatAnswerText(answers?.find(answer => answer.id === question.id)), query));
      });
    }

    function adjacentKey(before, current, after) {
      const index = before.indexOf(current);
      const remaining = new Set(after);
      return before.slice(index + 1).find(key => remaining.has(key)) ??
        before.slice(0, index).reverse().find(key => remaining.has(key)) ?? after[0] ?? null;
    }
    function badgeCountOf(overview) {
      const counts = overview?.counts;
      if (!counts || typeof counts !== "object") return 0;
      const num = (value) => (Number.isInteger(value) && value > 0 ? value : 0);
      return num(counts.trial) + num(counts.candidate) + num(counts.pendingSuggestions) + num(counts.docSuggestions);
    }

    function hotCardMetricsOf(hotCard) {
      if (!hotCard || typeof hotCard !== "object") return null;
      const { includedCount, pinnedCount, maxEntries, estimatedTokens, maxTokens } = hotCard;
      if (![includedCount, pinnedCount, maxEntries, estimatedTokens, maxTokens].every(value => Number.isSafeInteger(value) && value >= 0) ||
          maxEntries === 0 || maxTokens === 0 || pinnedCount > includedCount || includedCount > maxEntries || estimatedTokens > maxTokens) return null;
      const autoCount = includedCount - pinnedCount;
      const pinnedPct = (pinnedCount / maxEntries) * 100;
      const autoPct = (autoCount / maxEntries) * 100;
      return { includedCount, pinnedCount, autoCount, maxEntries, pinnedPct, autoPct, estimatedTokens, maxTokens };
    }

    function usageMetricsOf(entry) {
      const nonNeg = (value) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
      const applied = nonNeg(entry?.appliedCount);
      const recalled = nonNeg(entry?.recallCount);
      const overridden = nonNeg(entry?.overriddenCount);
      const total = applied + recalled + overridden;
      const max = Math.max(applied, recalled, overridden);
      const pct = (count) => (max > 0 ? Math.round((count / max) * 100) : 0);
      return {
        total,
        max,
        items: [
          { key: "applied", count: applied, pct: pct(applied) },
          { key: "recalled", count: recalled, pct: pct(recalled) },
          { key: "overridden", count: overridden, pct: pct(overridden) },
        ],
      };
    }

    function hasActiveFilter(filter) {
      if (!filter || typeof filter !== "object") return false;
      return Boolean(filter.trialsOnly || (filter.scope && filter.scope !== "all")) || [filter.category, filter.tier].some(value => value && value !== "all") ||
        (typeof filter.query === "string" && filter.query.trim().length > 0);
    }

    function categoryIconOf(category) {
      return TASTE_CATEGORIES.includes(category) ? `cat-${category}` : "cat-general";
    }

    const SYNC_EXPORTS = Object.freeze([
      { action: "export-markdown", method: "exportMarkdown", field: "markdown", mime: "text/markdown", label: "tasteSyncMarkdown", summary: "tasteSyncMarkdownSaved" },
      { action: "export-json", method: "exportJsonBackup", field: "json", mime: "application/json", label: "tasteSyncBackup", summary: "tasteSyncBackupSaved" },
      { action: "export-ops", method: "exportSyncOps", field: "jsonl", mime: "application/x-ndjson", label: "tasteSyncOps", summary: "tasteSyncOpsSaved" },
    ]);
    const SYNC_MAX_BYTES = 32 * 1024 * 1024;

    function downloadTasteExport(fileName, content, mime) {
      if (!globalThis.document?.body || typeof globalThis.Blob !== "function" || typeof globalThis.URL?.createObjectURL !== "function" || !fileName) return false;
      let href, link;
      try {
        href = globalThis.URL.createObjectURL(new globalThis.Blob([content], { type: `${mime};charset=utf-8` }));
        link = globalThis.document.createElement("a");
        link.href = href;
        link.download = fileName;
        globalThis.document.body.append(link);
        link.click();
        return true;
      } catch { return false; }
      finally {
        link?.remove?.();
        if (href) setTimeout(() => globalThis.URL.revokeObjectURL?.(href), 0);
      }
    }

    const NOTICE_KEYS = Object.freeze({
      trial_created: "tasteNoticeTrialCreated",
      trial_promoted: "tasteNoticeTrialPromoted",
      locked_suggestion: "tasteNoticeLockedSuggestion",
    });

    function validateEntryDraft(draft = {}) {
      const errors = {};
      const cleaned = {};
      for (const [field, max] of Object.entries(TUPLE_LIMITS)) {
        const raw = typeof draft[field] === "string" ? draft[field].trim() : "";
        if (!raw) errors[field] = "required";
        else if (raw.length > max) errors[field] = "tooLong";
        else if (raw.includes("\0")) errors[field] = "invalid";
        else cleaned[field] = raw;
      }
      const tier = TASTE_TIERS.includes(draft.tier) ? draft.tier : "auto";
      const rawCategories = Array.isArray(draft.categories) ? draft.categories.filter((item) => TASTE_CATEGORIES.includes(item)) : [];
      const categories = [...new Set(rawCategories.length > 0 ? rawCategories : ["general"])].sort();
      const rawExceptions = Array.isArray(draft.exceptions) ? draft.exceptions : [];
      const exceptions = [];
      for (const item of rawExceptions) {
        const text = typeof item === "string" ? item.trim() : "";
        if (!text) continue;
        if (text.length > 400 || text.includes("\0")) {
          errors.exceptions = "tooLong";
          break;
        }
        if (!exceptions.includes(text)) exceptions.push(text);
      }
      if (exceptions.length > 32) errors.exceptions = "tooMany";
      const ok = Object.keys(errors).length === 0;
      return {
        ok,
        errors,
        payload: ok
          ? {
              when: cleaned.when,
              prefer: cleaned.prefer,
              over: cleaned.over,
              because: cleaned.because,
              exceptions,
              categories,
              tier,
            }
          : null,
      };
    }

    function formatPromotionSnippet(entry, ownerName) {
      if (!entry || typeof entry !== "object") return "";
      const when = typeof entry.when === "string" ? entry.when.trim() : "";
      const prefer = typeof entry.prefer === "string" ? entry.prefer.trim() : "";
      const over = typeof entry.over === "string" ? entry.over.trim() : "";
      const because = typeof entry.because === "string" ? entry.because.trim() : "";
      const exceptions = Array.isArray(entry.exceptions) ? entry.exceptions.map((item) => String(item).trim()).filter(Boolean) : [];
      const categories = Array.isArray(entry.categories) ? entry.categories.filter((item) => TASTE_CATEGORIES.includes(item)) : [];
      const scopeTag = entry.ownerId === null ? "global" : ownerName ? `workspace (${ownerName})` : "workspace";
      const lines = [
        `### ${prefer || "Preference"}`,
        "",
        `- **Scope**: ${scopeTag}${categories.length ? ` · ${categories.join(", ")}` : ""}`,
        `- **When**: ${when}`,
        `- **Prefer**: ${prefer}`,
        `- **Over**: ${over}`,
        `- **Because**: ${because}`,
      ];
      if (exceptions.length) {
        lines.push("- **Exceptions**:");
        for (const item of exceptions) lines.push(`  - ${item}`);
      }
      return lines.join("\n");
    }

    function parseSidecarChain(text) {
      if (typeof text !== "string" || !text.trim()) return [];
      try {
        const parsed = JSON.parse(text);
        if (!Array.isArray(parsed)) return [];
        const out = [];
        for (const item of parsed) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const provider = typeof item.provider === "string" ? item.provider.trim() : "";
          const model = typeof item.model === "string" ? item.model.trim() : "";
          const reasoningEffort = typeof item.reasoningEffort === "string" ? item.reasoningEffort.trim() : "";
          out.push({ provider, model, reasoningEffort });
        }
        return out;
      } catch {
        return [];
      }
    }

    function serializeSidecarChain(rungs) {
      if (!Array.isArray(rungs)) return "";
      const normalized = [];
      for (const rung of rungs) {
        if (!rung || typeof rung !== "object") continue;
        const provider = typeof rung.provider === "string" ? rung.provider.trim() : "";
        const model = typeof rung.model === "string" ? rung.model.trim() : "";
        if (!provider || !model) continue;
        const reasoningEffort = typeof rung.reasoningEffort === "string" ? rung.reasoningEffort.trim() : "";
        normalized.push(reasoningEffort ? { provider, model, reasoningEffort } : { provider, model });
      }
      return normalized.length === 0 ? "" : JSON.stringify(normalized);
    }

    function formatAnswerText(answer) {
      if (!answer || typeof answer !== "object") return "";
      const selected = Array.isArray(answer.selected) ? answer.selected.filter((item) => typeof item === "string" && item.trim()) : [];
      const custom = typeof answer.custom === "string" && answer.custom.trim() ? [answer.custom.trim()] : [];
      return [...selected, ...custom].join(", ");
    }

    function answersToDraftMap(questions, proposedAnswers) {
      const list = Array.isArray(questions) ? questions : [];
      const proposed = Array.isArray(proposedAnswers) ? proposedAnswers : [];
      const map = {};
      for (const question of list) {
        if (!question?.id) continue;
        const match = proposed.find((item) => item?.id === question.id);
        const selected = Array.isArray(match?.selected) ? match.selected.filter((item) => typeof item === "string") : [];
        const hasCustom = typeof match?.custom === "string" && match.custom.length > 0;
        map[question.id] = hasCustom ? { selected: [], custom: match.custom } : { selected };
      }
      return map;
    }

    function remainingSecondsOf(graceDeadlineAt, now = Date.now()) {
      if (!Number.isFinite(graceDeadlineAt) || !Number.isFinite(now)) return 0;
      return Math.max(0, Math.ceil((graceDeadlineAt - now) / 1000));
    }

    function progressRatioOf(graceDeadlineAt, graceMs, now = Date.now()) {
      if (!Number.isFinite(graceDeadlineAt) || !Number.isFinite(graceMs) || graceMs <= 0 || !Number.isFinite(now)) return 0;
      return Math.max(0, Math.min(1, (graceDeadlineAt - now) / graceMs));
    }

    const dictionaries = {
      en: {
        tasteHistoryFailed: "Auto-answer history could not be loaded.",
        tasteHistoryLoading: "Loading auto-answer history…",
        tasteMatching: "Matching workspaces…",
        tasteMatchingFailed: "Workspace matching is unavailable. Confirmed links still apply.",
        tasteStorageFailed: "Preference storage is unavailable.",
        tasteInventoryFailed: "Local workspaces could not be loaded.",
        tasteScopeLoading: "Reading workspace scope…",
        tasteOverviewFailed: "Session scope could not be loaded.",
        tasteNotificationsFailed: "Notifications could not be loaded.",
        tasteToggleLoading: "Reading auto-answer…",
        tasteWriteUnknown: "Change pending confirmation. Refresh won’t resubmit.",
        tasteLegacyLoading: "Checking legacy preferences…",
        tasteLegacyFailed: "Legacy preferences could not be read.",
        tasteNotifications: "Notifications · {count}",
        tasteLocate: "View",
        tasteMissing: "This item is no longer available.",
        tasteRestoreFilters: "Restore filters",
        tasteOutside: "Saved outside the current results.",
        tasteSavedRefresh: "Saved. Refresh to see the latest results.",
        tasteRefresh: "Refresh",
        tasteTrialsOnly: "Trials only · {count}",
        tasteTrialActive: "Trial · Active in its assigned scope",
        tasteMatches: "Matches: {count}",
        tasteNoMatches: "No matches. Try changing your filters.",
        tasteSearchPending: "Search proposals and documents…",
        tasteSearchInactive: "Search disabled preferences and topics…",
        tasteSearchHistory: "Search questions, answers or reasons…",
        tasteLoadedHistory: "Search covers the latest {count} loaded records (up to 100).",
        tasteRemoveFilter: "Remove {value}",
        tasteEditRow: "Edit: {title}",
        tasteMore: "More",
        tasteRowHint: "Use Up and Down to move, Enter to open.",
        tasteUpdate: "Update",
        tasteDocument: "Document",
        tasteNotActive: "Not active",
        tasteNotMerged: "Not merged · Original: {status}",
        tasteEntrySources: "Preference sources",
        tasteSame: "These changes already match the preference.",
        tasteFieldStatus: "Status",
        tasteUsage: "Usage",
        tasteCurrentScope: "{name} (current)",
        tasteRemoved: "Removed from these results.",
        tastePageTitle: "Preferences & Taste",
        tastePageSummaryGlobal: "Session uses global preferences",
        tastePageSummaryWorkspace: "Session uses global + {name}",
        tastePageSummaryAll: "Manage preferences across workspaces",
        tasteNewPreference: "+ New preference",
        tasteLoading: "Loading preferences…",
        tasteLoadFailed: "Preferences could not be loaded.",
        tasteRetry: "Retry",
        tasteActionFailed: "That change could not be saved.",
        tasteConfirmChanged: "This preference changed or was removed. Review the latest version and confirm again if available.",
        tasteRevisionConflict: "This preference changed elsewhere. Reopen it before saving.",
        tasteDialogFailed: "The confirmation dialog could not be opened.",
        tasteTabActive: "Active",
        tasteTabPending: "Pending review",
        tasteTabInactive: "Disabled & suppressed",
        tasteLegacyBannerTitle: "Import preferences from Decision Assistant",
        tasteLegacyBannerBody: "Found {count} preference(s) in your previous Decision Assistant database. Import copies them safely without changing the original database.",
        tasteLegacyImportButton: "Import from Decision Assistant",
        tasteLegacyConfirmTitle: "Import from Decision Assistant?",
        tasteLegacyConfirmBody: "Weir will read your previous Decision Assistant database in read-only mode and add matching preferences here. The original database file is left untouched, and importing again will not create duplicates.",
        tasteLegacyConfirmAction: "Import now",
        tasteLegacyResult: "Imported {imported} preference(s) ({skipped} already present).",
        tasteDecayTitle: "Preferences to review ({count})",
        tasteDecayOverridden: "Overridden {count} times",
        tasteDecayUnused: "Not used in {days} days",
        tasteSyncMarkdown: "Export Markdown",
        tasteSyncBackup: "Export JSON backup",
        tasteSyncOps: "Export sync ops (JSONL)",
        tasteSyncMarkdownSaved: "Saved {fileName} ({entryCount} preferences).",
        tasteSyncBackupSaved: "Saved {fileName} ({entries} preferences, {revisions} revisions, {suppressions} suppressions).",
        tasteSyncOpsSaved: "Saved {fileName} ({opCount} operations).",
        tasteSyncPreview: "Export preview",
        tasteSyncCopy: "Copy export",
        tasteSyncOpenImport: "Import sync ops (JSONL)",
        tasteSyncSubmit: "Confirm import",
        tasteSyncFile: "No file selected",
        tasteSyncPaste: "Or paste a sync package (JSONL)",
        tasteSyncImported: "Created {created}, merged {merged}, skipped {skipped}, protected by user lock {protectedCount}.",
        tasteSyncInvalid: "This sync package is invalid. No preferences were changed.",
        tasteSyncFileFailed: "Couldn't read the selected file.",
        tasteSyncTooLarge: "The sync package must be 32 MiB or smaller.",
        tasteSyncExportTooLarge: "The export exceeds 32 MiB.",
        tasteSyncWriteFailed: "Couldn't save the export. Check that the export folder is writable.",
        tasteNoticeTitle: "Preference updates",
        tasteNoticeTrialCreated: "New trial preference: {summary}",
        tasteNoticeTrialPromoted: "Repeated preference now in trial: {summary}",
        tasteNoticeLockedSuggestion: "Suggested change to a protected preference: {summary}",
        tasteNoticeAck: "Dismiss notification",
        tasteSourcesLoading: "Loading excerpts…",
        tasteSourcesFailed: "Source excerpts could not be loaded.",
        tasteNoSources: "No source excerpts for this preference.",
        tasteKeepAndPromote: "Keep & promote",
        tasteWithdrawAndSuppress: "Withdraw & suppress",
        tasteSuppressConfirmBody: "Weir will stop applying this preference and avoid suggesting it again. You can lift the suppression later.",
        tasteEdit: "Edit",
        tasteFilterScope: "Scope",
        tasteFilterScopeAll: "All workspaces & global",
        tasteFilterCategory: "Category",
        tasteFilterCategoryAll: "All categories",
        tasteFilterTier: "Priority",
        tasteFilterTierAll: "All priorities",
        tasteFilterSearch: "Search",
        tasteFilterSearchPlaceholder: "Search preferences…",
        tasteBackToList: "Back to list",
        tasteEmptyActive: "No active preferences match these filters yet.",
        tasteEmptyPending: "Nothing waiting for your review right now.",
        tasteEmptyInactive: "No disabled preferences or suppressed topics.",
        tasteReadOver: "Compared with",
        tasteReadPrefer: "Prefer",
        tasteFieldWhen: "When",
        tasteFieldWhenHint: "Describe the situation where this preference applies.",
        tasteFieldPrefer: "Prefer",
        tasteFieldPreferHint: "State the approach you want Weir to choose.",
        tasteFieldOver: "Over",
        tasteFieldOverHint: "State the reasonable alternative you want to avoid.",
        tasteFieldBecause: "Because",
        tasteFieldBecauseHint: "Explain the principle behind this preference.",
        tasteFieldExceptions: "Exceptions",
        tasteFieldExceptionsHint: "Cases where this preference should not apply.",
        tasteAddException: "Add exception",
        tasteRemoveException: "Remove",
        tasteExceptionPlaceholder: "Describe an exception…",
        tasteExceptionNumber: "Exception {number}",
        tasteFieldScope: "Applies to",
        tasteScopeGlobal: "Global",
        tasteScopeWorkspace: "Workspace",
        tasteScopeWorkspaceHint: "Add a folder as a workspace in Harness to use it here.",
        tasteScopePending: "{name} (not associated)",
        tasteScopeMissing: "Workspace no longer available",
        tasteFieldCategories: "Categories",
        tasteFieldTier: "Placement",
        tasteTierHot: "Pinned to core card",
        tasteTierAuto: "Automatic",
        tasteTierWarm: "Recall on demand",
        tasteStatusActive: "Active",
        tasteStatusTrial: "Trial",
        tasteStatusCandidate: "Candidate",
        tasteStatusDisabled: "Disabled",
        tasteStatusRejected: "Suppressed",
        tasteCatArchitecture: "Architecture",
        tasteCatUi: "UI",
        tasteCatCoding: "Coding",
        tasteCatWriting: "Writing",
        tasteCatWorkflow: "Workflow",
        tasteCatCommunication: "Communication",
        tasteCatGeneral: "General",
        tasteLockedBadge: "Protected by your edits",
        tasteDisable: "Disable",
        tasteReenable: "Re-enable",
        tastePromoteDocHint: "Copy this Markdown block into AGENTS.md or docs/design.md when a preference becomes a shared team convention.",
        tasteCopySnippet: "Copy Markdown",
        tasteCopied: "Copied",
        tasteCopyManually: "Clipboard unavailable. Select the Markdown to copy it manually.",
        tasteRevisionsLoading: "Loading revisions…",
        tasteRevisionsEmpty: "No earlier revisions yet.",
        tasteRevisionLabel: "Revision {revision}",
        tasteActorUser: "You",
        tasteActorAutoExtract: "Auto-captured",
        tasteActorAutoRefine: "Auto-refined",
        tasteActorMigration: "Imported",
        tasteActorSync: "Synced",
        tasteRestoreRevision: "Restore this version",
        tasteRestoreConfirmTitle: "Restore earlier version?",
        tasteRestoreConfirmBody: "This creates a new revision matching revision {revision}. Earlier revisions remain preserved.",
        tasteRestoreConfirmAction: "Restore",
        tasteDeletePermanent: "Delete permanently",
        tasteDeleteConfirmTitle: "Delete preference permanently?",
        tasteDeleteConfirmBody: "This removes the preference and its history from this device. This cannot be undone.",
        tasteDeleteConfirmAction: "Delete permanently",
        tasteCancel: "Cancel",
        tasteSave: "Save",
        tasteSaving: "Saving…",
        tasteCreateHeading: "New preference",
        tasteEditHeading: "Edit preference",
        tasteUnsavedTitle: "Discard unsaved changes?",
        tasteUnsavedBody: "You have edits that have not been saved yet.",
        tasteUnsavedConfirm: "Discard changes",
        tasteCharCount: "{count}/{max}",
        tasteErrRequired: "This field is required.",
        tasteErrTooLong: "Exceeds the maximum length.",
        tasteErrInvalid: "Contains unsupported characters.",
        tasteErrTooManyExceptions: "At most 32 exceptions are allowed.",
        tasteErrWorkspaceUnavailable: "That workspace is no longer available. Choose another scope.",
        tastePendingCandidatesTitle: "Suggested preferences",
        tastePendingSuggestionsTitle: "Suggested updates for locked preferences",
        tasteDocSuggestionsTitle: "Suggested project documentation",
        tasteDocTargetLabel: "Suggested file",
        tasteDocMarkHandled: "Mark handled",
        tasteDocCopy: "Copy Markdown",
        tasteAdopt: "Adopt",
        tasteEditAndAdopt: "Edit & adopt",
        tasteDismissAndSuppress: "Dismiss & suppress",
        tasteMergeSuggestion: "Merge suggestion",
        tasteIgnoreSuggestion: "Ignore",
        tasteSuggestionProposedExceptions: "Suggested exceptions",
        tasteSuggestionProposedUpdate: "Suggested change",
        tasteDisabledSectionTitle: "Disabled preferences",
        tasteSuppressionsSectionTitle: "Suppressed topics",
        tasteSuppressionsHint: "Suppressed topics will not be auto-suggested again.",
        tasteRemoveSuppression: "Lift suppression",
        tasteTabHistory: "Auto-answer history",
        tasteEmptyHistory: "No auto-answer history yet.",
        tasteHistoryCurrentSession: "Current session",
        tasteHistoryJumpPreference: "Open preference",
        tasteToggleOn: "Auto-answer: On",
        tasteToggleOff: "Auto-answer: Off",
        tasteToggleTitleOn: "Auto-answer is on for this session. Click to turn off.",
        tasteToggleTitleOff: "Auto-answer is off for this session. Click to turn on.",
        tasteToggleLabel: "Session auto-answer",
        tasteToggleError: "Auto-answer toggle failed. Click to retry.",
        tasteCardHeaderCountdown: "Drafted from your preferences",
        tasteCardHeaderHeld: "Paused — your decision",
        tasteCardHeaderApplied: "Auto-answered from your preferences",
        tasteCardHeaderCancelled: "Auto-answer cancelled",
        tasteCardHeaderInterrupted: "Auto-answer interrupted",
        tasteCardStateCountdown: "Applying in {seconds}s",
        tasteCardStateHeld: "Paused",
        tasteCardStateApplied: "Applied",
        tasteCardStateCancelled: "Cancelled",
        tasteCardStateInterrupted: "Interrupted",
        tasteCardApplyNow: "Apply now ({seconds}s)",
        tasteCardApplyNowZero: "Apply now",
        tasteCardStopHold: "Stop — let me decide",
        tasteCardHeldCaption: "Countdown permanently stopped. Submit whenever you are ready.",
        tasteCardCountdownProgress: "Auto-answer countdown: {seconds} seconds remaining",
        tasteCardUpdateTaste: "Also update matching preferences from this choice",
        tasteCardSubmitHeld: "Submit decision",
        tasteCardSubmitting: "Submitting…",
        tasteCardRationale: "Why",
        tasteCardCited: "Matched preferences",
        tasteCardNoAnswer: "No answer",
        tasteCardAcknowledge: "Looks right",
        tasteCardAcknowledgePromote: "Approve & promote trial",
        tasteCardCorrect: "Correct this",
        tasteCardCorrectLabel: "What should Weir have chosen instead?",
        tasteCardCorrectPlaceholder: "Describe what to do differently next time…",
        tasteCardCorrectSubmit: "Send correction",
        tasteCardCorrectDelivered: "Correction sent to the session and queued for your preferences.",
        tasteCardCorrectRecorded: "Correction recorded for your preferences.",
        tasteCardFeedbackAcknowledged: "Approved",
        tasteCardFeedbackCorrected: "Corrected",
        tasteCardFeedbackOverridden: "Edited by you",
        tasteCardCustomAnswer: "Custom answer",
        tasteCardCustomAnswerPlaceholder: "Write your own answer…",
        tasteCardAnswersIncomplete: "Answer every question before submitting.",
        tasteCardConflict: "This auto-answer card already changed state.",
        tasteCardReadFailed: "Auto-answer card could not be loaded.",
        tasteCardActionFailed: "Action could not be completed. Please try again.",
        tasteSyncButton: "Data & Sync",
        tasteSyncDialogTitle: "Data & Sync",
        tasteSyncDialogDesc: "Export backups, exchange sync packages, or associate preferences with a workspace on this device.",
        tasteBindings: "Workspace associations",
        tasteBindingPending: "Workspace associations · {count} group(s) not associated",
        tasteBindingGroup: "Preference group",
        tasteBindingGroupCount: "{name} · {count} preference(s)",
        tasteBindingCurrent: "Currently associated with {workspace} on this device.",
        tasteBindingPendingHint: "This group won’t be used in any workspace until you associate it.",
        tasteBindingTarget: "Local workspace",
        tasteBindingChoose: "Choose a workspace",
        tasteBindingAction: "Associate on this device",
        tasteBindingConfirmTitle: "Change workspace association?",
        tasteBindingConfirm: "Change association",
        tasteBindingMove: "Associate “{group}” with {workspace} on this device.",
        tasteBindingRelease: "{workspace} will stop using this group.",
        tasteBindingDisplace: "“{group}” will no longer be associated. Its preferences are kept.",
        tasteBindingSaved: "“{group}” is now associated with {workspace}.",
        tasteBindingStale: "The association changed. Review the current choices and try again.",
        tasteBindingWorkspaceMissing: "That workspace is no longer available. Choose another workspace.",
        tasteBindingGroupMissing: "That preference group is no longer available.",
        tasteClose: "Close",
        tasteHotCardLabel: "Core card",
        tasteHotCardRatio: "{included}/{max}",
        tasteHotCardTooltip: "{included} of {max} entries active in Core Card ({pinned} pinned) · ~{tokens}/{maxTokens} tokens",
        tasteClearFilters: "Clear filters",
        tasteEmptyNoEntries: "No preferences yet. Create one or keep chatting to let Weir learn naturally.",
        tasteFilterMore: "More filters",
        tasteSearchClear: "Clear search",
        tasteDecayBadge: "Needs review",
        tasteUsageEmpty: "No usage recorded yet",
        tasteUsageApplied: "Applied",
        tasteUsageRecalled: "Recalled",
        tasteUsageOverridden: "Overridden",
        tasteTierShortHot: "Pinned",
        tasteTierShortAuto: "Auto",
        tasteTierShortWarm: "On demand",
        tasteTierChangedAnnounce: "Moved to {tier}",
        tasteDrawerSources: "Sources",
        tasteDrawerRevisions: "History (v{count})",
        tasteDrawerDoc: "Doc snippet",
        tasteHistoryProposedLabel: "Proposed answer",
        tasteHistoryAppliedLabel: "Applied answer",
        tasteHistoryQuestionCount: "{count} questions",
        tasteHistoryStatePending: "Awaiting application",
        tasteHistoryStateUnknown: "Unknown status",
        tasteCandidateProposal: "Proposed preference",
        tasteLegacyReviewButton: "Review import",
      },
      zh: {
        tasteHistoryFailed: "代答记录加载失败。",
        tasteHistoryLoading: "正在读取代答记录…",
        tasteMatching: "正在匹配工作区…",
        tasteMatchingFailed: "工作区匹配暂不可用，已确认的关联仍生效。",
        tasteStorageFailed: "偏好存储暂不可用。",
        tasteInventoryFailed: "本机工作区读取失败。",
        tasteScopeLoading: "正在读取工作区范围…",
        tasteOverviewFailed: "会话范围读取失败。",
        tasteNotificationsFailed: "通知读取失败。",
        tasteToggleLoading: "正在读取自动代答…",
        tasteWriteUnknown: "更改结果待核对，刷新不会重复提交。",
        tasteLegacyLoading: "正在检查旧版偏好…",
        tasteLegacyFailed: "旧版偏好读取失败。",
        tasteNotifications: "通知 {count}",
        tasteLocate: "查看",
        tasteMissing: "找不到该条目，可能已被移除。",
        tasteRestoreFilters: "恢复筛选",
        tasteOutside: "已保存，不在当前筛选结果中。",
        tasteSavedRefresh: "已保存，请刷新查看最新结果。",
        tasteRefresh: "刷新",
        tasteTrialsOnly: "只看试运行 {count}",
        tasteTrialActive: "试运行 · 已在所属范围生效",
        tasteMatches: "匹配 {count} 条",
        tasteNoMatches: "没有匹配项，请调整筛选条件。",
        tasteSearchPending: "搜索建议或文档…",
        tasteSearchInactive: "搜索停用偏好或抑制主题…",
        tasteSearchHistory: "搜索问题、回答或依据…",
        tasteLoadedHistory: "仅搜索最近加载的 {count} 条记录（最多 100 条）。",
        tasteRemoveFilter: "移除「{value}」",
        tasteEditRow: "编辑：{title}",
        tasteMore: "更多",
        tasteRowHint: "上下键移动，回车打开详情。",
        tasteUpdate: "修订建议",
        tasteDocument: "文档建议",
        tasteNotActive: "未生效",
        tasteNotMerged: "未合并 · 原偏好：{status}",
        tasteEntrySources: "偏好来源摘录",
        tasteSame: "建议内容与当前偏好一致。",
        tasteFieldStatus: "状态",
        tasteUsage: "使用情况",
        tasteCurrentScope: "{name}（当前）",
        tasteRemoved: "已移出当前结果。",
        tastePageTitle: "偏好与品味",
        tastePageSummaryGlobal: "会话使用全局偏好",
        tastePageSummaryWorkspace: "会话使用全局偏好与「{name}」",
        tastePageSummaryAll: "管理所有工作区的偏好",
        tasteNewPreference: "+ 新建偏好",
        tasteLoading: "正在加载偏好与品味…",
        tasteLoadFailed: "偏好与品味加载失败。",
        tasteRetry: "重试",
        tasteActionFailed: "更改未能保存，请重试。",
        tasteConfirmChanged: "这条偏好已更改或移除。如仍可用，请查看最新版本后重新确认。",
        tasteRevisionConflict: "这条偏好已在其他位置更新。请重新打开后再保存。",
        tasteDialogFailed: "无法打开确认对话框。",
        tasteTabActive: "生效中",
        tasteTabPending: "待确认",
        tasteTabInactive: "已停用与抑制",
        tasteLegacyBannerTitle: "从旧决策助手导入偏好",
        tasteLegacyBannerBody: "在旧版决策助手数据库中发现 {count} 条偏好记录。导入采用只读方式，不会修改原数据库文件。",
        tasteLegacyImportButton: "从旧决策助手导入",
        tasteLegacyConfirmTitle: "确认从旧决策助手导入？",
        tasteLegacyConfirmBody: "Weir 将以只读方式读取旧版决策助手数据库，并将符合条件的偏好导入此处。原数据库文件保持完整不变，重复导入不会产生重复条目。",
        tasteLegacyConfirmAction: "开始导入",
        tasteLegacyResult: "已导入 {imported} 条偏好（跳过 {skipped} 条已存在记录）。",
        tasteDecayTitle: "建议检视的偏好（{count} 条）",
        tasteDecayOverridden: "已被纠正 {count} 次",
        tasteDecayUnused: "已有 {days} 天未使用",
        tasteSyncMarkdown: "导出 Markdown",
        tasteSyncBackup: "导出 JSON 备份",
        tasteSyncOps: "导出同步变更包 (JSONL)",
        tasteSyncMarkdownSaved: "已保存 {fileName}（{entryCount} 条偏好）。",
        tasteSyncBackupSaved: "已保存 {fileName}（{entries} 条偏好、{revisions} 条修订、{suppressions} 条抑制）。",
        tasteSyncOpsSaved: "已保存 {fileName}（{opCount} 条变更）。",
        tasteSyncPreview: "导出预览",
        tasteSyncCopy: "复制导出内容",
        tasteSyncOpenImport: "导入同步变更包 (JSONL)",
        tasteSyncSubmit: "确认导入",
        tasteSyncFile: "未选择文件",
        tasteSyncPaste: "或粘贴同步变更包 (JSONL)",
        tasteSyncImported: "已新建 {created}、合并 {merged}、跳过 {skipped}、用户锁保护 {protectedCount}。",
        tasteSyncInvalid: "同步变更包无效，未修改任何偏好。",
        tasteSyncFileFailed: "无法读取所选文件。",
        tasteSyncTooLarge: "同步变更包不能超过 32 MiB。",
        tasteSyncExportTooLarge: "导出内容超过 32 MiB。",
        tasteSyncWriteFailed: "无法保存导出文件，请检查导出文件夹是否可写。",
        tasteNoticeTitle: "偏好更新",
        tasteNoticeTrialCreated: "新偏好开始试运行：{summary}",
        tasteNoticeTrialPromoted: "反复确认的偏好开始试运行：{summary}",
        tasteNoticeLockedSuggestion: "受保护偏好有更新建议：{summary}",
        tasteNoticeAck: "关闭通知",
        tasteSourcesLoading: "正在加载摘录…",
        tasteSourcesFailed: "来源摘录加载失败。",
        tasteNoSources: "这条偏好暂无来源摘录。",
        tasteKeepAndPromote: "保留转正",
        tasteWithdrawAndSuppress: "撤回并抑制",
        tasteSuppressConfirmBody: "这条偏好将不再生效，Weir 也不会再次建议它。你可以之后解除抑制。",
        tasteEdit: "编辑",
        tasteFilterScope: "范围",
        tasteFilterScopeAll: "全部工作区与全局",
        tasteFilterCategory: "领域",
        tasteFilterCategoryAll: "全部领域",
        tasteFilterTier: "层级",
        tasteFilterTierAll: "全部层级",
        tasteFilterSearch: "搜索",
        tasteFilterSearchPlaceholder: "搜索偏好…",
        tasteBackToList: "返回列表",
        tasteEmptyActive: "当前筛选条件下暂无生效中的偏好。",
        tasteEmptyPending: "当前没有待确认的偏好或建议。",
        tasteEmptyInactive: "暂无已停用的偏好或抑制记录。",
        tasteReadOver: "相较于",
        tasteReadPrefer: "更偏好",
        tasteFieldWhen: "适用情境",
        tasteFieldWhenHint: "描述这条偏好在什么情况下适用。",
        tasteFieldPrefer: "偏好做法",
        tasteFieldPreferHint: "写明你希望 Weir 优先采取的做法。",
        tasteFieldOver: "相较于",
        tasteFieldOverHint: "写明同样合理但你更不希望采用的对立做法。",
        tasteFieldBecause: "背后理由",
        tasteFieldBecauseHint: "说明这条偏好背后的原则或取舍依据。",
        tasteFieldExceptions: "例外情形",
        tasteFieldExceptionsHint: "这条偏好不适用的特殊情况。",
        tasteAddException: "添加例外",
        tasteRemoveException: "移除",
        tasteExceptionPlaceholder: "描述一种例外情况…",
        tasteExceptionNumber: "例外 {number}",
        tasteFieldScope: "生效范围",
        tasteScopeGlobal: "全局",
        tasteScopeWorkspace: "工作区",
        tasteScopeWorkspaceHint: "请先在 Harness 中将文件夹添加为工作区。",
        tasteScopePending: "{name}（待关联）",
        tasteScopeMissing: "工作区已不可用",
        tasteFieldCategories: "领域标签",
        tasteFieldTier: "调度层级",
        tasteTierHot: "置顶到核心品味卡",
        tasteTierAuto: "自动调度",
        tasteTierWarm: "按需召回",
        tasteStatusActive: "生效中",
        tasteStatusTrial: "试运行",
        tasteStatusCandidate: "候选",
        tasteStatusDisabled: "已停用",
        tasteStatusRejected: "已抑制",
        tasteCatArchitecture: "架构",
        tasteCatUi: "界面",
        tasteCatCoding: "编码",
        tasteCatWriting: "写作",
        tasteCatWorkflow: "工作流",
        tasteCatCommunication: "沟通",
        tasteCatGeneral: "通用",
        tasteLockedBadge: "受手动编辑保护",
        tasteDisable: "停用",
        tasteReenable: "重新启用",
        tastePromoteDocHint: "当一条偏好上升为团队共享规范时，可复制下方 Markdown 片段粘贴到 AGENTS.md 或 docs/design.md。",
        tasteCopySnippet: "复制 Markdown",
        tasteCopied: "已复制",
        tasteCopyManually: "剪贴板不可用。请选中 Markdown 并手动复制。",
        tasteRevisionsLoading: "正在读取修订历史…",
        tasteRevisionsEmpty: "暂无更早的修订记录。",
        tasteRevisionLabel: "第 {revision} 版",
        tasteActorUser: "手动修改",
        tasteActorAutoExtract: "自动捕获",
        tasteActorAutoRefine: "自动细化",
        tasteActorMigration: "迁移导入",
        tasteActorSync: "同步合入",
        tasteRestoreRevision: "恢复到此版本",
        tasteRestoreConfirmTitle: "确认恢复到此版本？",
        tasteRestoreConfirmBody: "这将基于第 {revision} 版生成一条新的修订，历史版本会完整保留。",
        tasteRestoreConfirmAction: "确认恢复",
        tasteDeletePermanent: "永久删除",
        tasteDeleteConfirmTitle: "确认永久删除这条偏好？",
        tasteDeleteConfirmBody: "此操作会从本机彻底移除该偏好及其修订历史，且无法撤销。",
        tasteDeleteConfirmAction: "永久删除",
        tasteCancel: "取消",
        tasteSave: "保存",
        tasteSaving: "保存中…",
        tasteCreateHeading: "新建偏好",
        tasteEditHeading: "编辑偏好",
        tasteUnsavedTitle: "放弃未保存的更改？",
        tasteUnsavedBody: "你有尚未保存的编辑内容。",
        tasteUnsavedConfirm: "放弃更改",
        tasteCharCount: "{count}/{max}",
        tasteErrRequired: "请填写此项内容。",
        tasteErrTooLong: "已超过字数上限。",
        tasteErrInvalid: "包含不支持的字符。",
        tasteErrTooManyExceptions: "最多只能添加 32 条例外。",
        tasteErrWorkspaceUnavailable: "该工作区已不可用，请重新选择适用范围。",
        tastePendingCandidatesTitle: "待确认的偏好候选",
        tastePendingSuggestionsTitle: "针对已锁定偏好的更新建议",
        tasteDocSuggestionsTitle: "建议写入项目文档",
        tasteDocTargetLabel: "建议文件",
        tasteDocMarkHandled: "已处理",
        tasteDocCopy: "复制 Markdown",
        tasteAdopt: "采纳",
        tasteEditAndAdopt: "编辑后采纳",
        tasteDismissAndSuppress: "忽略并抑制",
        tasteMergeSuggestion: "合并建议",
        tasteIgnoreSuggestion: "忽略",
        tasteSuggestionProposedExceptions: "建议补充的例外",
        tasteSuggestionProposedUpdate: "建议更新内容",
        tasteDisabledSectionTitle: "已停用的偏好",
        tasteSuppressionsSectionTitle: "已抑制的主题",
        tasteSuppressionsHint: "已抑制的主题不会再被后台自动推荐。",
        tasteRemoveSuppression: "解除抑制",
        tasteTabHistory: "代答记录",
        tasteEmptyHistory: "暂无自动代答记录。",
        tasteHistoryCurrentSession: "当前会话",
        tasteHistoryJumpPreference: "查看该偏好",
        tasteToggleOn: "自动代答：开",
        tasteToggleOff: "自动代答：关",
        tasteToggleTitleOn: "当前会话已开启自动代答，点击关闭",
        tasteToggleTitleOff: "当前会话已关闭自动代答，点击开启",
        tasteToggleLabel: "本会话自动代答",
        tasteToggleError: "自动代答开关同步失败，点击重试",
        tasteCardHeaderCountdown: "已按你的偏好拟定回答",
        tasteCardHeaderHeld: "已暂停 — 由你决定",
        tasteCardHeaderApplied: "已按你的偏好自动回答",
        tasteCardHeaderCancelled: "自动代答已取消",
        tasteCardHeaderInterrupted: "自动代答已中断",
        tasteCardStateCountdown: "{seconds} 秒后应用",
        tasteCardStateHeld: "已暂停",
        tasteCardStateApplied: "已应用",
        tasteCardStateCancelled: "已取消",
        tasteCardStateInterrupted: "已中断",
        tasteCardApplyNow: "立即应用 ({seconds}s)",
        tasteCardApplyNowZero: "立即应用",
        tasteCardStopHold: "停下，由我决定",
        tasteCardHeldCaption: "倒计时已永久停止，由你决定何时提交。",
        tasteCardCountdownProgress: "自动代答倒计时：剩余 {seconds} 秒",
        tasteCardUpdateTaste: "顺便据此更新对应品味",
        tasteCardSubmitHeld: "提交决定",
        tasteCardSubmitting: "正在提交…",
        tasteCardRationale: "依据",
        tasteCardCited: "命中的偏好",
        tasteCardNoAnswer: "未作答",
        tasteCardAcknowledge: "认可",
        tasteCardAcknowledgePromote: "认可并转正试运行偏好",
        tasteCardCorrect: "事后纠正",
        tasteCardCorrectLabel: "说说你希望 Weir 怎么处理",
        tasteCardCorrectPlaceholder: "描述下次遇到这类情况应如何选择…",
        tasteCardCorrectSubmit: "发送纠正",
        tasteCardCorrectDelivered: "纠偏已发送到当前会话，并已纳入偏好更新。",
        tasteCardCorrectRecorded: "纠偏已记录并纳入偏好更新。",
        tasteCardFeedbackAcknowledged: "已认可",
        tasteCardFeedbackCorrected: "已纠正",
        tasteCardFeedbackOverridden: "已由你改选",
        tasteCardCustomAnswer: "自定义回答",
        tasteCardCustomAnswerPlaceholder: "输入自定义回答…",
        tasteCardAnswersIncomplete: "请先完成所有问题再提交。",
        tasteCardConflict: "这张反悔卡状态已更新。",
        tasteCardReadFailed: "反悔卡加载失败。",
        tasteCardActionFailed: "操作未能完成，请重试。",
        tasteSyncButton: "数据与同步",
        tasteSyncDialogTitle: "数据与同步",
        tasteSyncDialogDesc: "导出备份、交换同步变更包，或将偏好关联到本机工作区。",
        tasteBindings: "工作区关联",
        tasteBindingPending: "工作区关联 · {count} 个偏好组待关联",
        tasteBindingGroup: "偏好组",
        tasteBindingGroupCount: "{name} · {count} 条偏好",
        tasteBindingCurrent: "已关联到本机工作区「{workspace}」。",
        tasteBindingPendingHint: "关联前，此偏好组不会在任何工作区生效。",
        tasteBindingTarget: "本机工作区",
        tasteBindingChoose: "请选择工作区",
        tasteBindingAction: "关联到本机工作区",
        tasteBindingConfirmTitle: "更改工作区关联？",
        tasteBindingConfirm: "更改关联",
        tasteBindingMove: "在本机将「{group}」关联到「{workspace}」。",
        tasteBindingRelease: "「{workspace}」将不再使用此偏好组。",
        tasteBindingDisplace: "「{group}」将变为待关联，组内偏好会保留。",
        tasteBindingSaved: "已将「{group}」关联到「{workspace}」。",
        tasteBindingStale: "关联已发生变化。请检查当前选择后重试。",
        tasteBindingWorkspaceMissing: "该工作区已不可用，请重新选择工作区。",
        tasteBindingGroupMissing: "该偏好组已不可用。",
        tasteClose: "关闭",
        tasteHotCardLabel: "核心品味卡",
        tasteHotCardRatio: "{included}/{max}",
        tasteHotCardTooltip: "核心品味卡已装载 {included}/{max} 条（手动置顶 {pinned} 条）· 约 {tokens}/{maxTokens} tokens",
        tasteClearFilters: "清空筛选",
        tasteEmptyNoEntries: "还没有生效中的偏好。你可以手动新建，或在日常对话中让 Weir 自然沉淀。",
        tasteFilterMore: "筛选",
        tasteSearchClear: "清空搜索",
        tasteDecayBadge: "建议检视",
        tasteUsageEmpty: "尚无使用记录",
        tasteUsageApplied: "已生效",
        tasteUsageRecalled: "已召回",
        tasteUsageOverridden: "被纠正",
        tasteTierShortHot: "置顶核心",
        tasteTierShortAuto: "自动",
        tasteTierShortWarm: "按需",
        tasteTierChangedAnnounce: "已切换为「{tier}」",
        tasteDrawerSources: "来源摘录",
        tasteDrawerRevisions: "修订历史 (v{count})",
        tasteDrawerDoc: "复制文档建议",
        tasteHistoryProposedLabel: "拟定回答",
        tasteHistoryAppliedLabel: "已应用回答",
        tasteHistoryQuestionCount: "{count} 个问题",
        tasteHistoryStatePending: "等待应用",
        tasteHistoryStateUnknown: "未知状态",
        tasteCandidateProposal: "拟采纳的偏好",
        tasteLegacyReviewButton: "查看导入选项",
      },
    };

    exports.TASTE_PAGE_ID = TASTE_PAGE_ID;
    exports.TASTE_CATEGORIES = TASTE_CATEGORIES;
    exports.TASTE_SCOPES = TASTE_SCOPES;
    exports.TASTE_TIERS = TASTE_TIERS;
    exports.TASTE_STATUSES = TASTE_STATUSES;
    exports.TUPLE_LIMITS = TUPLE_LIMITS;
    exports.tasteRpc = tasteRpc;
    exports.filterEntries = filterEntries;
    Object.assign(exports, { includesText, entrySummary, activeResults, reviewQueue, filterReviews, filterHistory, adjacentKey });
    exports.badgeCountOf = badgeCountOf;
    exports.hotCardMetricsOf = hotCardMetricsOf;
    exports.usageMetricsOf = usageMetricsOf;
    exports.hasActiveFilter = hasActiveFilter;
    exports.categoryIconOf = categoryIconOf;
    exports.NOTICE_KEYS = NOTICE_KEYS;
    exports.SYNC_EXPORTS = SYNC_EXPORTS;
    exports.SYNC_MAX_BYTES = SYNC_MAX_BYTES;
    exports.downloadTasteExport = downloadTasteExport;
    exports.validateEntryDraft = validateEntryDraft;
    exports.formatPromotionSnippet = formatPromotionSnippet;
    exports.parseSidecarChain = parseSidecarChain;
    exports.serializeSidecarChain = serializeSidecarChain;
    exports.formatAnswerText = formatAnswerText;
    exports.answersToDraftMap = answersToDraftMap;
    exports.remainingSecondsOf = remainingSecondsOf;
    exports.progressRatioOf = progressRatioOf;
    exports.dictionaries = dictionaries;
    return module.exports;
  },
});
