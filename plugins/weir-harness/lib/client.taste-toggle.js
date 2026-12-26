window.__ModuleLoader__.load({
  id: "weir-harness",
  chunk: "client.taste-toggle.js",
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    const react = require("react");
    const { jsx: h, jsxs: hs } = require("react/jsx-runtime");

    const TOGGLE_ID = "weir-taste-auto-answer";

    function TasteSessionToggle(props) {
      const sessionId = typeof props.sessionId === "string" && props.sessionId.trim() ? props.sessionId.trim() : "";
      const model = props.model;
      const connection = props.connection;
      const settingsBus = props.settingsBus;
      const ui = props.ui;
      const t = props.t ?? ((key) => key);

      const [state, setState] = react.useState({});
      const active = react.useRef(null);
      const run = react.useCallback(async (previous) => {
        const write = typeof previous === "boolean";
        if (!sessionId || active.current) return;
        const controller = new AbortController();
        active.current = controller;
        const { signal } = controller;
        setState({ sessionId, enabled: previous, pending: true });
        try {
          const result = write
            ? await model.request(connection, "setSessionAutoAnswer", { sessionId, enabled: !previous }, signal)
            : await model.request(connection, "sessionAutoAnswer", { sessionId }, signal);
          if (typeof result?.enabled !== "boolean") throw Object.assign(new Error(), { code: "UNKNOWN" });
          if (!signal.aborted) setState({ sessionId, enabled: result.enabled });
        } catch (error) {
          if (signal.aborted) return;
          const unknown = write && ["UNKNOWN", "PENDING"].includes(error.code);
          setState({ sessionId, enabled: unknown ? undefined : previous, error: true, unknown });
        } finally {
          if (active.current === controller) active.current = null;
        }
      }, [sessionId, connection, model]);
      react.useEffect(() => {
        if (!sessionId) { setState({}); return; }
        const refresh = () => { if (globalThis.document?.visibilityState !== "hidden") void run(); };
        const unsubscribe = settingsBus?.subscribe(refresh);
        globalThis.document?.addEventListener?.("visibilitychange", refresh);
        refresh();
        return () => {
          active.current?.abort(); active.current = null;
          globalThis.document?.removeEventListener?.("visibilitychange", refresh);
          unsubscribe?.();
        };
      }, [run, settingsBus, sessionId]);
      if (!sessionId) return null;
      const { enabled: checked, pending, error: hasError, unknown } = state.sessionId === sessionId ? state : {};
      if (typeof checked !== "boolean") return h("span", { className: "weir-taste-toggle-wrap", role: "status", children:
        hasError ? h("button", { type: "button", className: "weir-taste-toggle", onClick: () => run(),
          children: unknown ? t("tasteWriteUnknown") : t("tasteToggleError") }) : t("tasteToggleLoading") });
      const onClick = () => run(checked);
      const label = t(checked ? "tasteToggleOn" : "tasteToggleOff");
      const title = hasError ? t("tasteToggleError") : t(checked ? "tasteToggleTitleOn" : "tasteToggleTitleOff");

      return hs("span", {
        className: "weir-taste-toggle-wrap",
        children: [
          ui?.WeirStyles ? h(ui.WeirStyles, {}, "styles") : null,
          hs("button", {
            type: "button",
            role: "switch",
            className: "weir-taste-toggle",
            "aria-checked": checked,
            "aria-label": `${t("tasteToggleLabel")}: ${label}`,
            "aria-busy": pending || undefined,
            "data-weir-taste-toggle": TOGGLE_ID,
            "data-taste-auto-answer": checked ? "on" : "off",
            "data-error": hasError ? "true" : undefined,
            disabled: pending,
            title,
            onClick,
            children: [
              h("span", { className: "weir-taste-toggle-dot", "aria-hidden": true }, "dot"),
              h("span", { children: label }, "label"),
            ],
          }, "switch"),
          hasError ? h("span", { className: "weir-ui-sr-only", role: "status", "aria-live": "polite", children: t("tasteToggleError") }, "error-status") : null,
        ],
      });
    }

    exports.TOGGLE_ID = TOGGLE_ID;
    exports.TasteSessionToggle = TasteSessionToggle;
    return module.exports;
  },
});
