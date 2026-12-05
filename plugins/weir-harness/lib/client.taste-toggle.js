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

      const [state, setState] = react.useState({ sessionId: "", enabled: null, error: false });
      const [pending, setPending] = react.useState(false);
      const pendingRef = react.useRef(false);
      const generationRef = react.useRef(0);

      const load = react.useCallback(async () => {
        if (!sessionId || typeof model?.tasteRpc !== "function") return;
        const generation = ++generationRef.current;
        try {
          const result = await model.tasteRpc(connection, "sessionAutoAnswer", { sessionId });
          if (generation !== generationRef.current) return;
          if (typeof result?.enabled === "boolean") {
            setState({ sessionId, enabled: result.enabled, error: false });
          } else {
            setState((current) => ({ sessionId, enabled: current.sessionId === sessionId ? current.enabled : null, error: true }));
          }
        } catch {
          if (generation !== generationRef.current) return;
          setState((current) => ({ sessionId, enabled: current.sessionId === sessionId ? current.enabled : null, error: true }));
        }
      }, [sessionId, model, connection]);

      react.useEffect(() => {
        if (!sessionId) {
          generationRef.current += 1;
          setState({ sessionId: "", enabled: null, error: false });
          return undefined;
        }
        setState((current) => (current.sessionId === sessionId ? current : { sessionId, enabled: null, error: false }));
        void load();
        const unsubscribe = settingsBus?.subscribe?.(() => {
          if (!pendingRef.current) void load();
        });
        return () => {
          generationRef.current += 1;
          unsubscribe?.();
        };
      }, [sessionId, load, settingsBus]);

      if (!sessionId) return null;

      const currentEnabled = state.sessionId === sessionId ? state.enabled : null;
      const hasError = state.sessionId === sessionId && state.error === true;
      if (currentEnabled === null && !hasError) return null;

      const checked = currentEnabled === true;
      const onClick = async () => {
        if (pendingRef.current || !sessionId || typeof model?.tasteRpc !== "function") return;
        if (currentEnabled === null) {
          pendingRef.current = true;
          setPending(true);
          try {
            await load();
          } finally {
            pendingRef.current = false;
            setPending(false);
          }
          return;
        }
        const next = !checked;
        const generation = ++generationRef.current;
        pendingRef.current = true;
        setPending(true);
        setState({ sessionId, enabled: next, error: false });
        try {
          const result = await model.tasteRpc(connection, "setSessionAutoAnswer", { sessionId, enabled: next });
          if (generation !== generationRef.current) return;
          const persisted = typeof result?.enabled === "boolean" ? result.enabled : next;
          setState({ sessionId, enabled: persisted, error: false });
        } catch {
          if (generation !== generationRef.current) return;
          setState({ sessionId, enabled: checked, error: true });
        } finally {
          pendingRef.current = false;
          setPending(false);
        }
      };

      const label = hasError && currentEnabled === null
        ? t("tasteToggleError")
        : t(checked ? "tasteToggleOn" : "tasteToggleOff");
      const title = hasError
        ? t("tasteToggleError")
        : t(checked ? "tasteToggleTitleOn" : "tasteToggleTitleOff");

      return hs("span", {
        className: "weir-taste-toggle-wrap",
        children: [
          ui?.DecisionStyles ? h(ui.DecisionStyles, {}, "styles") : null,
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
          hasError ? h("span", { className: "weir-da-sr-only", role: "status", "aria-live": "polite", children: t("tasteToggleError") }, "error-status") : null,
        ],
      });
    }

    exports.TOGGLE_ID = TOGGLE_ID;
    exports.TasteSessionToggle = TasteSessionToggle;
    return module.exports;
  },
});
