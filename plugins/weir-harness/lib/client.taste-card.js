window.__ModuleLoader__.load({
  id: "weir-harness",
  chunk: "client.taste-card.js",
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    const react = require("react");
    const { jsx: h, jsxs: hs } = require("react/jsx-runtime");

    const CARD_KIND = "weir-taste-card";
    const PENDING_STATES = new Set(["grace_countdown", "held"]);

    const HEADER_KEYS = {
      grace_countdown: "tasteCardHeaderCountdown",
      held: "tasteCardHeaderHeld",
      applied: "tasteCardHeaderApplied",
      cancelled: "tasteCardHeaderCancelled",
      interrupted: "tasteCardHeaderInterrupted",
    };

    const BADGE_VARIANT = {
      grace_countdown: "warn",
      held: "warn",
      applied: "success",
      cancelled: "idle",
      interrupted: "error",
    };

    const FEEDBACK_KEYS = {
      acknowledged: "tasteCardFeedbackAcknowledged",
      corrected: "tasteCardFeedbackCorrected",
      overridden: "tasteCardFeedbackOverridden",
    };

    function normalizeQuestion(question) {
      if (!question || typeof question !== "object") return question;
      if (question.multiSelect === undefined && question.multi_select === true) {
        return { ...question, multiSelect: true };
      }
      return question;
    }

    function HeldAnswerForm({ ui, model, t, questions, initialAnswers, pending, onSubmit }) {
      const instanceId = react.useId();
      const incompleteId = `weir-taste-held-${instanceId}-incomplete`;
      const normalizedQuestions = react.useMemo(
        () => (Array.isArray(questions) ? questions.map(normalizeQuestion) : []),
        [questions],
      );
      const [answers, setAnswers] = react.useState(() => model.answersToDraftMap(normalizedQuestions, initialAnswers));
      const [updateTaste, setUpdateTaste] = react.useState(false);

      const isAnswered = (question) => {
        const answer = answers[question.id];
        const custom = typeof answer?.custom === "string" && answer.custom.trim().length > 0;
        const hasOptions = Array.isArray(question.options) && question.options.length > 0;
        return hasOptions
          ? (Array.isArray(answer?.selected) && answer.selected.length > 0) || custom
          : custom;
      };
      const complete = normalizedQuestions.length > 0 && normalizedQuestions.every(isAnswered);

      const buildBatch = () => normalizedQuestions.map((question) => {
        const value = answers[question.id] ?? {};
        const hasOptions = Array.isArray(question.options) && question.options.length > 0;
        const selected = Array.isArray(value.selected) ? value.selected.filter((item) => typeof item === "string") : [];
        const custom = typeof value.custom === "string" && value.custom.trim().length > 0 ? value.custom.trim() : undefined;
        if (!hasOptions) return { id: question.id, selected: [], ...(custom === undefined ? {} : { custom }) };
        return custom === undefined ? { id: question.id, selected } : { id: question.id, selected: [], custom };
      });

      const handleSubmit = (event) => {
        event?.preventDefault?.();
        if (!complete || pending) return;
        return onSubmit(buildBatch(), updateTaste);
      };

      return hs("form", {
        className: "weir-da-answers",
        "data-taste-held-form": "true",
        "aria-busy": pending || undefined,
        noValidate: true,
        onSubmit: handleSubmit,
        children: [
          ...normalizedQuestions.map((question) => {
            const answer = answers[question.id] ?? {};
            const hasOptions = Array.isArray(question.options) && question.options.length > 0;
            if (!hasOptions) {
              return h(ui.Field, {
                id: `weir-taste-answer-${instanceId}-${question.id}`,
                label: question.question,
                children: h("textarea", {
                  id: `weir-taste-answer-${instanceId}-${question.id}`,
                  className: "weir-da-answer-textarea",
                  rows: 3,
                  value: answer.custom ?? "",
                  disabled: pending,
                  "data-question-id": question.id,
                  "aria-label": question.question,
                  "aria-describedby": !isAnswered(question) ? incompleteId : undefined,
                  onChange: (event) => setAnswers((current) => ({ ...current, [question.id]: { selected: [], custom: event.target.value } })),
                }),
              }, question.id);
            }
            const multiple = question.multiSelect === true;
            const selected = Array.isArray(answer.selected) ? answer.selected : [];
            const customActive = typeof answer.custom === "string";
            return hs("fieldset", {
              className: "weir-da-question",
              disabled: pending,
              "data-question-id": question.id,
              "aria-describedby": !isAnswered(question) ? incompleteId : undefined,
              children: [
                h("legend", { children: question.question }, "legend"),
                h("div", {
                  className: "weir-da-choices",
                  children: question.options.map((option, index) => {
                    const value = typeof option?.label === "string" ? option.label : String(option?.value ?? "");
                    return hs("label", {
                      className: "weir-da-choice",
                      children: [
                        h("input", {
                          type: multiple ? "checkbox" : "radio",
                          name: `weir-taste-answer-${instanceId}-${question.id}`,
                          value,
                          checked: !customActive && selected.includes(value),
                          disabled: pending,
                          "data-question-id": question.id,
                          onChange: (event) => {
                            const nextSelected = multiple
                              ? (event.target.checked ? [...selected.filter((item) => item !== value), value] : selected.filter((item) => item !== value))
                              : [value];
                            setAnswers((current) => ({ ...current, [question.id]: { selected: nextSelected } }));
                          },
                        }, "input"),
                        hs("span", {
                          className: "weir-da-choice-copy",
                          children: [
                            h("span", { children: value }, "label"),
                            option?.description ? h("span", { className: "weir-da-choice-description", children: option.description }, "description") : null,
                          ],
                        }, "copy"),
                      ],
                    }, `${value}:${index}`);
                  }),
                }, "choices"),
                hs("div", {
                  className: "weir-da-choice weir-da-choice-custom",
                  children: [
                    hs("label", {
                      children: [
                        h("input", {
                          type: "checkbox",
                          disabled: pending,
                          "data-question-id": question.id,
                          "data-custom-toggle": question.id,
                          "aria-label": t("tasteCardCustomAnswer"),
                          checked: customActive,
                          onChange: (event) => setAnswers((current) => ({
                            ...current,
                            [question.id]: event.target.checked
                              ? { selected: [], custom: "" }
                              : { selected: Array.isArray(current[question.id]?.selected) ? current[question.id].selected : [] },
                          })),
                        }, "toggle"),
                        h("span", { children: t("tasteCardCustomAnswer") }, "label"),
                      ],
                    }, "toggle-label"),
                    customActive ? h("textarea", {
                      className: "weir-da-answer-textarea",
                      rows: 2,
                      disabled: pending,
                      "data-custom-input": question.id,
                      "aria-label": t("tasteCardCustomAnswer"),
                      placeholder: t("tasteCardCustomAnswerPlaceholder"),
                      value: answer.custom,
                      onChange: (event) => setAnswers((current) => ({ ...current, [question.id]: { selected: [], custom: event.target.value } })),
                    }, "custom-text") : null,
                  ],
                }, "custom"),
              ],
            }, question.id);
          }),
          hs("label", {
            className: "weir-taste-checkbox-row",
            children: [
              h("input", {
                type: "checkbox",
                "data-field": "update-taste",
                checked: updateTaste,
                disabled: pending,
                onChange: (event) => setUpdateTaste(event.target.checked === true),
              }, "checkbox"),
              h("span", { children: t("tasteCardUpdateTaste") }, "label"),
            ],
          }, "update-taste"),
          h("div", {
            className: "weir-da-actions",
            children: h(ui.Button, {
              type: "submit",
              variant: "primary",
              size: "md",
              "data-action": "submit-held",
              disabled: !complete || pending,
              "aria-describedby": !complete ? incompleteId : undefined,
              children: t(pending ? "tasteCardSubmitting" : "tasteCardSubmitHeld"),
            }, "submit"),
          }, "actions"),
          !complete ? h("div", { id: incompleteId, role: "alert", className: "weir-da-caption", children: t("tasteCardAnswersIncomplete") }, "incomplete") : null,
        ],
      });
    }

    function TasteGraceCard(props) {
      const t = props.t ?? ((key) => key);
      const ui = props.ui;
      const model = props.model;
      const connection = props.connection;
      const sessionId = typeof props.sessionId === "string" && props.sessionId.trim() ? props.sessionId.trim() : "";
      const callId = typeof props.callId === "string" && props.callId.trim() ? props.callId.trim() : "";
      const settled = props.settledSeq !== undefined && props.settledSeq !== null;

      const [caseRow, setCaseRow] = react.useState(null);
      const [now, setNow] = react.useState(() => Date.now());
      const [pending, setPending] = react.useState(null);
      const [error, setError] = react.useState(null);
      const [correctOpen, setCorrectOpen] = react.useState(false);
      const [correctNote, setCorrectNote] = react.useState("");
      const [correctStatus, setCorrectStatus] = react.useState(null);

      const pendingRef = react.useRef(false);
      const generationRef = react.useRef(0);
      const rpc = react.useCallback(
        (method, args, signal) => model.tasteRpc(connection, method, args, signal),
        [connection, model],
      );

      // Load initial case and keep waiting for Host state transitions while
      // the tool call is unsettled or the case is in grace_countdown / held.
      react.useEffect(() => {
        const generation = ++generationRef.current;
        setCaseRow(null);
        setError(null);
        setCorrectOpen(false);
        setCorrectNote("");
        setCorrectStatus(null);
        if (!sessionId || !callId || typeof model?.tasteRpc !== "function") return undefined;

        const controller = new AbortController();
        const isCurrent = () => generation === generationRef.current && !controller.signal.aborted;

        const watch = async () => {
          let current = null;
          try {
            current = await rpc("caseForCall", { sessionId, callId }, controller.signal);
            if (!isCurrent()) return;
            setCaseRow(current);
            setError(null);
          } catch (reason) {
            if (isCurrent()) setError({ kind: "read", code: reason?.code });
            return;
          }

          // Un-intercepted native ask_user_question that has already settled:
          // render nothing and do not attach any background waiter.
          if (!current && settled) return;

          let afterUpdatedAt = current ? current.updatedAt : -1;
          while (isCurrent()) {
            if (current && !PENDING_STATES.has(current.state)) return;
            try {
              const next = await rpc("waitForCase", { sessionId, callId, afterUpdatedAt }, controller.signal);
              if (!isCurrent()) return;
              if (!next) return;
              current = next;
              afterUpdatedAt = next.updatedAt;
              setCaseRow(next);
              setError(null);
            } catch (reason) {
              if (!isCurrent()) return;
              if (reason?.code === "WAIT_ABORTED") return;
              // Re-read once on transient failure; if still missing and settled, stop.
              try {
                const reread = await rpc("caseForCall", { sessionId, callId }, controller.signal);
                if (!isCurrent()) return;
                setCaseRow(reread);
                return;
              } catch {
                if (isCurrent()) setError({ kind: "read", code: reason?.code });
                return;
              }
            }
          }
        };

        void watch();
        return () => {
          if (generationRef.current === generation) generationRef.current += 1;
          controller.abort();
        };
      }, [sessionId, callId, settled, props.refreshKey, rpc, model]);

      // Smooth visual countdown while in grace_countdown (Host is sole authority;
      // this timer only updates the displayed progress bar and seconds label).
      const countdownActive = caseRow?.state === "grace_countdown" && Number.isFinite(caseRow.graceDeadlineAt);
      const deadlineAt = caseRow?.graceDeadlineAt ?? null;
      react.useEffect(() => {
        if (!countdownActive || deadlineAt === null) return undefined;
        setNow(Date.now());
        let alive = true;
        let frameId = null;
        let timerId = null;
        const reducedMotion = Boolean(globalThis.window?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
        if (!reducedMotion && typeof globalThis.requestAnimationFrame === "function") {
          const tick = () => {
            if (!alive) return;
            const ts = Date.now();
            setNow(ts);
            if (ts < deadlineAt) frameId = globalThis.requestAnimationFrame(tick);
          };
          frameId = globalThis.requestAnimationFrame(tick);
        } else if (typeof globalThis.setInterval === "function") {
          timerId = globalThis.setInterval(() => {
            if (!alive) return;
            const ts = Date.now();
            setNow(ts);
            if (ts >= deadlineAt && timerId !== null) {
              globalThis.clearInterval?.(timerId);
              timerId = null;
            }
          }, 250);
        }
        return () => {
          alive = false;
          if (frameId !== null) globalThis.cancelAnimationFrame?.(frameId);
          if (timerId !== null) globalThis.clearInterval?.(timerId);
        };
      }, [countdownActive, deadlineAt]);

      const runAction = async (name, method, args) => {
        if (pendingRef.current || !caseRow?.caseId) return;
        const generation = generationRef.current;
        pendingRef.current = true;
        setPending(name);
        setError(null);
        try {
          const result = await rpc(method, args);
          if (generation !== generationRef.current) return;
          if (method === "correctCase") {
            if (result?.case) setCaseRow(result.case);
            setCorrectOpen(false);
            setCorrectNote("");
            setCorrectStatus(result?.delivered ? "tasteCardCorrectDelivered" : "tasteCardCorrectRecorded");
          } else if (result && typeof result === "object") {
            setCaseRow(result);
          }
          props.refreshPending?.();
        } catch (reason) {
          if (generation !== generationRef.current) return;
          if (reason?.code === "CASE_CONFLICT") {
            try {
              const latest = await rpc("getAutoAnswerCase", { caseId: caseRow.caseId });
              if (generation === generationRef.current && latest) setCaseRow(latest);
            } catch { /* keep error banner */ }
            setError({ kind: "conflict", code: "CASE_CONFLICT" });
          } else {
            setError({ kind: "action", code: reason?.code });
          }
        } finally {
          pendingRef.current = false;
          setPending(null);
        }
      };

      if (!caseRow) return null;

      const state = caseRow.state;
      const questions = Array.isArray(caseRow.questions) ? caseRow.questions : [];
      const displayedAnswers = Array.isArray(caseRow.finalAnswers) ? caseRow.finalAnswers : (Array.isArray(caseRow.proposedAnswers) ? caseRow.proposedAnswers : []);
      const citedEntries = Array.isArray(caseRow.citedEntries) ? caseRow.citedEntries : [];
      const hasTrialCited = citedEntries.some((entry) => entry?.status === "trial");
      const seconds = state === "grace_countdown" ? model.remainingSecondsOf(caseRow.graceDeadlineAt, now) : 0;
      const ratio = state === "grace_countdown" ? model.progressRatioOf(caseRow.graceDeadlineAt, caseRow.graceMs, now) : 0;
      const isPending = pending !== null;

      const stateLabel = state === "grace_countdown"
        ? t("tasteCardStateCountdown", { seconds })
        : state === "held"
          ? t("tasteCardStateHeld")
          : state === "applied"
            ? t("tasteCardStateApplied")
            : state === "cancelled"
              ? t("tasteCardStateCancelled")
              : t("tasteCardStateInterrupted");

      const headerTitle = t(HEADER_KEYS[state] ?? "tasteCardHeaderApplied");
      const feedbackKey = FEEDBACK_KEYS[caseRow.feedbackState];
      const errorText = error
        ? t(error.kind === "conflict" ? "tasteCardConflict" : error.kind === "read" ? "tasteCardReadFailed" : "tasteCardActionFailed")
        : null;

      return hs("section", {
        className: "weir-da-card weir-da-conversation-card weir-taste-card",
        "data-weir-taste-card": caseRow.caseId,
        "data-taste-card-state": state,
        "data-call-id": callId,
        "aria-busy": isPending || undefined,
        children: [
          h(ui.DecisionStyles, {}, "styles"),
          hs("header", {
            className: "weir-da-card-header",
            children: [
              h("h2", { children: headerTitle }, "title"),
              hs("div", {
                className: "weir-taste-badges",
                children: [
                  h(ui.Badge, { variant: BADGE_VARIANT[state] ?? "idle", children: stateLabel }, "state"),
                  feedbackKey ? h(ui.Badge, { variant: caseRow.feedbackState === "acknowledged" ? "success" : "idle", children: t(feedbackKey) }, "feedback") : null,
                ],
              }, "badges"),
            ],
          }, "header"),
          state === "grace_countdown" ? h("div", {
            className: "weir-taste-progress-track",
            role: "progressbar",
            "aria-valuemin": 0,
            "aria-valuemax": Math.max(1, Math.ceil((caseRow.graceMs ?? 3000) / 1000)),
            "aria-valuenow": seconds,
            "aria-label": t("tasteCardCountdownProgress", { seconds }),
            children: h("div", {
              className: "weir-taste-progress-fill",
              style: { transform: `scaleX(${ratio})` },
            }, "fill"),
          }, "progress") : null,
          state === "held" ? h("p", {
            className: "weir-da-caption",
            role: "status",
            "aria-live": "polite",
            children: t("tasteCardHeldCaption"),
          }, "held-caption") : null,
          state === "held" ? h(HeldAnswerForm, {
            ui,
            model,
            t,
            questions,
            initialAnswers: caseRow.proposedAnswers,
            pending: isPending,
            onSubmit: (answers, updateTaste) => runAction("submit-held", "submitHeldCase", { caseId: caseRow.caseId, answers, updateTaste }),
          }, `held-form-${caseRow.caseId}`) : h("div", {
            className: "weir-da-record-answers",
            children: questions.map((question, index) => {
              const answer = displayedAnswers.find((item) => item?.id === question.id);
              return hs("div", {
                className: "weir-da-answer-summary",
                children: [
                  h("strong", { children: question.question }, "question"),
                  h("div", { children: model.formatAnswerText(answer) || t("tasteCardNoAnswer") }, "answer"),
                ],
              }, question.id ?? index);
            }),
          }, "answers"),
          caseRow.rationale ? hs("div", {
            className: "weir-taste-tuple-row",
            children: [
              h("span", { className: "weir-da-caption", children: t("tasteCardRationale") }, "label"),
              h("p", { children: caseRow.rationale }, "text"),
            ],
          }, "rationale") : null,
          citedEntries.length > 0 ? hs("div", {
            className: "weir-taste-cited-chips",
            "aria-label": t("tasteCardCited"),
            children: [
              h("span", { className: "weir-da-caption", children: t("tasteCardCited") }, "label"),
              ...citedEntries.map((entry) => h("button", {
                type: "button",
                className: "weir-taste-cited-chip",
                "data-cited-entry": "true",
                onClick: () => props.openTastePanel?.(entry.entryId),
                children: entry.prefer,
              }, entry.entryId)),
            ],
          }, "cited") : null,
          state === "grace_countdown" ? hs("div", {
            className: "weir-taste-grace-actions",
            children: [
              h(ui.Button, {
                variant: "primary",
                size: "md",
                "data-action": "apply-now",
                disabled: isPending,
                onClick: () => runAction("apply-now", "applyCaseNow", { caseId: caseRow.caseId }),
                children: seconds > 0 ? t("tasteCardApplyNow", { seconds }) : t("tasteCardApplyNowZero"),
              }, "apply-now"),
              h(ui.Button, {
                variant: "secondary",
                size: "md",
                className: "weir-taste-stop-button",
                "data-action": "hold",
                disabled: isPending,
                onClick: () => runAction("hold", "holdCase", { caseId: caseRow.caseId }),
                children: t("tasteCardStopHold"),
              }, "hold"),
            ],
          }, "grace-actions") : null,
          state === "applied" ? hs("div", {
            className: "weir-da-feedback-editor",
            children: [
              hs("div", {
                className: "weir-da-actions",
                children: [
                  caseRow.feedbackState === "none" ? h(ui.Button, {
                    variant: "secondary",
                    "data-action": "acknowledge",
                    disabled: isPending,
                    onClick: () => runAction("acknowledge", "acknowledgeCase", { caseId: caseRow.caseId, promoteTrial: false }),
                    children: t("tasteCardAcknowledge"),
                  }, "ack") : null,
                  caseRow.feedbackState === "none" && hasTrialCited ? h(ui.Button, {
                    variant: "secondary",
                    "data-action": "acknowledge-promote",
                    disabled: isPending,
                    onClick: () => runAction("acknowledge-promote", "acknowledgeCase", { caseId: caseRow.caseId, promoteTrial: true }),
                    children: t("tasteCardAcknowledgePromote"),
                  }, "ack-promote") : null,
                  caseRow.feedbackState !== "corrected" ? h(ui.Button, {
                    variant: "ghost",
                    "data-action": "open-correct",
                    disabled: isPending,
                    onClick: () => { setCorrectOpen((open) => !open); setCorrectStatus(null); },
                    children: t("tasteCardCorrect"),
                  }, "open-correct") : null,
                ],
              }, "applied-actions"),
              correctOpen && caseRow.feedbackState !== "corrected" ? hs("div", {
                className: "weir-da-feedback-editor",
                "data-correct-editor": "true",
                children: [
                  h(ui.Field, {
                    id: `weir-taste-correct-${caseRow.caseId}`,
                    label: t("tasteCardCorrectLabel"),
                    children: h("textarea", {
                      id: `weir-taste-correct-${caseRow.caseId}`,
                      className: "weir-da-answer-textarea",
                      rows: 2,
                      disabled: isPending,
                      "data-draft": "correction-note",
                      placeholder: t("tasteCardCorrectPlaceholder"),
                      value: correctNote,
                      onChange: (event) => setCorrectNote(event.target.value),
                    }),
                  }, "field"),
                  h("div", {
                    className: "weir-da-actions",
                    children: h(ui.Button, {
                      variant: "primary",
                      "data-action": "submit-correct",
                      disabled: isPending || !correctNote.trim(),
                      onClick: () => runAction("correct", "correctCase", { caseId: caseRow.caseId, note: correctNote.trim() }),
                      children: t("tasteCardCorrectSubmit"),
                    }, "submit-correct"),
                  }, "submit-row"),
                ],
              }, "correct-editor") : null,
              correctStatus ? h("p", { className: "weir-da-caption", role: "status", "aria-live": "polite", children: t(correctStatus) }, "correct-status") : null,
            ],
          }, "applied-feedback") : null,
          errorText ? h(ui.ErrorState, { children: errorText }, "error") : null,
        ],
      });
    }

    exports.CARD_KIND = CARD_KIND;
    exports.TasteGraceCard = TasteGraceCard;
    return module.exports;
  },
});
