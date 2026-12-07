window.__ModuleLoader__.load({
  id: "weir-harness",
  chunk: "client.mode-switcher.js",
  factory: require => {
    const react = require("react");
    const { jsx, jsxs } = require("react/jsx-runtime");
    const absentProjection = () => undefined;

    const excludedTarget = "[data-shortcut-modal], [data-approval-key], iframe, .xterm, [inert]";

    function installShortcut(trigger, toggle, isOpen, pinSlashSkill) {
      const doc = trigger.ownerDocument;
      const occurrence = trigger.closest("[data-conversation-session]");
      const card = trigger.closest("[data-composer-card]");
      const composerEditor = target => {
        const editor = target?.closest?.('[data-composer-input][contenteditable="true"]');
        return editor && card && occurrence && editor.closest("[data-composer-card]") === card &&
          editor.closest("[data-conversation-session]") === occurrence && !target.closest(excludedTarget) ? editor : null;
      };
      let composingUntil = 0;
      const compositionEnd = event => {
        // Match DSH's short post-composition guard for engines that report
        // neither isComposing nor keyCode 229 on the trailing Enter.
        if (composerEditor(event.target)) composingUntil = Date.now() + 10;
      };
      const keydown = event => {
        if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229 || event.shiftKey) return;
        const target = event.target;
        if (event.key === "Enter" && event.altKey && !event.metaKey && !event.ctrlKey && !event.getModifierState?.("AltGraph")) {
          const editor = composerEditor(target);
          if (!editor || doc.activeElement !== editor || editor.hasAttribute("data-composer-composing") || Date.now() < composingUntil) return;
          pinSlashSkill?.(event);
          return;
        }
        if (event.altKey || event.metaKey === event.ctrlKey || event.key !== ".") return;
        const inMenu = isOpen() && target?.closest?.(".weir-mode-menu");
        if (!inMenu && (!occurrence || target?.closest?.("[data-conversation-session]") !== occurrence || target.closest(excludedTarget))) return;
        event.preventDefault();
        event.stopPropagation();
        toggle();
      };
      doc.addEventListener("keydown", keydown, true);
      if (pinSlashSkill) doc.addEventListener("compositionend", compositionEnd, true);
      return () => {
        doc.removeEventListener("keydown", keydown, true);
        if (pinSlashSkill) doc.removeEventListener("compositionend", compositionEnd, true);
      };
    }

    function ModeSwitcher({ model, ui, t, channel, sessionId, useProjection = absentProjection, execute, manage, revisions, slashSkillPin }) {
      const wire = useProjection(model.PROJECTION);
      const revision = react.useSyncExternalStore(revisions.subscribe, revisions.getSnapshot);
      const projected = react.useMemo(() => model.stateOf(wire), [wire]);
      const [fresh, setFresh] = react.useState(null);
      const [catalog, setCatalog] = react.useState(null);
      const [open, setOpen] = react.useState(false);
      const [failure, setFailure] = react.useState(null);
      const [busy, setBusy] = react.useState(false);
      const running = react.useRef(false);
      const trigger = react.useRef(null);
      const pill = react.useRef(null);
      const openRef = react.useRef(false);
      const close = react.useCallback(() => {
        openRef.current = false;
        setOpen(false);
        trigger.current?.focus({ preventScroll: true });
      }, []);
      const toggle = react.useCallback(() => {
        if (openRef.current) return close();
        setCatalog(null);
        openRef.current = true;
        setOpen(true);
      }, [close]);
      // Projection pushes own active/pending. Status is a bounded read on entry,
      // opening, or an observed change, and adds any external drift warning.
      react.useEffect(() => {
        let live = true;
        channel.status(sessionId).then(value => { if (live) setFresh(value); }, () => { if (live) setFresh(null); });
        return () => { live = false; };
      }, [channel, sessionId, wire, revision, open]);
      react.useEffect(() => {
        if (!open) return;
        let live = true;
        channel.catalog(sessionId).then(value => { if (live) setCatalog({ value }); }, () => { if (live) setCatalog({ failed: true }); });
        return () => { live = false; };
      }, [channel, sessionId, open]);

      const { active, pending } = wire === undefined ? fresh ?? projected : projected;
      const warnings = wire === undefined ? fresh?.warnings ?? [] : model.statusWarnings(projected, fresh);
      const notice = failure ?? model.warningOf(warnings, t) ?? (catalog?.failed ? t("loadFailed") : null);
      const choose = react.useCallback(async (target, keepEditorFocus = false) => {
        if (running.current) return;
        if (keepEditorFocus) {
          openRef.current = false;
          setOpen(false);
        } else close();
        running.current = true;
        setBusy(true);
        setFailure(null);
        try { await execute(sessionId, target); }
        catch { setFailure(t("switchFailed")); }
        finally { running.current = false; setBusy(false); }
      }, [close, execute, sessionId, t]);
      react.useEffect(() => trigger.current ? installShortcut(trigger.current, toggle, () => openRef.current, slashSkillPin && (event => {
        const pick = slashSkillPin(sessionId);
        if (!model.validSkill(pick?.name)) return;
        // Once recognized, do not let a failed/stale guard fall through to native Enter handling.
        event.preventDefault();
        event.stopPropagation();
        if (!running.current && pick.consume() === true) void choose({ kind: "skill", id: pick.name }, true);
      })) : undefined, [choose, model, sessionId, slashSkillPin, toggle]);
      function openStudio() {
        close();
        try { manage(); } catch { setFailure(t("manageFailed")); }
      }
      const icon = (mode, name = model.iconOf(mode)) => jsx(ui.WeirIcon, { name, accent: model.colorOf(mode), className: "weir-mode-icon weir-mode-row-icon" });
      const row = (mode, view, glyph) => {
        const key = model.keyOf(mode);
        const checked = model.keyOf(active) === key;
        return jsxs(ui.MenuItem, { checked, selected: checked, disabled: busy, onSelect: () => choose(mode), children: [
          icon(mode, glyph),
          jsxs("span", { className: "weir-mode-row-copy", children: [
            jsx("span", { className: "weir-ui-truncate", children: view.name }),
            view.subtitle ? jsx("span", { className: "weir-ui-truncate weir-mode-row-subtitle", children: view.subtitle }) : null,
          ] }),
          view.cue ? jsx("span", { className: "weir-ui-truncate weir-mode-row-cue", children: view.cue }) : null,
          checked ? jsx("span", { className: "weir-ui-menu-mark", children: jsx(ui.WeirIcon, { name: "check" }) }) : null,
        ] }, key);
      };
      const skills = catalog?.value?.enabledSkills ?? [];
      const name = active ? model.displayName(active, t) : t("mode");
      return jsxs("span", { className: "weir-mode-pill", ref: pill, "data-active": active ? true : undefined, "data-pending": pending ? true : undefined, children: [
        jsxs(ui.Button, { buttonRef: trigger, variant: "ghost", "aria-haspopup": "menu", "aria-expanded": open,
          "aria-keyshortcuts": "Meta+. Control+.", "aria-label": [name, pending && t("pending"), notice && t("warning")].filter(Boolean).join(" · "),
          onClick: toggle, children: [
            active ? icon(active) : null,
            jsx("span", { className: "weir-ui-truncate", children: name }),
            notice ? jsx("span", { className: "weir-mode-warning-dot", "aria-hidden": true }) : null,
          ] }),
        active ? jsx(ui.Button, { variant: "ghost", className: "weir-mode-icon-button", "aria-label": t("exit"), title: t("exit"), disabled: busy,
          onClick: () => choose(model.OFF), children: jsx(ui.WeirIcon, { name: "close" }) }) : null,
        jsx(ui.Menu, { open, anchorRef: trigger, outsideRef: pill, onClose: close, portal: true, className: "weir-mode-menu", label: t("mode"), children: [
          notice ? jsx(ui.Notice, { tone: "warn", children: notice }, "notice") : null,
          row(model.OFF, { name: t("default") }, "code"),
          ...(catalog?.value?.modes ?? []).map(mode => row(mode, model.rowOf(mode, t))),
          catalog === null ? jsx("div", { className: "weir-ui-menu-heading", role: "status", children: t("loading") }, "loading") : null,
          skills.length ? jsxs("div", { role: "group", "aria-label": t("pinSection"), children: [
            jsx(ui.MenuSeparator, {}), jsx("div", { className: "weir-ui-menu-heading", "aria-hidden": true, children: t("pinSection") }),
            ...skills.map(skill => row(skill, model.rowOf(skill, t))),
          ] }, "skills") : null,
          jsx(ui.MenuSeparator, {}, "footer-rule"),
          jsx(ui.MenuItem, { onSelect: openStudio, children: t("manage") }, "manage"),
        ] }),
      ] });
    }

    return { ModeSwitcher, installShortcut };
  },
});
