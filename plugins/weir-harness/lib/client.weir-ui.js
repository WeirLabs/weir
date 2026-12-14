window.__ModuleLoader__.load({
  id: "weir-harness",
  chunk: "client.weir-ui.js",
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    const react = require("react");
    const jsx = require("react/jsx-runtime");

    const WEIR_UI_CSS = `
.weir-ui-page, .weir-ui-overlay, .weir-ui-picker, .weir-ui-scope, .weir-taste-card, .weir-taste-toggle {
  --weir-font-body-size: var(--dsw-font-s-14-font-size);
  --weir-font-body-line: var(--dsw-font-s-14-line-height);
  --weir-font-caption-size: var(--dsw-font-xs-13-font-size);
  --weir-font-caption-line: var(--dsw-font-xs-13-line-height);
  --weir-font-small-size: var(--dsw-font-xxs-12-font-size);
  --weir-font-small-line: var(--dsw-font-xxs-12-line-height);
  --weir-font-title-size: var(--dsw-font-base-16-font-size);
  --weir-font-title-line: var(--dsw-font-base-16-line-height);
  --weir-font-section-size: var(--dsw-font-m-18-font-size);
  --weir-font-section-line: var(--dsw-font-m-18-line-height);
  --weir-font-page-size: var(--dsw-font-xl-24-font-size);
  --weir-font-page-line: var(--dsw-font-xl-24-line-height);
  --weir-gap-xs: 4px;
  --weir-gap-sm: 8px;
  --weir-gap-md: 12px;
  --weir-gap-lg: 16px;
  --weir-gap-xl: 24px;
}
.weir-ui-button, .weir-ui-field, .weir-ui-card, .weir-ui-state, .weir-ui-menu, .weir-ui-overlay {
  box-sizing: border-box;
}
.weir-ui-button { min-height: 28px; max-width: 100%; display: inline-flex; align-items: center; justify-content: center; gap: var(--weir-gap-xs); padding: 0 10px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-button-elevated-fill); color: var(--dsw-alias-label-primary); font: inherit; font-size: var(--weir-font-body-size, 13px); line-height: var(--weir-font-body-line, 18px); font-weight: 500; cursor: pointer; }
.weir-ui-button[data-size="md"] { min-height: 36px; padding: 0 14px; border-radius: var(--dsw-radius-md); }
/* The brand fill is near-black in light and near-white in dark, so the label is
   the foreground token (white / near-black), not the always-white on-color. */
.weir-ui-button[data-variant="primary"] { border-color: transparent; background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); font-weight: 600; }
.weir-ui-button[data-variant="ghost"] { border-color: transparent; background: transparent; color: var(--dsw-alias-label-secondary); }
.weir-ui-button[data-variant="danger"] { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); background: transparent; }
.weir-ui-button:disabled { cursor: not-allowed; opacity: .55; }
@media (hover: hover) {
  .weir-ui-button:hover:not(:disabled) { background: var(--dsw-alias-button-elevated-fill); }
  .weir-ui-button[data-variant="primary"]:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
  .weir-ui-button[data-variant="ghost"]:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
  .weir-ui-disclosure-trigger:hover, .weir-ui-choice:hover, .weir-ui-record-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
  .weir-ui-button[data-variant="danger"]:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger); }
}
.weir-ui-button:focus-visible, .weir-ui-disclosure-trigger:focus-visible, .weir-ui-picker-trigger:focus-visible, .weir-ui-page select:focus-visible, .weir-ui-page input:focus-visible, .weir-ui-page textarea:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
.weir-ui-field { min-width: 0; display: grid; gap: 6px; color: var(--dsw-alias-label-primary); font-size: var(--weir-font-body-size, 13px); line-height: var(--weir-font-body-line, 18px); }
.weir-ui-field-hint, .weir-ui-caption { color: var(--dsw-alias-label-secondary); font-size: var(--weir-font-small-size, 12px); line-height: var(--weir-font-small-line, 16px); overflow-wrap: anywhere; }
.weir-ui-field input, .weir-ui-field textarea, .weir-ui-answer-textarea, .weir-ui-select { box-sizing: border-box; width: 100%; min-width: 0; min-height: 32px; padding: 5px 8px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: inherit; }
.weir-ui-badge { display: inline-flex; align-items: center; gap: 4px; max-width: 100%; padding: 0 6px; min-height: 20px; border-radius: var(--dsw-radius-xs); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: var(--weir-font-small-size, 12px); line-height: var(--weir-font-small-line, 16px); }
.weir-ui-badge[data-variant="success"] { color: var(--dsw-alias-state-success-primary); }
.weir-ui-badge[data-variant="warn"] { color: var(--dsw-alias-state-warn-label); }
.weir-ui-badge[data-variant="error"] { color: var(--dsw-alias-state-error-primary); }
.weir-ui-state { min-width: 0; padding: 12px; border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font-size: var(--weir-font-body-size, 13px); line-height: var(--weir-font-body-line, 18px); overflow-wrap: anywhere; }
.weir-ui-state[data-variant="error"] { color: var(--dsw-alias-state-error-primary); }
/* The content surface is opaque independently of its scrim. */
.weir-ui-overlay { min-width: 0; border: 0; border-radius: var(--dsw-radius-panel); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); box-shadow: var(--dsw-elevation-panel); }
.weir-ui-answers { min-width: 0; display: grid; gap: 14px; margin: 0; padding: 0; }
.weir-ui-question { min-width: 0; margin: 0; padding: 0; border: 0; }
.weir-ui-question legend { max-width: 100%; padding: 0; color: var(--dsw-alias-label-primary); font-size: var(--weir-font-body-size, 13px); line-height: 19px; font-weight: 600; overflow-wrap: anywhere; }
.weir-ui-choices { display: grid; gap: 4px; margin-top: 7px; }
.weir-ui-choice { min-width: 0; min-height: 32px; display: flex; align-items: flex-start; gap: 8px; padding: 6px 8px; border-radius: var(--dsw-radius-md); color: var(--dsw-alias-label-primary); cursor: pointer; }
.weir-ui-choice input { flex: none; margin: 3px 0 0; }
.weir-ui-choice-copy { min-width: 0; display: grid; gap: 2px; overflow-wrap: anywhere; }
.weir-ui-choice-description { color: var(--dsw-alias-label-secondary); font-size: var(--weir-font-small-size, 12px); line-height: var(--weir-font-small-line, 16px); }
.weir-ui-actions { min-width: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.weir-ui-dialog { width: min(440px, calc(100vw - 32px)); max-height: min(600px, calc(100dvh - 32px)); overflow: auto; overscroll-behavior: contain; margin: auto; padding: 20px; }
/* The dialog is a focus container, not an interactive control: its own ring
   would draw a blue frame around the whole panel. */
.weir-ui-overlay:focus, .weir-ui-overlay:focus-visible { outline: none; }
.weir-ui-dialog::backdrop { background: rgba(0, 0, 0, .32); }
.weir-route { min-width: 0; padding: var(--weir-gap-md) 0; color: var(--dsw-alias-label-primary); font-size: var(--weir-font-caption-size); line-height: var(--weir-font-caption-line); overflow-wrap: anywhere; }
.weir-route strong { font-weight: 600; }
.weir-route-title { font-size: var(--weir-font-body-size); line-height: var(--weir-font-body-line); }
.weir-route-head, .weir-route-rung { display: flex; flex-wrap: wrap; align-items: center; gap: var(--weir-gap-sm) var(--weir-gap-md); }
.weir-route-copy, .weir-route-footer > .weir-ui-caption { flex: 1 1 200px; min-width: 0; }
.weir-route-copy, .weir-route-selection { display: flex; flex-direction: column; gap: var(--weir-gap-xs); }
.weir-route-count { font-size: var(--weir-font-small-size); font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary); }
.weir-route-actions, .weir-route-rung > .weir-ui-button { margin-inline-start: auto; justify-content: flex-end; }
.weir-route-panel { margin-top: var(--weir-gap-md); padding: 0 var(--weir-gap-md); border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-3); }
.weir-route-panel:focus-visible, .weir-route-fields input:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
.weir-route-row, .weir-route-footer { padding: var(--weir-gap-md) 0; }
.weir-route-row + .weir-route-row, .weir-route-footer { border-top: 0.5px solid var(--dsw-alias-border-l2); }
.weir-route-rung { margin-top: var(--weir-gap-sm); }
.weir-route-priority { flex: 0 0 78px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.weir-route-selection { flex: 1 1 160px; min-width: 0; }
.weir-route-selection .weir-ui-picker-trigger { width: 100%; max-width: none; justify-content: space-between; color: var(--dsw-alias-label-primary); }
.weir-route-fields { align-items: flex-end; }
.weir-route-fields label { flex: 1 1 130px; }
.weir-route-error { color: var(--dsw-alias-state-error-primary); }
.weir-route :is(button, input) { scroll-margin-block: 16px 112px; }
.weir-ui-picker-trigger { box-sizing: border-box; min-width: 0; max-width: min(280px, 100%); min-height: 32px; display: inline-flex; align-items: center; gap: 6px; padding: 4px 8px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-specific-input-major); color: var(--dsw-alias-label-secondary); font: inherit; font-size: var(--weir-font-small-size, 12px); line-height: var(--weir-font-small-line, 16px); cursor: pointer; }
.weir-ui-picker { position: relative; display: inline-flex; min-width: 0; max-width: 100%; }
.weir-ui-picker-trigger { font-size: var(--dsw-font-xs-13-font-size); line-height: var(--dsw-font-xs-13-line-height); font-weight: 500; text-align: start; }
.weir-ui-picker-trigger[data-catalog-status] { flex-wrap: wrap; }
.weir-ui-picker-trigger[data-catalog-status] .weir-ui-picker-label { white-space: normal; overflow-wrap: anywhere; }
.weir-ui-picker-trigger:disabled { color: var(--dsw-alias-label-tertiary); cursor: not-allowed; }
@media (hover: hover) {
  .weir-ui-picker-trigger:hover:not(:disabled) { color: var(--dsw-alias-label-primary); }
}
.weir-ui-picker-chevron { flex: none; }
.weir-ui-picker-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.weir-ui-page { position: relative; box-sizing: border-box; height: 100%; min-height: 0; overflow: auto; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-size: var(--weir-font-body-size, 13px); line-height: var(--weir-font-body-line, 18px); }
/* The page is a fixed shell: header and navigation keep their place and each
   view owns its scrolling. Sharing one scroller with the master-detail layout
   let the list push the detail pane out of view. */
.weir-ui-page-inner { box-sizing: border-box; width: min(100%, 1200px); min-width: 0; margin: 0 auto; padding: 24px; display: flex; flex-direction: column; gap: 24px; height: 100%; }
.weir-ui-page-header { min-width: 0; display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 12px; }
.weir-ui-page-header h1 { margin: 0; font-size: var(--weir-font-page-size, 24px); line-height: var(--weir-font-page-line, 32px); font-weight: 650; }
.weir-ui-page-header p { margin: 4px 0 0; max-width: 68ch; color: var(--dsw-alias-label-secondary); font-size: var(--weir-font-body-size, 13px); line-height: var(--weir-font-body-line, 18px); }
.weir-ui-primary-nav { box-sizing: border-box; min-width: 0; max-width: 100%; display: flex; flex-wrap: wrap; gap: 2px; padding: 4px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); }
.weir-ui-primary-nav .weir-ui-button { min-height: 32px; border-color: transparent; background: transparent; border-radius: var(--dsw-radius-sm); }
.weir-ui-primary-nav .weir-ui-button[aria-pressed="true"] { background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary); }
.weir-ui-count { display: inline-flex; min-width: 12px; align-items: center; justify-content: center; margin-inline-start: 6px; color: var(--dsw-alias-label-secondary); font-size: var(--weir-font-small-size, 12px); line-height: var(--weir-font-small-line, 16px); font-variant-numeric: tabular-nums; }
.weir-ui-card { min-width: 0; padding: 16px; border-radius: var(--dsw-radius-xl); background: var(--dsw-alias-settings-card-fill); color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.weir-ui-card[data-flat="true"] { background: var(--dsw-alias-bg-layer-1); border-radius: var(--dsw-radius-lg); }
.weir-ui-conversation-card { position: relative; }
.weir-ui-card-header { min-width: 0; display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
.weir-ui-card-header h2 { margin: 0; font-size: var(--weir-font-title-size, 16px); line-height: var(--weir-font-title-line, 24px); font-weight: 600; }
.weir-ui-card-header p, .weir-ui-card p { margin: 4px 0 0; line-height: var(--weir-font-body-line, 20px); }
.weir-ui-record-answers { display: grid; gap: 10px; }
.weir-ui-answer-summary { min-width: 0; display: grid; gap: 4px; padding: 12px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-base); }
.weir-ui-records-layout { min-width: 0; display: grid; grid-template-columns: minmax(260px, 320px) minmax(0, 1fr); gap: 16px; align-items: stretch; flex: 1 1 auto; min-height: 0; }
/* The two panes scroll independently; the page itself must not scroll.
   Scrolling stacks must be flex columns, never single-column grids: under
   overflow Chromium collapses the grid's auto tracks to the item min-height
   (measured 68px uniform steps, rows painting over each other), while flex
   children simply scroll once they are forbidden to shrink. */
.weir-ui-record-list, .weir-ui-record-detail-pane { min-width: 0; display: flex; flex-direction: column; gap: 4px; overflow-y: auto; overscroll-behavior: contain; }
.weir-ui-record-list > *, .weir-ui-record-detail-pane > * { flex: 0 0 auto; }
.weir-ui-record-detail-pane { padding-right: 4px; }
/* The row is a content-sized block card. The list stack owns scrolling; the
   row itself never compresses (flex: 0 0 auto from the rule above). */
.weir-ui-record-row { box-sizing: border-box; width: 100%; min-height: 64px; align-self: start; display: block; padding: 12px; border: 0.5px solid transparent; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); text-align: start; white-space: normal; overflow-wrap: anywhere; cursor: pointer; }
.weir-ui-record-row > strong { display: block; font-size: var(--weir-font-body-size, 13px); line-height: var(--weir-font-body-line, 18px); }
.weir-ui-record-row > span, .weir-ui-record-row > time { display: block; margin-top: 4px; }
.weir-ui-record-row:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
.weir-ui-record-row[aria-pressed="true"] { background: var(--dsw-alias-bg-layer-3); border-color: var(--dsw-alias-border-selected); }
.weir-ui-record-row span { color: var(--dsw-alias-label-secondary); font-size: var(--weir-font-small-size, 12px); }
.weir-ui-record-back { display: none; }
@media (max-width: 760px) {
  .weir-ui-page-inner { padding: 16px; gap: 16px; }
  .weir-ui-records-layout { grid-template-columns: minmax(0, 1fr); }
  .weir-ui-records-layout[data-drill-in="true"] .weir-ui-record-list { display: none; }
  .weir-ui-records-layout[data-drill-in="false"] .weir-ui-record-detail-pane { display: none; }
  .weir-ui-record-back { display: inline-flex; }
}
.weir-ui-disclosure-trigger { box-sizing: border-box; width: 100%; min-height: 32px; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 10px; border: 0; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font: inherit; font-size: var(--weir-font-body-size, 13px); text-align: start; cursor: pointer; }
.weir-ui-disclosure-trigger::after { content: "▾"; color: var(--dsw-alias-label-tertiary); transition: transform .15s ease; }
.weir-ui-disclosure-trigger[aria-expanded="true"]::after { transform: rotate(180deg); }
.weir-ui-disclosure { min-width: 0; }
.weir-ui-disclosure [role="region"] { min-width: 0; padding-top: 10px; }
.weir-ui-choice-custom { display: flex; flex-direction: column; gap: 6px; }
.weir-ui-choice-custom > label { display: flex; align-items: center; gap: 8px; }
.weir-ui-choice-custom .weir-ui-answer-textarea { width: 100%; box-sizing: border-box; }
.weir-ui-filters { min-width: 0; display: flex; flex-wrap: wrap; align-items: flex-end; gap: 8px 12px; }
.weir-ui-filters > .weir-ui-disclosure { flex: 0 0 auto; }
.weir-ui-filters > .weir-ui-disclosure .weir-ui-disclosure-trigger { width: auto; }
.weir-taste-editor .weir-ui-field textarea { resize: vertical; max-height: 40vh; overflow: auto; overflow-wrap: normal; }
.weir-ui-scope-list > .weir-ui-button { justify-self: start; }
.weir-ui-scope-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
.weir-ui-scope-row input { flex: 1 1 0; min-width: 0; min-height: 32px; padding: 5px 8px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: inherit; }
.weir-ui-scope-row .weir-ui-button { flex: 0 0 auto; }
.weir-ui-feedback-editor, .weir-ui-scope-editor { min-width: 0; display: grid; gap: 10px; }
.weir-ui-scope-list { min-width: 0; display: grid; gap: 6px; }
.weir-ui-memory-summary { margin: 6px 0 0; padding-inline-start: 20px; }
.weir-ui-filters { min-width: 0; display: flex; flex-wrap: wrap; align-items: flex-end; gap: 8px 12px; }
.weir-ui-field-error { margin: 0; color: var(--dsw-alias-state-error-primary); font-size: var(--weir-font-small-size, 12px); line-height: var(--weir-font-small-line, 16px); overflow-wrap: anywhere; }
@media (max-width: 400px) { .weir-ui-page-inner { padding: 52px 12px 12px; } }
@media (max-width: 600px) {
  .weir-ui-button { min-height: 36px; }
  .weir-ui-actions { align-items: stretch; }
  .weir-ui-actions .weir-ui-button { flex: 1 1 auto; }
}
.weir-ui-page[data-visual-viewport="compact"] .weir-ui-page-inner { padding: 12px; gap: 16px; }
.weir-ui-page[data-visual-viewport="compact"] .weir-ui-records-layout { grid-template-columns: minmax(0, 1fr); }
.weir-ui-page[data-visual-viewport="compact"] .weir-ui-records-layout[data-drill-in="true"] .weir-ui-record-list { display: none; }
.weir-ui-page[data-visual-viewport="compact"] .weir-ui-records-layout[data-drill-in="false"] .weir-ui-record-detail-pane { display: none; }
.weir-ui-page[data-visual-viewport="compact"] .weir-ui-record-back { display: inline-flex; }
.weir-ui-page[data-visual-viewport="compact"] .weir-ui-button { min-height: 36px; }
.weir-ui-page[data-visual-viewport="compact"] .weir-ui-actions { align-items: stretch; }
.weir-ui-page[data-visual-viewport="compact"] .weir-ui-actions .weir-ui-button { flex: 1 1 auto; }
.weir-ui-menu { position: fixed; inset: auto; z-index: 1200; margin: 0; width: 200px; max-width: min(360px, calc(100vw - 16px)); overflow: auto; overscroll-behavior: contain; padding: 4px; border: 0; border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-layer-2); box-shadow: var(--dsw-elevation-panel); color: var(--dsw-alias-label-primary); font-size: var(--weir-font-body-size, 13px); line-height: var(--weir-font-body-line, 18px); }
.weir-ui-menu:popover-open, .weir-ui-menu:not([popover]) { display: flex; flex-direction: column; }
.weir-ui-menu::backdrop { background: transparent; pointer-events: none; }
.weir-ui-menu > * { flex: 0 0 auto; }
.weir-ui-menu[data-model-picker] { width: 260px; }
.weir-ui-menu-heading { padding: 8px 8px 2px; color: var(--dsw-alias-label-secondary); font-size: var(--dsw-font-xxxs-11-font-size); line-height: var(--dsw-font-xxxs-11-line-height); font-weight: 600; letter-spacing: .04em; text-transform: uppercase; overflow-wrap: anywhere; }
.weir-ui-menu-mark { margin-inline-start: auto; color: var(--dsw-alias-label-secondary); }
.weir-ui-menu:focus-visible, .weir-ui-menu-item:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: -2px; }
.weir-ui-menu-item { min-width: 0; min-height: 32px; display: flex; align-items: center; gap: 8px; padding: 0 8px; border: 0; border-radius: var(--dsw-radius-md); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; text-align: start; cursor: pointer; overflow-wrap: anywhere; }
.weir-ui-menu-item[data-selected="true"] { background: var(--dsw-alias-bg-layer-3); }
.weir-ui-menu-item[aria-disabled="true"] { color: var(--dsw-alias-label-tertiary); cursor: not-allowed; }
@media (hover: hover) { .weir-ui-menu-item:hover:not([aria-disabled="true"]) { background: var(--dsw-alias-interactive-bg-hover); } }
.weir-ui-menu-separator { height: 0; margin: 4px 0; border-top: 0.5px solid var(--dsw-alias-border-l1); }
.weir-ui-section { min-width: 0; display: grid; gap: 12px; }
.weir-ui-section-header { min-width: 0; display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
.weir-ui-section-header h2 { margin: 0; font-size: var(--weir-font-section-size, 18px); line-height: var(--weir-font-section-line, 26px); font-weight: 600; }
.weir-ui-section-header p { margin: 2px 0 0; max-width: 68ch; color: var(--dsw-alias-label-secondary); font-size: var(--weir-font-caption-size, 13px); line-height: var(--weir-font-caption-line, 18px); }
.weir-ui-row { min-width: 0; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 14px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); }
.weir-ui-row-main { min-width: 0; display: grid; gap: 2px; }
.weir-ui-row-main strong { font-size: var(--weir-font-body-size, 13px); line-height: var(--weir-font-body-line, 18px); font-weight: 600; }
.weir-ui-row-actions { flex: none; display: flex; align-items: center; gap: 8px; }
/* Visually hidden but present for assistive technology. */
.weir-ui-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
.weir-ui-truncate { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.weir-ui-clamp-2 { min-width: 0; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; overflow: hidden; }
.weir-ui-notice { min-width: 0; display: flex; align-items: flex-start; gap: 8px; padding: 12px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font-size: var(--weir-font-caption-size, 13px); line-height: var(--weir-font-caption-line, 18px); overflow-wrap: anywhere; }
/* Alert tones carry an accent bar so an actionable warning never reads as
   yet another flat paragraph. */
.weir-ui-notice[data-tone="warn"] { color: var(--dsw-alias-state-warn-label); box-shadow: inset 2px 0 0 var(--dsw-alias-state-warn-label); }
.weir-ui-notice[data-tone="error"] { color: var(--dsw-alias-state-error-primary); box-shadow: inset 2px 0 0 var(--dsw-alias-state-error-primary); }
.weir-ui-notice strong { color: var(--dsw-alias-label-primary); }
.weir-ui-skeleton { min-height: 12px; border-radius: var(--dsw-radius-xs); background: var(--dsw-alias-bg-skeleton); }
.weir-ui-tabs { display: inline-flex; gap: 2px; padding: 4px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); }
.weir-ui-tabs button { min-height: 28px; padding: 0 10px; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; cursor: pointer; }
.weir-ui-tabs button[aria-selected="true"] { background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary); }
/* ---- Shared Segmented Control (radiogroup) ------------------------------ */
.weir-ui-segmented { box-sizing: border-box; display: inline-flex; flex-wrap: wrap; align-items: center; gap: 2px; max-width: 100%; padding: 3px; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-module-platform); }
.weir-ui-segmented-option { box-sizing: border-box; min-width: 0; min-height: 28px; display: inline-flex; align-items: center; justify-content: center; gap: 5px; padding: 0 10px; border: 0.5px solid transparent; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: var(--weir-font-small-size, 12px); line-height: var(--weir-font-small-line, 16px); font-weight: 500; white-space: nowrap; cursor: pointer; transition: background .12s ease, color .12s ease, box-shadow .12s ease; }
.weir-ui-segmented[data-size="md"] .weir-ui-segmented-option { min-height: 32px; padding: 0 12px; font-size: var(--weir-font-caption-size, 13px); line-height: var(--weir-font-caption-line, 18px); }
.weir-ui-segmented-option[aria-checked="true"] { background: var(--dsw-alias-settings-card-fill); border-color: var(--dsw-alias-border-l2); color: var(--dsw-alias-label-primary); font-weight: 600; box-shadow: var(--dsw-elevation-soft); }
.weir-ui-segmented-option[aria-checked="true"][data-accent="business"] { background: var(--dsw-alias-state-business-tertiary); border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 30%, transparent); color: var(--dsw-alias-state-business-primary); }
.weir-ui-segmented-option[aria-checked="true"][data-accent="done"] { background: color-mix(in srgb, var(--dsw-alias-state-done-primary) 12%, transparent); border-color: color-mix(in srgb, var(--dsw-alias-state-done-primary) 30%, transparent); color: var(--dsw-alias-state-done-primary); }
.weir-ui-segmented-option:disabled, .weir-ui-segmented-option[aria-disabled="true"] { cursor: not-allowed; opacity: .5; }
.weir-ui-segmented-option:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
@media (hover: hover) {
  .weir-ui-segmented-option:hover:not(:disabled):not([aria-checked="true"]) { background: var(--dsw-alias-card-fill-hover); color: var(--dsw-alias-label-primary); }
}
@media (prefers-reduced-motion: reduce) { .weir-ui-segmented-option { transition: none; } }

/* ---- Preferences & Taste Panel (layered surface & semantic visual UI) --- */
.weir-taste-page { overflow: hidden; }
.weir-taste-page .weir-ui-badge[data-variant="success"] { background: var(--dsw-alias-state-success-tertiary); }
.weir-taste-page .weir-ui-badge[data-variant="warn"] { background: var(--dsw-alias-state-warn-tertiary); }
.weir-taste-page .weir-ui-badge[data-variant="error"] { background: var(--dsw-alias-interactive-bg-hover-danger); }
.weir-taste-page .weir-ui-page-inner { gap: 14px; padding: 20px 24px; height: 100%; min-height: 0; overflow: hidden; }
.weir-taste-page .weir-ui-page-header { flex: 0 0 auto; align-items: center; }
.weir-taste-page .weir-ui-page-header > div { min-width: 0; }
.weir-taste-header-meta { box-sizing: border-box; display: inline-flex; align-items: center; gap: 6px; margin-top: 6px; padding: 3px 10px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-card-fill); color: var(--dsw-alias-label-secondary); font-size: var(--weir-font-small-size, 12px); line-height: var(--weir-font-small-line, 16px); max-width: 100%; }
.weir-taste-header-meta svg, .weir-taste-capacity-label svg { flex: none; }
.weir-taste-header-meta span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.weir-taste-nav-bar { flex: 0 0 auto; min-width: 0; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px 14px; }
.weir-taste-nav-bar .weir-ui-primary-nav { border: 0.5px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-module-platform); padding: 3px; gap: 2px; }
.weir-taste-nav-bar .weir-ui-primary-nav .weir-ui-button { gap: 6px; padding: 0 11px; color: var(--dsw-alias-label-secondary); }
.weir-taste-nav-bar .weir-ui-primary-nav .weir-ui-button[aria-pressed="true"] { background: var(--dsw-alias-settings-card-fill); border: 0.5px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-primary); font-weight: 600; box-shadow: var(--dsw-elevation-soft); }
.weir-taste-count-pill { display: inline-flex; align-items: center; justify-content: center; min-width: 18px; height: 18px; padding: 0 5px; border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-card-fill-hover); color: var(--dsw-alias-label-secondary); font-size: var(--dsw-font-xxxs-11-font-size); line-height: var(--dsw-font-xxxs-11-line-height); font-weight: 600; font-variant-numeric: tabular-nums; }
.weir-taste-count-pill[data-tone="warn"] { background: var(--dsw-alias-state-warn-tertiary); color: var(--dsw-alias-state-warn-label); }
.weir-taste-capacity { display: inline-flex; align-items: center; gap: 8px; padding: 5px 11px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-card-fill); color: var(--dsw-alias-label-secondary); font-size: var(--weir-font-small-size, 12px); line-height: var(--weir-font-small-line, 16px); }
.weir-taste-capacity-label { display: inline-flex; align-items: center; gap: 4px; font-weight: 500; white-space: nowrap; }
.weir-taste-capacity-track { position: relative; flex: 0 1 68px; min-width: 18px; height: 6px; display: flex; overflow: hidden; border-radius: var(--dsw-radius-xs); background: var(--dsw-alias-bg-module-platform); border: 0.5px solid var(--dsw-alias-border-l1); }
.weir-taste-capacity-pinned { height: 100%; background: var(--dsw-alias-state-business-primary); }
.weir-taste-capacity-auto { height: 100%; background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 40%, transparent); }
.weir-taste-capacity-ratio { color: var(--dsw-alias-label-primary); font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
.weir-taste-alerts:empty { display: none; }
.weir-taste-alerts { flex: 0 0 auto; min-width: 0; display: flex; flex-direction: column; gap: 8px; }
.weir-taste-banner { min-width: 0; width: 100%; display: flex; flex-direction: column; gap: 8px; }
.weir-taste-notice-list { display: flex; flex-direction: column; gap: 6px; max-height: 150px; overflow-y: auto; overscroll-behavior: contain; margin: 0; padding: 0; list-style: none; overflow-wrap: anywhere; }
.weir-taste-notice-list > * { flex: 0 0 auto; }
.weir-taste-notice-list .weir-taste-banner-row { align-items: center; }
.weir-taste-banner-row { min-width: 0; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
.weir-taste-canvas { flex: 1 1 0%; min-height: 0; min-width: 0; display: flex; flex-direction: column; gap: 12px; overflow: hidden; }
.weir-taste-view-scroll { flex: 1 1 0%; min-height: 0; min-width: 0; display: flex; flex-direction: column; gap: 14px; overflow-y: auto; overscroll-behavior: contain; padding-right: 2px; }
.weir-taste-view-scroll > * { flex: 0 0 auto; }
.weir-taste-view-scroll .weir-ui-section > * { min-width: 0; }
.weir-taste-attention { min-height: 0; max-height: 38%; flex: 0 1 auto; display: flex; flex-direction: column; gap: 8px; overflow-y: auto; overscroll-behavior: contain; }
.weir-taste-attention > * { flex: 0 0 auto; }
.weir-taste-trial-strip { flex: 0 0 auto; min-width: 0; display: flex; flex-direction: column; gap: 10px; padding: 12px 14px; border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, transparent); border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-state-warn-tertiary); box-shadow: inset 3px 0 0 var(--dsw-alias-state-warn-primary); }
.weir-taste-trial-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
.weir-taste-trial-title { margin: 0; display: inline-flex; align-items: center; gap: 6px; color: var(--dsw-alias-state-warn-label); font-size: var(--weir-font-body-size, 13px); line-height: var(--weir-font-body-line, 18px); font-weight: 600; }
.weir-taste-trial-list { min-width: 0; display: flex; flex-direction: column; gap: 6px; }
.weir-taste-trial-item { min-width: 0; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px 12px; padding: 8px 12px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-settings-card-fill); }
.weir-taste-trial-copy { min-width: 0; flex: 1 1 220px; display: grid; gap: 2px; overflow-wrap: anywhere; }
.weir-taste-decay-strip { flex: 0 0 auto; min-width: 0; }
.weir-taste-decay-strip .weir-ui-disclosure-trigger { border: 0.5px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-card-fill); }
.weir-taste-toolbar { flex: 0 0 auto; min-width: 0; display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.weir-taste-search-wrap { position: relative; flex: 1 1 200px; min-width: 0; display: flex; align-items: center; }
.weir-taste-search-icon { position: absolute; left: 9px; color: var(--dsw-alias-label-tertiary); pointer-events: none; display: inline-flex; }
.weir-taste-search-input::-webkit-search-cancel-button { appearance: none; }
.weir-taste-search-input { box-sizing: border-box; width: 100%; min-height: 32px; padding: 4px 28px 4px 30px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-card-fill); color: var(--dsw-alias-label-primary); font: inherit; font-size: var(--weir-font-caption-size, 13px); line-height: var(--weir-font-caption-line, 18px); }
.weir-taste-search-clear.weir-ui-button { padding: 0; min-height: 28px; position: absolute; right: 2px; width: 28px; height: 28px; display: inline-flex; align-items: center; justify-content: center; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer; }
@media (hover: hover) { .weir-taste-search-clear:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); } }
.weir-taste-filter-options:not([hidden]) { display: flex; flex-wrap: wrap; gap: 8px; }
.weir-taste-filter-options { min-width: 0; }
.weir-taste-filter-select { box-sizing: border-box; min-height: 32px; max-width: 160px; padding: 0 10px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-card-fill); color: var(--dsw-alias-label-primary); font: inherit; font-size: var(--weir-font-small-size, 12px); line-height: var(--weir-font-small-line, 16px); cursor: pointer; }
.weir-taste-scope-filter { min-width: 80px; }
.weir-taste-scope-field { width: 100%; min-width: 0; max-width: 100%; text-overflow: ellipsis; }
.weir-taste-scope-field:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
.weir-taste-layout { flex: 1 1 0%; min-height: 0; grid-template-columns: minmax(280px, 340px) minmax(0, 1fr); gap: 16px; }
.weir-taste-layout .weir-ui-record-list { gap: 6px; padding-right: 4px; }
.weir-taste-layout .weir-ui-record-detail-pane { gap: 12px; padding-right: 2px; }
.weir-taste-layout .weir-ui-record-back { align-self: flex-start; }
.weir-taste-row { box-sizing: border-box; width: 100%; min-height: 62px; display: flex; align-items: flex-start; gap: 10px; padding: 10px 12px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-card-fill); color: var(--dsw-alias-label-primary); text-align: start; white-space: normal; overflow-wrap: anywhere; cursor: pointer; transition: background .12s ease, border-color .12s ease; }
.weir-taste-row[data-tier="hot"] { box-shadow: inset 3px 0 0 color-mix(in srgb, var(--dsw-alias-state-business-primary) 55%, transparent); }
.weir-taste-row[aria-pressed="true"] { background: var(--dsw-alias-state-business-tertiary); border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 42%, transparent); box-shadow: inset 3px 0 0 var(--dsw-alias-state-business-primary); }
@media (hover: hover) {
  .weir-taste-row:hover:not(:disabled):not([aria-pressed="true"]) { background: var(--dsw-alias-card-fill-hover); border-color: var(--dsw-alias-border-l3); }
}
.weir-taste-row:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
.weir-taste-icon-badge { flex: none; width: 28px; height: 28px; display: inline-flex; align-items: center; justify-content: center; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-module-platform); border: 0.5px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); }
.weir-taste-row[aria-pressed="true"] .weir-taste-icon-badge { background: var(--dsw-alias-settings-card-fill); color: var(--dsw-alias-state-business-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 25%, transparent); }
.weir-taste-row-body { flex: 1 1 0%; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.weir-taste-row-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 6px; min-width: 0; }
.weir-taste-row-title { font-size: var(--weir-font-body-size, 13px); line-height: var(--weir-font-body-line, 18px); font-weight: 600; color: var(--dsw-alias-label-primary); }
.weir-taste-row-when { color: var(--dsw-alias-label-secondary); font-size: var(--weir-font-small-size, 12px); line-height: var(--weir-font-small-line, 16px); }
.weir-taste-row-icons { flex: none; display: inline-flex; align-items: center; gap: 5px; color: var(--dsw-alias-label-tertiary); margin-top: 2px; }
.weir-taste-trial-mark { color: var(--dsw-alias-state-warn-label); }
.weir-taste-row-icons .weir-taste-pin-mark { color: var(--dsw-alias-state-business-primary); }
.weir-taste-row-icons .weir-taste-warm-mark { color: var(--dsw-alias-state-done-primary); }
.weir-taste-decay-dot { width: 7px; height: 7px; border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-state-warn-primary); display: inline-block; }
.weir-taste-detail-card { min-width: 0; display: flex; flex-direction: column; gap: 14px; padding: 18px 20px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-xl); background: var(--dsw-alias-settings-card-fill); box-shadow: var(--dsw-elevation-soft); color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.weir-taste-detail-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; }
.weir-taste-detail-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0; }
.weir-taste-detail-tier-bar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; padding-bottom: 12px; border-bottom: 0.5px solid var(--dsw-alias-border-l1); }
.weir-taste-context-strip { display: flex; align-items: flex-start; gap: 8px; padding: 9px 12px; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-card-fill); color: var(--dsw-alias-label-primary); font-size: var(--weir-font-caption-size, 13px); line-height: var(--weir-font-caption-line, 18px); }
.weir-taste-context-icon { flex: none; margin-top: 2px; color: var(--dsw-alias-label-secondary); display: inline-flex; }
.weir-taste-context-label { color: var(--dsw-alias-label-secondary); font-weight: 600; margin-inline-end: 6px; }
.weir-taste-compare { min-width: 0; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.weir-taste-prefer-box { min-width: 0; display: flex; flex-direction: column; gap: 6px; padding: 13px 15px; border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 28%, transparent); border-radius: var(--dsw-radius-lg); background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 7%, var(--dsw-alias-settings-card-fill)); box-shadow: inset 3px 0 0 var(--dsw-alias-state-business-primary); }
.weir-taste-over-box { min-width: 0; display: flex; flex-direction: column; gap: 6px; padding: 13px 15px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-card-fill); }
.weir-taste-box-kicker { display: inline-flex; align-items: center; gap: 5px; font-size: var(--weir-font-small-size, 12px); line-height: var(--weir-font-small-line, 16px); font-weight: 600; }
.weir-taste-prefer-box .weir-taste-box-kicker { color: var(--dsw-alias-state-business-primary); }
.weir-taste-over-box .weir-taste-box-kicker { color: var(--dsw-alias-label-secondary); }
.weir-taste-prefer-heading { margin: 0; font-size: var(--weir-font-title-size, 16px); line-height: var(--weir-font-title-line, 24px); font-weight: 650; color: var(--dsw-alias-label-primary); white-space: pre-wrap; overflow-wrap: anywhere; }
.weir-taste-over-copy { margin: 0; font-size: var(--weir-font-body-size, 13px); line-height: var(--weir-font-body-line, 18px); color: var(--dsw-alias-label-secondary); white-space: pre-wrap; overflow-wrap: anywhere; }
.weir-taste-exceptions-box { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-card-fill); }
.weir-taste-metrics { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; padding: 10px 12px; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-card-fill); }
.weir-taste-metric { min-width: 0; display: flex; flex-direction: column; gap: 5px; }
.weir-taste-metric-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: var(--weir-font-small-size, 12px); line-height: var(--weir-font-small-line, 16px); color: var(--dsw-alias-label-secondary); }
.weir-taste-metric-label { display: inline-flex; align-items: center; gap: 4px; min-width: 0; }
.weir-taste-metric-value { font-weight: 650; color: var(--dsw-alias-label-primary); font-variant-numeric: tabular-nums; }
.weir-taste-metric-track { width: 100%; height: 5px; border-radius: var(--dsw-radius-xs); background: var(--dsw-alias-bg-module-platform); overflow: hidden; }
.weir-taste-metric-fill { height: 100%; border-radius: var(--dsw-radius-xs); }
.weir-taste-metric[data-metric="applied"] .weir-taste-metric-label { color: var(--dsw-alias-state-success-primary); }
.weir-taste-metric[data-metric="applied"] .weir-taste-metric-fill { background: var(--dsw-alias-state-success-primary); }
.weir-taste-metric[data-metric="recalled"] .weir-taste-metric-label { color: var(--dsw-alias-state-done-primary); }
.weir-taste-metric[data-metric="recalled"] .weir-taste-metric-fill { background: var(--dsw-alias-state-done-primary); }
.weir-taste-metric[data-metric="overridden"] .weir-taste-metric-label { color: var(--dsw-alias-state-warn-label); }
.weir-taste-metric[data-metric="overridden"] .weir-taste-metric-fill { background: var(--dsw-alias-state-warn-primary); }
.weir-taste-sources-box { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-card-fill); }
.weir-taste-sources-title { margin: 0; display: inline-flex; align-items: center; gap: 5px; font-weight: 600; color: var(--dsw-alias-label-secondary); font-size: var(--weir-font-small-size, 12px); line-height: var(--weir-font-small-line, 16px); }
.weir-taste-drawer { display: flex; flex-direction: column; gap: 8px; }
.weir-taste-drawer-panel > .weir-taste-sources-box { border: 0; padding: 0; }
.weir-taste-drawer-bar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding-top: 10px; border-top: 0.5px solid var(--dsw-alias-border-l1); }
.weir-taste-drawer-tab { min-height: 28px; display: inline-flex; align-items: center; gap: 5px; padding: 0 10px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-card-fill); color: var(--dsw-alias-label-secondary); font: inherit; font-size: var(--weir-font-small-size, 12px); line-height: var(--weir-font-small-line, 16px); font-weight: 500; cursor: pointer; }
.weir-taste-drawer-tab[aria-expanded="true"] { background: var(--dsw-alias-state-business-tertiary); border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 35%, transparent); color: var(--dsw-alias-state-business-primary); font-weight: 600; }
.weir-taste-drawer-tab:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
@media (hover: hover) { .weir-taste-drawer-tab:hover:not([aria-expanded="true"]) { background: var(--dsw-alias-card-fill-hover); color: var(--dsw-alias-label-primary); } }
.weir-taste-drawer-panel { min-width: 0; display: flex; flex-direction: column; gap: 10px; padding: 12px 14px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-card-fill); }
.weir-taste-markdown { min-width: 0; display: grid; gap: 8px; }
.weir-taste-tuple { min-width: 0; display: grid; gap: 8px; margin: 0; }
.weir-taste-tuple-row { min-width: 0; display: grid; gap: 2px; padding: 9px 12px; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-card-fill); }
.weir-taste-tuple-row dt { color: var(--dsw-alias-label-secondary); font-size: var(--weir-font-small-size, 12px); line-height: var(--weir-font-small-line, 16px); font-weight: 600; }
.weir-taste-change { display: grid; gap: 4px; }
.weir-taste-change del { color: var(--dsw-alias-label-secondary); }
.weir-taste-change ins { text-decoration: none; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-state-business-tertiary); }
.weir-taste-tuple-row dd { margin: 0; color: var(--dsw-alias-label-primary); white-space: pre-wrap; overflow-wrap: anywhere; }
.weir-taste-badges { min-width: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.weir-taste-chip-row { min-width: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.weir-taste-chip { min-height: 28px; display: inline-flex; align-items: center; gap: 5px; padding: 0 10px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-card-fill); color: var(--dsw-alias-label-secondary); font: inherit; font-size: var(--weir-font-small-size, 12px); line-height: var(--weir-font-small-line, 16px); cursor: pointer; }
.weir-taste-chip[aria-pressed="true"] { background: var(--dsw-alias-state-business-tertiary); border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 40%, transparent); color: var(--dsw-alias-state-business-primary); font-weight: 600; }
.weir-taste-chip:disabled { cursor: not-allowed; opacity: .55; }
.weir-taste-chip:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
.weir-taste-field-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.weir-taste-snippet { box-sizing: border-box; max-width: 100%; margin: 0; padding: 12px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-base); font-family: var(--dsw-font-mono); font-size: var(--weir-font-small-size, 12px); line-height: var(--weir-font-small-line, 16px); white-space: pre-wrap; overflow-wrap: anywhere; }
.weir-taste-editor-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.weir-taste-revisions { min-width: 0; display: flex; flex-direction: column; gap: 8px; margin: 0; padding: 0; list-style: none; }
.weir-taste-revisions li { min-width: 0; display: grid; gap: 6px; padding: 10px 12px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-settings-card-fill); }
.weir-taste-sync-dialog { box-sizing: border-box; width: min(580px, calc(100vw - 32px)); max-height: min(680px, calc(100dvh - 32px)); }
.weir-taste-sync-dialog[open] { display: flex; flex-direction: column; gap: 16px; }
.weir-taste-sync-dialog > * { flex: 0 0 auto; }
.weir-taste-sync-header > div { min-width: 0; overflow-wrap: anywhere; }
.weir-taste-sync-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.weir-taste-sync-header h2 { margin: 0; font-size: var(--weir-font-section-size, 18px); line-height: var(--weir-font-section-line, 26px); font-weight: 650; }
.weir-taste-sync-header .weir-ui-button { flex: none; min-width: 32px; min-height: 32px; padding: 0; }
.weir-taste-sync-header p { margin: 4px 0 0; color: var(--dsw-alias-label-secondary); font-size: var(--weir-font-caption-size, 13px); line-height: var(--weir-font-caption-line, 18px); }
.weir-taste-sync-cards { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.weir-taste-bindings { min-width: 0; display: grid; gap: 10px; }
.weir-taste-bindings button { overflow-wrap: anywhere; }
.weir-taste-sync-dialog .weir-ui-disclosure-trigger { text-align: start; overflow-wrap: anywhere; }
.weir-taste-sync-card-btn { box-sizing: border-box; min-height: 58px; min-width: 0; overflow-wrap: anywhere; display: flex; flex-direction: column; align-items: flex-start; justify-content: center; gap: 4px; padding: 10px 12px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-card-fill); color: var(--dsw-alias-label-primary); font: inherit; font-size: var(--weir-font-small-size, 12px); line-height: var(--weir-font-small-line, 16px); font-weight: 600; text-align: start; cursor: pointer; }
@media (hover: hover) { .weir-taste-sync-card-btn:hover:not(:disabled) { background: var(--dsw-alias-card-fill-hover); border-color: var(--dsw-alias-border-l3); } }
.weir-taste-sync-card-btn:disabled { cursor: not-allowed; opacity: .55; }
.weir-taste-sync-card-btn:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
.weir-taste-sync-form { min-width: 0; display: grid; gap: 10px; padding: 12px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-card-fill); }
.weir-taste-sync-file { min-width: 0; display: grid; justify-items: start; gap: 6px; }
/* Keep the native keyboard-operable picker; render the status separately so it can wrap. */
.weir-taste-sync-file input { min-width: 0; max-width: 100%; color: transparent; font: inherit; font-size: var(--weir-font-small-size, 12px); }
.weir-taste-sync-file input::file-selector-button { box-sizing: border-box; max-width: 100%; min-height: 32px; margin: 0; padding: 4px 8px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; cursor: pointer; }
.weir-taste-sync-file input:disabled::file-selector-button { opacity: .55; cursor: not-allowed; }
@media (hover: hover) {
  .weir-taste-sync-file input:not(:disabled)::file-selector-button:hover { background: var(--dsw-alias-interactive-bg-hover); }
}
.weir-taste-history-answer { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 8px; padding: 10px 12px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-card-fill); }
.weir-taste-history-answer[data-applied="true"] { background: var(--dsw-alias-state-success-tertiary); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 30%, transparent); }
.weir-taste-history-question { flex: 1 0 100%; }
.weir-taste-history-answer-label { display: inline-flex; align-items: center; gap: 5px; font-size: var(--weir-font-small-size, 12px); line-height: var(--weir-font-small-line, 16px); font-weight: 600; color: var(--dsw-alias-label-secondary); }
.weir-taste-history-answer[data-applied="true"] .weir-taste-history-question { flex: 1 0 100%; }
.weir-taste-history-answer[data-applied="true"] .weir-taste-history-answer-label { color: var(--dsw-alias-state-success-primary); }
.weir-taste-history-answer-value { font-weight: 600; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.weir-taste-empty-box { display: flex; flex-direction: column; align-items: flex-start; gap: 10px; padding: 16px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-card-fill); color: var(--dsw-alias-label-secondary); }
.weir-taste-full-width { width: 100%; }
.weir-taste-text-list { margin-block: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.weir-taste-title-button { min-width: 0; padding: 0; border: 0; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-weight: 600; text-align: start; overflow-wrap: anywhere; cursor: pointer; }
.weir-taste-title-button:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
.weir-taste-inactive-row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: 10px 12px; overflow-wrap: anywhere; background: var(--dsw-alias-card-fill); border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); }
.weir-taste-inactive-row:focus { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: -2px; }
.weir-taste-inactive-actions { flex: 0 0 auto; max-width: 100%; margin-inline-start: auto; }
.weir-taste-surface-card h3 { margin: 0; }
.weir-taste-surface-card { min-width: 0; display: flex; flex-direction: column; gap: 10px; overflow-wrap: anywhere; border: 0.5px solid var(--dsw-alias-border-l2); box-shadow: var(--dsw-elevation-soft); }
@media (max-width: 680px) {
  .weir-taste-compare, .weir-taste-editor-grid, .weir-taste-sync-cards, .weir-taste-metrics { grid-template-columns: minmax(0, 1fr); }
}
/* Under a narrow/short viewport, scroll the whole page rather than letting
   fixed chrome or notices consume the records' entire scrollport. */
@media (max-width: 760px), (max-height: 520px) {
  .weir-taste-page { overflow-y: auto; }
  .weir-taste-page .weir-ui-page-inner { height: auto; min-height: 100%; overflow: visible; padding: 14px 16px; gap: 12px; }
  .weir-taste-canvas, .weir-taste-attention, .weir-taste-view-scroll,
  .weir-taste-layout, .weir-taste-layout .weir-ui-record-list, .weir-taste-layout .weir-ui-record-detail-pane { flex: 0 0 auto; overflow: visible; max-height: none; }
  .weir-taste-notice-list { max-height: none; overflow: visible; }
}
@media (max-width: 760px) {
  .weir-taste-layout { grid-template-columns: minmax(0, 1fr); }
  .weir-taste-canvas[data-detail-open="true"] > .weir-taste-attention,
  .weir-taste-canvas[data-detail-open="true"] > .weir-taste-toolbar { display: none; }
  .weir-taste-search-wrap { flex-basis: 100%; }
  .weir-taste-inactive-actions { flex-basis: 100%; }
}
/* Reserve clearance for the collapsed Desktop shell's top-left controls.
   On narrow pages the clearance must sit outside the scrollport. */
.weir-taste-page .weir-ui-page-inner { padding-top: 52px; }
@media (max-width: 760px) {
  .weir-taste-page:not([data-visual-viewport="compact"]) { border-block-start: 52px solid var(--dsw-alias-bg-base); }
  .weir-taste-page:not([data-visual-viewport="compact"]) .weir-ui-page-inner { padding-top: 0; }
}
.weir-taste-page[data-visual-viewport="compact"] { overflow-y: auto; }
.weir-taste-page[data-visual-viewport="compact"] .weir-ui-page-inner { height: auto; min-height: 100%; overflow: visible; padding: 10px; gap: 10px; }
.weir-taste-page[data-visual-viewport="compact"] :is(.weir-taste-canvas, .weir-taste-attention, .weir-taste-view-scroll, .weir-taste-layout, .weir-ui-record-list, .weir-ui-record-detail-pane, .weir-taste-notice-list) { flex: 0 0 auto; overflow: visible; max-height: none; }
.weir-taste-page[data-visual-viewport="compact"] .weir-taste-canvas[data-detail-open="true"] > :is(.weir-taste-attention, .weir-taste-toolbar) { display: none; }
.weir-taste-page[data-visual-viewport="compact"] :is(.weir-taste-compare, .weir-taste-editor-grid, .weir-taste-metrics) { grid-template-columns: minmax(0, 1fr); }
.weir-taste-page[data-visual-viewport="compact"] .weir-taste-search-wrap { flex-basis: 100%; }
/* The native dialog lives in the top layer, but remains a descendant of the page. */
.weir-taste-page[data-visual-viewport="compact"] .weir-taste-sync-cards { grid-template-columns: minmax(0, 1fr); }
.weir-taste-card { position: relative; min-width: 0; display: grid; gap: 12px; border: 0.5px solid var(--dsw-alias-border-l2); }
.weir-taste-card[data-taste-card-state="grace_countdown"] { border-color: var(--dsw-alias-state-business-primary); }
.weir-taste-card[data-taste-card-state="held"] { border-color: var(--dsw-alias-state-warn-primary); }
.weir-taste-card .weir-ui-card-header { margin-bottom: 0; }
.weir-taste-progress-track { position: relative; width: 100%; height: 4px; overflow: hidden; border-radius: var(--dsw-radius-xs); background: var(--dsw-alias-bg-layer-2); }
.weir-taste-progress-fill { height: 100%; width: 100%; border-radius: var(--dsw-radius-xs); background: var(--dsw-alias-state-business-primary); transform-origin: left center; transition: transform .1s linear; }
@media (prefers-reduced-motion: reduce) { .weir-taste-progress-fill { transition: none; } }
.weir-taste-grace-actions { min-width: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.weir-taste-grace-actions .weir-ui-button { flex: 0 0 auto; font-variant-numeric: tabular-nums; }
.weir-taste-stop-button { border: 1px solid var(--dsw-alias-state-warn-primary); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-state-warn-label); font-weight: 600; }
@media (hover: hover) { .weir-taste-stop-button:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary); } }
.weir-taste-cited-chips { min-width: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.weir-taste-cited-chip { min-height: 24px; max-width: 100%; padding: 2px 8px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font: inherit; font-size: var(--weir-font-small-size, 12px); line-height: var(--weir-font-small-line, 16px); text-align: start; overflow-wrap: anywhere; cursor: pointer; }
.weir-taste-cited-chip:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
@media (hover: hover) { .weir-taste-cited-chip:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); } }
.weir-taste-checkbox-row { min-width: 0; display: flex; align-items: flex-start; gap: 8px; color: var(--dsw-alias-label-secondary); font-size: var(--weir-font-small-size, 12px); line-height: var(--weir-font-small-line, 16px); cursor: pointer; }
.weir-taste-checkbox-row input { flex: none; margin: 2px 0 0; }
.weir-taste-toggle-wrap { display: inline-flex; min-width: 0; font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px); line-height: calc(20px + var(--dsh-content-font-delta-secondary, 0px)); }
.weir-taste-toggle { box-sizing: border-box; display: inline-flex; align-items: center; gap: 6px; max-width: 100%; padding: 1px 8px; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-tertiary); font: inherit; font-variant-numeric: tabular-nums; line-height: inherit; white-space: nowrap; cursor: pointer; transition: background .12s ease, color .12s ease; }
.weir-taste-toggle[aria-checked="true"] { color: var(--dsw-alias-label-secondary); }
.weir-taste-toggle[data-error="true"] { color: var(--dsw-alias-state-error-primary); }
.weir-taste-toggle:disabled { cursor: not-allowed; opacity: .55; }
.weir-taste-toggle:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
@media (hover: hover) { .weir-taste-toggle:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); } }
.weir-taste-toggle-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: var(--dsw-alias-label-tertiary); }
.weir-taste-toggle[aria-checked="true"] .weir-taste-toggle-dot { background: var(--dsw-alias-state-success-primary); }
.weir-taste-toggle[data-error="true"] .weir-taste-toggle-dot { background: var(--dsw-alias-state-error-primary); }
.weir-taste-history-meta { min-width: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.weir-taste-card textarea:focus-visible, .weir-taste-card input:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
@media (max-width: 600px) {
  .weir-taste-grace-actions { align-items: stretch; }
  .weir-taste-grace-actions .weir-ui-button { flex: 1 1 auto; }
}
/* Custom Modes shares menu material and the settings control scale. */
.weir-mode-pill { display: inline-flex; align-items: center; min-width: 0; max-width: min(168px, 100%); border-radius: var(--dsw-radius-sm); }
.weir-mode-pill[data-active] { background: var(--dsw-alias-bg-layer-1); }
.weir-mode-pill[data-active] .weir-mode-icon:not([data-accent]) { color: var(--dsw-alias-state-business-primary); }
.weir-mode-pill[data-pending] { outline: 1px dashed var(--dsw-alias-label-tertiary); outline-offset: -1px; }
.weir-mode-pill .weir-ui-button { min-width: 0; padding: 0 6px; font-size: var(--dsw-font-xs-13-font-size); line-height: var(--dsw-font-xs-13-line-height); }
.weir-mode-pill svg, .weir-mode-row-icon { flex: none; }
.weir-ui-button.weir-mode-icon-button { box-sizing: border-box; width: 28px; min-width: 28px; height: 28px; flex: none; padding: 0; }
.weir-mode-icon-button[aria-pressed="true"] { color: var(--dsw-alias-state-business-primary); background: var(--dsw-alias-bg-layer-3); }
.weir-mode-warning-dot { flex: none; width: 6px; height: 6px; border-radius: var(--dsw-radius-xs); background: var(--dsw-alias-state-warn-primary); }
.weir-mode-icon[data-accent="blue"] { color: var(--dsw-alias-state-business-primary); }
.weir-mode-icon[data-accent="green"] { color: var(--dsw-alias-state-success-primary); }
.weir-mode-icon[data-accent="amber"] { color: var(--dsw-alias-state-warn-label); }
.weir-mode-icon[data-accent="red"] { color: var(--dsw-alias-state-error-primary); }
.weir-mode-icon[data-accent="purple"] { color: var(--dsw-alias-state-done-primary); }
.weir-ui-menu.weir-mode-menu { width: 300px; }
.weir-mode-menu .weir-ui-notice { margin: 4px; padding: 8px; }
.weir-mode-menu .weir-ui-menu-item { width: 100%; padding-block: 4px; }
.weir-mode-row-copy { min-width: 0; flex: 1; display: flex; flex-direction: column; }
.weir-mode-row-subtitle, .weir-mode-row-cue { color: var(--dsw-alias-label-secondary); font-size: var(--dsw-font-xs-13-font-size); line-height: var(--dsw-font-xs-13-line-height); }
.weir-mode-row-cue { min-width: 0; max-width: 40%; flex: none; }
.weir-mode-menu .weir-ui-menu-mark { display: inline-flex; flex: none; }
.weir-mode-studio .weir-ui-page-inner { max-width: 960px; height: auto; }
.weir-mode-layout { min-width: 0; display: flex; flex-wrap: wrap; align-items: flex-start; gap: 16px; }
.weir-mode-list { min-width: 0; flex: 1 1 160px; display: flex; flex-direction: column; gap: 12px; }
.weir-mode-list > * { flex: none; }
.weir-mode-list .weir-ui-button { width: 100%; justify-content: flex-start; }
.weir-mode-list .weir-ui-button[aria-pressed="true"] { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-3); }
.weir-mode-scope { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.weir-mode-scope h3 { margin: 0 0 2px; color: var(--dsw-alias-label-secondary); font-size: var(--dsw-font-xs-13-font-size); line-height: var(--dsw-font-xs-13-line-height); }
.weir-mode-editor { flex: 3 1 330px; box-sizing: border-box; min-width: 0; max-width: 100%; border: 0.5px solid var(--dsw-alias-settings-card-stroke); display: flex; flex-direction: column; gap: 12px; }
.weir-mode-editor > * { flex: none; }
.weir-mode-fields { min-width: 0; display: flex; flex-wrap: wrap; align-items: end; gap: 8px; }
.weir-mode-fields > * { flex: 1 1 120px; }
.weir-mode-identity > :first-child { flex: 3 1 150px; }
.weir-mode-identity > :not(:first-child) { flex-basis: 110px; }
.weir-mode-form-group { min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 8px; }
.weir-mode-check { display: flex; align-items: center; gap: 6px; min-height: 28px; overflow-wrap: anywhere; }
.weir-mode-check input { width: auto; min-height: 0; flex: none; }
.weir-mode-editor textarea { resize: vertical; }
.weir-mode-markdown { white-space: pre-wrap; overflow-wrap: anywhere; }
.weir-mode-editor output { display: block; overflow-wrap: anywhere; }
.weir-capability-skill-row { min-width: 0; display: flex; align-items: center; gap: 4px; }
.weir-capability-skill-row > label { flex: 1; min-width: 0; }
@media (max-width: 480px) {
  .weir-mode-studio .weir-ui-page-inner { padding: 12px; }
  .weir-mode-editor { padding: 12px; }
  .weir-mode-pill { max-width: min(132px, 100%); }
}
/* Session status: ambient composer badge and focused popover. */
.weir-status-dock-shell { display: inline-flex; min-width: 0; font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px); line-height: calc(20px + var(--dsh-content-font-delta-secondary, 0px)); }
.weir-status-dock { box-sizing: border-box; display: inline-flex; align-items: center; gap: 6px; max-width: 100%; padding: 1px 8px; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-tertiary); font: inherit; font-variant-numeric: tabular-nums; line-height: inherit; white-space: nowrap; cursor: pointer; transition: background .12s ease, color .12s ease; }
.weir-status-dock[data-tone="activity"] { color: var(--dsw-alias-label-secondary); }
.weir-status-dock[data-tone="attention"] { color: var(--dsw-alias-state-warn-label); }
.weir-status-dock[data-tone="error"] { color: var(--dsw-alias-state-error-primary); }
.weir-status-dock[aria-expanded="true"] { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }
.weir-status-dock-summary { min-width: 0; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.weir-status-phase { flex: none; display: inline-flex; align-items: center; gap: 6px; min-width: 0; white-space: nowrap; }
.weir-status-dot { flex: none; display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: var(--dsw-alias-label-tertiary); }
.weir-status-dot[data-size="lg"] { width: 8px; height: 8px; }
.weir-status-dot[data-tone="activity"] { background: var(--dsw-alias-state-business-primary); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-business-primary) 18%, transparent); }
.weir-status-dot[data-tone="attention"] { background: var(--dsw-alias-state-warn-primary); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-warn-primary) 18%, transparent); }
.weir-status-dot[data-tone="error"] { background: var(--dsw-alias-state-error-primary); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-error-primary) 18%, transparent); }
.weir-status-dot[data-tone="success"] { background: var(--dsw-alias-state-success-primary); }
.weir-status-dot[data-tone="neutral"] { background: var(--dsw-alias-label-tertiary); }
.weir-status-row-trailing { display: inline-flex; align-items: center; }
.weir-status-hover-line { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; color: var(--dsw-alias-label-secondary); font-size: var(--dsw-font-xxs-12-font-size); line-height: var(--dsw-font-xxs-12-line-height); }
.weir-status-popover { position: fixed; inset: auto; z-index: 1200; margin: 0; padding: 14px 16px; border-radius: var(--dsw-radius-lg); overflow-y: auto; overscroll-behavior: contain; font-size: var(--dsw-font-xxs-12-font-size); line-height: var(--dsw-font-xxs-12-line-height); }
.weir-status-popover:popover-open, .weir-status-popover:not([popover]) { display: flex; flex-direction: column; gap: 12px; }
.weir-status-popover > * { flex: 0 0 auto; min-width: 0; }
.weir-status-popover::backdrop { background: transparent; pointer-events: none; }
.weir-status-hero { display: flex; flex-direction: column; gap: 8px; }
.weir-status-hero-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-width: 0; }
.weir-status-hero-main { display: flex; align-items: center; gap: 9px; min-width: 0; }
.weir-status-hero-title { font-size: var(--dsw-font-s-14-font-size); line-height: var(--dsw-font-s-14-line-height); font-weight: 600; color: var(--dsw-alias-label-primary); }
.weir-status-hero-elapsed { flex: none; padding: 2px 7px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font-size: var(--dsw-font-xxs-12-font-size); line-height: var(--dsw-font-xxs-12-line-height); font-variant-numeric: tabular-nums; }
.weir-status-banner { padding: 7px 10px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font-size: var(--dsw-font-xxs-12-font-size); line-height: var(--dsw-font-xxs-12-line-height); }
.weir-status-banner[data-tone="activity"] { background: var(--dsw-alias-state-business-tertiary); color: var(--dsw-alias-state-business-primary); box-shadow: inset 2px 0 0 var(--dsw-alias-state-business-primary); }
.weir-status-banner[data-tone="attention"] { background: var(--dsw-alias-state-warn-tertiary); color: var(--dsw-alias-state-warn-label); box-shadow: inset 2px 0 0 var(--dsw-alias-state-warn-primary); }
.weir-status-section { display: flex; flex-direction: column; gap: 6px; padding-top: 10px; border-top: 0.5px solid var(--dsw-alias-border-l1); }
.weir-status-section-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.weir-status-section-label { font-size: var(--dsw-font-xxxs-11-font-size); line-height: var(--dsw-font-xxxs-11-line-height); font-weight: 600; color: var(--dsw-alias-label-tertiary); letter-spacing: .02em; }
.weir-status-section-count { font-size: var(--dsw-font-xxxs-11-font-size); line-height: var(--dsw-font-xxxs-11-line-height); font-weight: 500; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.weir-status-section-count[data-tone="activity"] { color: var(--dsw-alias-state-business-primary); }
.weir-status-empty { padding: 6px 2px; color: var(--dsw-alias-label-tertiary); font-size: var(--dsw-font-xxs-12-font-size); line-height: var(--dsw-font-xxs-12-line-height); }
.weir-status-child-list { display: flex; flex-direction: column; gap: 6px; max-height: 184px; overflow-y: auto; overscroll-behavior: contain; }
.weir-status-child-list > * { flex: 0 0 auto; }
.weir-status-group { padding: 2px 2px 0; color: var(--dsw-alias-label-tertiary); font-size: var(--dsw-font-xxxs-11-font-size); line-height: var(--dsw-font-xxxs-11-line-height); font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.weir-status-child { box-sizing: border-box; width: 100%; min-width: 0; display: flex; flex-direction: column; gap: 3px; padding: 8px 10px; border: 0; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; text-align: start; transition: background .12s ease; }
.weir-status-child[data-interactive="true"] { cursor: pointer; }
.weir-status-child-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
.weir-status-child-identity { display: flex; align-items: center; gap: 7px; min-width: 0; flex: 1 1 auto; }
.weir-status-child-name { font-size: var(--dsw-font-xs-13-font-size); line-height: var(--dsw-font-xs-13-line-height); font-weight: 500; color: var(--dsw-alias-label-primary); }
.weir-status-child-status { flex: none; display: inline-flex; align-items: center; gap: 5px; font-size: var(--dsw-font-xxxs-11-font-size); line-height: var(--dsw-font-xxxs-11-line-height); }
.weir-status-child-state { font-weight: 500; color: var(--dsw-alias-label-secondary); }
.weir-status-child-state[data-tone="activity"] { color: var(--dsw-alias-state-business-primary); }
.weir-status-child-state[data-tone="attention"] { color: var(--dsw-alias-state-warn-label); }
.weir-status-child-state[data-tone="error"] { color: var(--dsw-alias-state-error-primary); }
.weir-status-child-state[data-tone="success"] { color: var(--dsw-alias-state-success-primary); }
.weir-status-child-elapsed { color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.weir-status-child-arrow { display: inline-flex; align-items: center; color: var(--dsw-alias-label-tertiary); }
.weir-status-child-sub { padding-inline-start: 14px; color: var(--dsw-alias-label-tertiary); font-size: var(--dsw-font-xxxs-11-font-size); line-height: var(--dsw-font-xxxs-11-line-height); overflow-wrap: anywhere; }
.weir-status-child-note { padding-inline-start: 14px; color: var(--dsw-alias-label-secondary); font-size: var(--dsw-font-xxs-12-font-size); line-height: var(--dsw-font-xxs-12-line-height); }
.weir-status-footer { display: flex; flex-direction: column; gap: 10px; padding-top: 10px; border-top: 0.5px solid var(--dsw-alias-border-l1); }
.weir-status-metrics { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.weir-status-metric { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.weir-status-metric-label { font-size: var(--dsw-font-xxxs-11-font-size); line-height: var(--dsw-font-xxxs-11-line-height); color: var(--dsw-alias-label-tertiary); }
.weir-status-metric-value { font-size: var(--dsw-font-xs-13-font-size); line-height: var(--dsw-font-xs-13-line-height); font-weight: 500; color: var(--dsw-alias-label-primary); font-variant-numeric: tabular-nums; }
.weir-status-metric-value[data-tone="attention"], .weir-status-metric-sub[data-tone="attention"] { color: var(--dsw-alias-state-warn-label); }
.weir-status-metric-value[data-tone="error"], .weir-status-metric-sub[data-tone="error"] { color: var(--dsw-alias-state-error-primary); }
.weir-status-metric-sub { font-size: var(--dsw-font-xxxs-11-font-size); line-height: var(--dsw-font-xxxs-11-line-height); color: var(--dsw-alias-label-tertiary); }
.weir-status-shortcuts { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.weir-status-shortcut { box-sizing: border-box; width: 100%; min-width: 0; min-height: 32px; display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 0 10px; border: 0; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font: inherit; font-size: var(--dsw-font-xxs-12-font-size); line-height: var(--dsw-font-xxs-12-line-height); cursor: pointer; transition: background .12s ease, color .12s ease; }
.weir-status-shortcut[data-static="true"] { cursor: default; }
.weir-status-shortcut-label { font-weight: 500; }
.weir-status-shortcut-right { flex: none; display: inline-flex; align-items: center; gap: 4px; }
.weir-status-shortcut-count { color: var(--dsw-alias-label-primary); font-weight: 600; font-variant-numeric: tabular-nums; }
.weir-status-shortcut-arrow { display: inline-flex; align-items: center; color: var(--dsw-alias-label-tertiary); }
.weir-status-dock:focus-visible, .weir-status-child[data-interactive="true"]:focus-visible, .weir-status-shortcut:not([data-static="true"]):focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
@media (hover: hover) {
  .weir-status-dock:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }
  .weir-status-child[data-interactive="true"]:hover, .weir-status-shortcut:not([data-static="true"]):hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
}
/* Observation masking: compact transcript disclosure, visually aligned with native compaction. */
.weir-masking-row { min-width: 0; color: var(--dsw-alias-label-secondary); font-size: var(--dsw-font-xxs-12-font-size); line-height: var(--dsw-font-xxs-12-line-height); }
.weir-masking-head { display: flex; align-items: baseline; column-gap: 6px; row-gap: 2px; flex-wrap: wrap; width: 100%; box-sizing: border-box; min-height: 24px; padding: 2px 0; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: inherit; font: inherit; text-align: start; }
button.weir-masking-head { cursor: pointer; }
.weir-masking-leading { display: inline-grid; place-items: center; width: 16px; flex: none; align-self: center; }
.weir-masking-leading > * { grid-area: 1 / 1; }
.weir-masking-glyph { display: flex; }
.weir-masking-chevron { display: none; }
.weir-masking-head[aria-expanded="true"] .weir-masking-chevron { transform: rotate(90deg); }
.weir-masking-head:is(:hover, :focus-visible, [aria-expanded="true"]) .weir-masking-chevron { display: block; }
button.weir-masking-head:is(:hover, :focus-visible, [aria-expanded="true"]) .weir-masking-glyph { visibility: hidden; }
button.weir-masking-head:hover { background: var(--dsw-alias-interactive-bg-hover); }
.weir-masking-head:focus-visible, button.weir-masking-path:focus-visible, .weir-masking-output:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
.weir-masking-title { font-weight: 500; }
.weir-masking-meta { color: var(--dsw-alias-label-tertiary); min-width: 0; overflow-wrap: anywhere; }
.weir-masking-row[data-state="error"] .weir-masking-meta { color: var(--dsw-alias-state-error-primary); }
.weir-masking-list { display: flex; flex-direction: column; gap: 4px; overflow-y: auto; max-height: 240px; list-style: none; margin: 2px 0 4px 22px; padding: 4px 8px; border-inline-start: 0.5px solid var(--dsw-alias-border-l2); }
.weir-masking-list > * { flex: 0 0 auto; }
.weir-masking-item { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 8px; min-width: 0; }
.weir-masking-tag { padding-inline: 4px; border-radius: var(--dsw-radius-xs); background: var(--dsw-alias-bg-layer-3); overflow-wrap: anywhere; min-width: 0; }
.weir-masking-tag[data-tone="warn"] { color: var(--dsw-alias-state-warn-label); }
.weir-masking-tag[data-tone="success"] { color: var(--dsw-alias-state-success-primary); }
.weir-masking-path { min-width: 0; overflow-wrap: anywhere; font-family: var(--dsw-font-mono); }
button.weir-masking-path { padding: 0; border: 0; border-radius: var(--dsw-radius-xs); background: transparent; font-size: inherit; line-height: inherit; color: var(--dsw-alias-link); text-align: start; cursor: pointer; }
button.weir-masking-path:hover { text-decoration: underline; }
.weir-masking-output { max-height: 240px; overflow: auto; margin: 2px 0 4px 22px; padding: 6px 8px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); font-family: var(--dsw-font-mono); font-size: inherit; line-height: inherit; white-space: pre-wrap; overflow-wrap: anywhere; }
.weir-masking-group { display: flex; flex-direction: column; gap: 2px; max-height: 360px; overflow-y: auto; margin: 2px 0 4px 22px; padding-inline-start: 8px; border-inline-start: 0.5px solid var(--dsw-alias-border-l2); }
.weir-masking-group > *, .weir-masking-subrow > * { flex: 0 0 auto; }
.weir-masking-subrow { display: flex; flex-direction: column; min-width: 0; }
`;

    function WeirStyles() {
      return jsx.jsx("style", { children: WEIR_UI_CSS, "data-weir-ui-styles": "" });
    }

    const ICON_PATHS = {
      "check": ["m3 8.5 3.1 3.1L13 4.8"],
      "warning": ["M8 2.2 14.2 13H1.8L8 2.2ZM8 6v3.2M8 11.5v.1"],
      "error": [["circle", 8, 8, 5.8], "m5.8 5.8 4.4 4.4m0-4.4-4.4 4.4"],
      "info": [["circle", 8, 8, 5.8], "M8 7.2v4M8 4.8v.1"],
      "branch-check": [["circle", 3.2, 3, 1.3], ["circle", 3.2, 13, 1.3], "M3.2 4.3v7.4M3.2 7.8h2.5c1.6 0 2.2-.8 2.2-2.1v-.4", "m8.5 10.7 1.8 1.8 3.2-4"],
      "plus": ["M8 3.2v9.6M3.2 8h9.6"],
      "search": [["circle", 7, 7, 4.3], "m10.3 10.3 3.2 3.2"],
      "close": ["m4 4 8 8m0-8-8 8"],
      "pin": ["M5.5 2.5h5l-.8 3.8 2 1.8v1.1H4.3V8.1l2-1.8-.8-3.8ZM8 9.2v4.3"],
      "code": ["m5.5 4.8-3.2 3.2 3.2 3.2m5-6.4 3.2 3.2-3.2 3.2M9 3.5l-2 9"],
      "terminal": ["M3.2 3.2h9.6c.6 0 1 .4 1 1v7.6c0 .6-.4 1-1 1H3.2c-.6 0-1-.4-1-1V4.2c0-.6.4-1 1-1Zm1.6 3 2 1.8-2 1.8M8.5 10h2.7"],
      "bug": ["M5 7.2a3 3 0 0 1 6 0v3.3a3 3 0 0 1-6 0V7.2Zm0 .5L2.8 6.4m8.2 1.3 2.2-1.3M5 10.4H2.8m8.2 0h2.2M6.3 4.7 5.2 2.6m4.5 2.1 1.1-2.1M8 8v5"],
      "git-branch": [["circle", 4, 3, 1.4], ["circle", 4, 13, 1.4], ["circle", 12, 4, 1.4], "M4 4.4v7.2m8-6.2c0 2.6-2 4-4.6 4H4"],
      "book-open": ["M2.5 3.4c1.6-.6 3.5-.6 5.5.4 2-.9 3.9-1 5.5-.4v9.2c-1.6-.6-3.5-.5-5.5.4-2-.9-3.9-1-5.5-.4V3.4ZM8 3.8v9.2"],
      "beaker": ["M6 2.5h4M6.7 2.5v4l-3.5 5.3a1 1 0 0 0 .9 1.7h7.8a1 1 0 0 0 .9-1.7L9.3 6.5v-4M4.7 9.6h6.6"],
      "shield": ["M8 2.2 13.2 4v3.5c0 3-2.4 5.2-5.2 6.3-2.8-1.1-5.2-3.3-5.2-6.3V4L8 2.2Zm-2 5.7 1.4 1.5 2.7-2.8"],
      "rocket": ["M6.5 10.8 5.2 9.5c1-4.3 4.6-7 8.3-7 .1 3.7-2.7 7.3-7 8.3ZM5.8 7H4l-2 2 3.2.5m3.8.7V12l-2 2-.5-3.2m-2.4.8-1.6 1.6", ["circle", 10.3, 5.7, .8]],
      "sparkles": ["M8 2.2 9.1 5.6 12.5 6.7 9.1 7.8 8 11.2 6.9 7.8 3.5 6.7 6.9 5.6 8 2.2ZM12.3 10.4l.5 1.4 1.4.5-1.4.5-.5 1.4-.5-1.4-1.4-.5 1.4-.5.5-1.4Z"],
      get book() { return this["book-open"]; },
      "globe": [["circle", 8, 8, 5.8], "M2.4 8h11.2M8 2.2c1.8 1.7 2.6 3.7 2.6 5.8S9.8 12.1 8 13.8C6.2 12.1 5.4 10.1 5.4 8S6.2 3.9 8 2.2Z"],
      "folder": ["M2.2 4.3c0-.7.6-1.3 1.3-1.3h3l1.3 1.5h4.7c.7 0 1.3.6 1.3 1.3v6.2c0 .7-.6 1.3-1.3 1.3h-9c-.7 0-1.3-.6-1.3-1.3V4.3Z"],
      "lock": ["M4.2 7.3h7.6c.5 0 .9.4.9.9v4.4c0 .5-.4.9-.9.9H4.2c-.5 0-.9-.4-.9-.9V8.2c0-.5.4-.9.9-.9ZM5.5 7.3V5.4a2.5 2.5 0 0 1 5 0v1.9"],
      "sync": ["M13.2 7.5A5.2 5.2 0 0 0 4 4.8M2.8 8.5a5.2 5.2 0 0 0 9.2 2.7", "M3.8 2.6v2.4h2.4M12.2 13.4V11H9.8"],
      "history": ["M3.2 8a4.8 4.8 0 1 0 1.4-3.4L2.8 6.4", "M2.8 3.8v2.6h2.6M8 5.2V8l2 1.2"],
      "copy": ["M5.8 5.8h6.8c.5 0 .9.4.9.9v6c0 .5-.4.9-.9.9H5.8c-.5 0-.9-.4-.9-.9v-6c0-.5.4-.9.9-.9Z", "M3.4 10.2h-.3c-.5 0-.9-.4-.9-.9v-6c0-.5.4-.9.9-.9h6c.5 0 .9.4.9.9v.3"],
      "edit": ["M10.7 2.8 13.2 5.3 6 12.5 2.8 13.2 3.5 10l7.2-7.2Z"],
      "trash": ["M3 4.5h10M6 4.5V3.1c0-.4.3-.6.6-.6h2.8c.3 0 .6.2.6.6v1.4M4.4 4.5l.6 8.3c0 .4.4.7.8.7h4.4c.4 0 .8-.3.8-.7l.6-8.3"],
      "pause": ["M5.3 3.5h1.8v9H5.3v-9ZM8.9 3.5h1.8v9H8.9v-9Z"],
      "compass": [["circle", 8, 8, 5.8], "m10.4 5.6-1.4 3.4-3.4 1.4 1.4-3.4 3.4-1.4Z"],
      "bulb": ["M6.2 11.4h3.6M6.6 13.3h2.8M8 2.3a4 4 0 0 0-2.2 7.3c.4.3.6.7.6 1.2v.6h3.2v-.6c0-.5.2-.9.6-1.2A4 4 0 0 0 8 2.3Z"],
      "filter": ["M2.4 3.4h11.2L9.3 8.4v4.1l-2.6 1.1V8.4L2.4 3.4Z"],
      "thumb-up": ["M5.2 7.2 7.6 2.8c.8 0 1.4.6 1.4 1.4v2.3h3.3c.7 0 1.3.6 1.1 1.4l-.8 3.9c-.1.6-.7 1-1.3 1H5.2V7.2ZM2.6 7.2h2.6v5.6H2.6V7.2Z"],
      "refresh": ["M13 8a5 5 0 1 1-1.3-3.4L13.3 6M13.3 3.2V6h-2.8"],
      "download": ["M8 2.6v7.6M5 7.4 8 10.4l3-3M2.8 12.8h10.4"],
      "upload": ["M8 10.4V2.8M5 5.6 8 2.6l3 3M2.8 12.8h10.4"],
      "arrow-right": ["M3.2 8h9.6M9.2 4.4 12.8 8l-3.6 3.6"],
      "cat-architecture": ["M8 2.3 13.5 5.2 8 8.1 2.5 5.2 8 2.3ZM2.5 8.2 8 11.1l5.5-2.9M2.5 11.1 8 14l5.5-2.9"],
      "cat-ui": ["M2.6 3.6c0-.6.5-1 1-1h8.8c.6 0 1 .4 1 1v8.8c0 .6-.4 1-1 1H3.6c-.5 0-1-.4-1-1V3.6ZM2.6 6.4h10.8M6.5 6.4v7"],
      get "cat-coding"() { return this.code; },
      "cat-writing": ["M3.4 2.6h6.4l2.8 2.8v8c0 .5-.4.8-.8.8H3.4c-.5 0-.8-.3-.8-.8V3.4c0-.5.3-.8.8-.8ZM5 7.5h6M5 10.3h4.2"],
      "cat-workflow": [["circle", 3.6, 4.2, 1.4], ["circle", 12.4, 8, 1.4], ["circle", 3.6, 11.8, 1.4], "M5 4.2h2.2c1.4 0 2 .8 2 2.2v3.2c0 1.4-.6 2.2-2 2.2H5M9.2 8h1.8"],
      "cat-communication": ["M2.6 3.8c0-.7.6-1.2 1.2-1.2h8.4c.7 0 1.2.5 1.2 1.2v6c0 .7-.5 1.2-1.2 1.2H6.5L3.6 13.4V11h-.2c-.5 0-.8-.4-.8-.9V3.8Z"],
      "cat-general": ["M8 2.4 9.5 6l3.9.4-3 2.5.9 3.8L8 10.6l-3.3 2.1.9-3.8-3-2.5L6.5 6 8 2.4Z"],
    };

    function WeirIcon(props = {}) {
      const size = Number.isFinite(props.size) ? props.size : 16;
      const name = props.name ?? "branch-check";
      const spec = Object.hasOwn(ICON_PATHS, name) ? ICON_PATHS[name] : ICON_PATHS["branch-check"];
      const children = spec.map((item, idx) => Array.isArray(item)
        ? jsx.jsx(item[0], { cx: item[1], cy: item[2], r: item[3] }, idx)
        : jsx.jsx("path", { d: item }, idx));
      return jsx.jsxs("svg", {
        width: size, height: size, viewBox: "0 0 16 16", fill: "none",
        stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round",
        className: props.className, style: props.style, "aria-hidden": "true", "data-accent": props.accent,
        "data-weir-icon": name, children,
      });
    }

    function SegmentedControl(props) {
      const options = Array.isArray(props.options) ? props.options : [];
      const optionRefs = react.useRef([]);
      const disabledAll = props.disabled === true;
      const selectIndex = index => {
        const target = options[index];
        if (!target || disabledAll || target.disabled || props.pending) return;
        optionRefs.current[index]?.focus?.();
        if (target.value !== props.value) return props.onChange?.(target.value);
      };
      const enabledIndices = options.map((opt, idx) => (!disabledAll && !opt.disabled ? idx : -1)).filter(idx => idx >= 0);
      const activeIndex = enabledIndices.find(idx => options[idx].value === props.value) ?? enabledIndices[0];
      const onKeyDown = (event, currentIndex) => {
        if (!enabledIndices.length || props.pending) return;
        const pos = enabledIndices.indexOf(currentIndex);
        let nextIndex = -1;
        if (event.key === "ArrowRight" || event.key === "ArrowDown") {
          nextIndex = enabledIndices[(pos + 1) % enabledIndices.length];
        } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
          nextIndex = enabledIndices[(pos <= 0 ? enabledIndices.length - 1 : pos - 1)];
        } else if (event.key === "Home") {
          nextIndex = enabledIndices[0];
        } else if (event.key === "End") {
          nextIndex = enabledIndices[enabledIndices.length - 1];
        } else {
          return;
        }
        event.preventDefault?.();
        return selectIndex(nextIndex);
      };
      return jsx.jsx("div", {
        className: ["weir-ui-segmented", props.className].filter(Boolean).join(" "),
        role: "radiogroup",
        "aria-label": props.label,
        "aria-describedby": props.describedBy,
        "aria-busy": props.pending || undefined,
        "data-size": props.size ?? "sm",
        children: options.map((opt, idx) => {
          const selected = opt.value === props.value;
          const optDisabled = disabledAll || opt.disabled === true;
          const tabIndex = idx === activeIndex ? 0 : -1;
          return jsx.jsxs("button", {
            ref: node => { optionRefs.current[idx] = node; },
            type: "button",
            role: "radio",
            className: "weir-ui-segmented-option",
            "aria-checked": selected,
            "aria-disabled": props.pending || undefined,
            "data-accent": opt.accent,
            "data-value": opt.value,
            title: opt.title,
            disabled: optDisabled,
            tabIndex,
            onClick: () => selectIndex(idx),
            onKeyDown: event => onKeyDown(event, idx),
            children: [
              opt.icon ? jsx.jsx(WeirIcon, { name: opt.icon, size: props.size === "md" ? 14 : 13 }, "icon") : null,
              jsx.jsx("span", { children: opt.label }, "label"),
            ],
          }, opt.value);
        }),
      });
    }

    // React 18 reserves ref on function components; pass the native ref explicitly.
    function Button(props) {
      const { variant = "secondary", className = "", children, buttonRef, ...rest } = props;
      return jsx.jsx("button", {
        type: "button", ...rest, ref: buttonRef,
        className: ["weir-ui-button", className].filter(Boolean).join(" "),
        "data-variant": variant,
        "data-size": props.size ?? "sm",
        children,
      });
    }

    function Badge(props) {
      const variant = props.variant ?? "idle";
      const icon = props.icon ?? (variant === "success" ? "check" : variant === "warn" ? "warning" : variant === "error" ? "error" : "info");
      return jsx.jsxs("span", { className: "weir-ui-badge", "data-variant": variant, role: props.role ?? "status", children: [
        jsx.jsx(WeirIcon, { name: icon, size: props.size ?? 13 }, "icon"),
        jsx.jsx("span", { children: props.children }, "label"),
      ] });
    }

    function Field(props) {
      const hintId = props.hint && props.id ? `${props.id}-hint` : undefined;
      const childProps = props.children?.props ?? props.children;
      const control = hintId && props.children && typeof props.children === "object"
        ? react.cloneElement(props.children, { "aria-describedby": [childProps?.["aria-describedby"], hintId].filter(Boolean).join(" ") })
        : props.children;
      return jsx.jsxs("div", { className: "weir-ui-field", "data-field": props.id, children: [
        jsx.jsx("label", { htmlFor: props.id, className: props.labelClassName, children: props.label }, "label"),
        control,
        props.hint ? jsx.jsx("div", { id: hintId, className: "weir-ui-field-hint", children: props.hint }, "hint") : null,
      ] });
    }

    function LoadingState(props) {
      return jsx.jsx("div", { className: "weir-ui-state", role: "status", "aria-live": "polite", "aria-busy": true, children: props.children });
    }
    function EmptyState(props) {
      return jsx.jsx("div", { className: "weir-ui-state", role: "status", children: props.children });
    }
    function ErrorState(props) {
      return jsx.jsx("div", { className: "weir-ui-state", "data-variant": "error", role: "alert", children: props.children });
    }

    function Disclosure(props) {
      const generatedId = react.useId();
      const id = props.id ?? `weir-ui-${generatedId}`;
      const triggerRef = react.useRef(null);
      const [open, setOpen] = react.useState(props.defaultOpen === true);
      const contentRef = react.useRef(null);
      const revealTokenRef = react.useRef(0);
      const revealedRef = react.useRef(false);
      const revealFrameRef = react.useRef(null);
      const cancelReveal = () => {
        const frame = revealFrameRef.current;
        revealFrameRef.current = null;
        if (frame !== null) globalThis.cancelAnimationFrame?.(frame);
      };
      react.useEffect(() => {
        const token = ++revealTokenRef.current;
        revealedRef.current = false;
        cancelReveal();
        return () => {
          if (revealTokenRef.current === token) revealTokenRef.current += 1;
          cancelReveal();
        };
      }, [open]);
      react.useEffect(() => {
        if (!open || props.revealOnOpen !== "end" || props.revealReady === false || revealedRef.current || revealFrameRef.current !== null) return undefined;
        if (typeof globalThis.requestAnimationFrame !== "function") return undefined;
        const token = revealTokenRef.current;
        revealFrameRef.current = globalThis.requestAnimationFrame(() => {
          revealFrameRef.current = null;
          if (token !== revealTokenRef.current || !open || revealedRef.current) return;
          const target = contentRef.current;
          if (typeof target?.scrollIntoView !== "function") return;
          revealedRef.current = true;
          target.scrollIntoView({ block: "end", inline: "nearest", behavior: "instant" });
        });
        return cancelReveal;
      }, [open, props.revealOnOpen, props.revealReady]);
      const close = () => {
        setOpen(false);
        const target = props.returnFocus?.current ?? props.returnFocus ?? triggerRef.current;
        target?.focus?.();
      };
      return jsx.jsxs("div", { className: "weir-ui-disclosure", onKeyDown: event => {
        if (event.key !== "Escape" || !open) return;
        event.preventDefault();
        // Nested disclosures (grouped "More details"): close the innermost only.
        event.stopPropagation?.();
        close();
      }, children: [
        jsx.jsx("button", {
          ref: triggerRef, type: "button", className: "weir-ui-disclosure-trigger",
          "aria-expanded": open, "aria-controls": `${id}-content`,
          onClick: () => { if (open) close(); else { setOpen(true); props.onOpen?.(); } },
          children: props.label,
        }, "trigger"),
        open ? jsx.jsx("div", { ref: contentRef, id: `${id}-content`, role: "region", "aria-label": props.label, children: typeof props.children === "function" ? props.children() : props.children }, "content") : null,
      ] });
    }

    const scrollLocks = new WeakMap();
    const SCROLL_STYLES = ["overflow", "overflowX", "overflowY", "overscrollBehavior", "overscrollBehaviorX", "overscrollBehaviorY", "paddingRight", "paddingBottom", "overflowAnchor"];

    function acquireScrollLock(hostDocument, originElement, openModal) {
      if (!hostDocument || typeof hostDocument !== "object") { openModal(); return () => {}; }
      const view = hostDocument.defaultView ?? null;
      const root = hostDocument.documentElement ?? null;
      const body = hostDocument.body ?? null;
      const targets = [];
      const add = target => { if (target && !targets.includes(target)) targets.push(target); };
      add(view); add(root); add(body);
      for (const page of hostDocument.querySelectorAll?.(".weir-ui-page") ?? []) add(page);
      let current = focusTarget(originElement);
      while (current && current !== hostDocument) {
        const computed = view?.getComputedStyle?.(current) ?? current.computed;
        const overflowY = computed?.overflowY ?? current.style?.overflowY ?? current.style?.overflow;
        if (["auto", "scroll", "overlay"].includes(overflowY)) add(current);
        current = current.parentElement ?? null;
      }
      const preOpen = new Map(targets.map(target => [target, target === view
        ? { window: true, scrollX: target.scrollX, scrollY: target.scrollY }
        : { scrollTop: target.scrollTop, scrollLeft: target.scrollLeft }]));
      // Native showModal() can clamp fractional offsets; only mutate after it succeeds.
      openModal();
      let state = scrollLocks.get(hostDocument);
      if (!state) {
        state = { count: 0, snapshots: new Map() };
        scrollLocks.set(hostDocument, state);
      }
      for (const target of targets) {
        if (state.snapshots.has(target)) continue;
        if (target === view) {
          state.snapshots.set(target, { target, ...preOpen.get(target) });
          continue;
        }
        const style = target.style;
        if (!style) continue;
        const inline = Object.fromEntries(SCROLL_STYLES.map(name => [name, style[name] ?? ""]));
        state.snapshots.set(target, { target, inline, ...preOpen.get(target) });
        const computed = view?.getComputedStyle?.(target) ?? target.computed;
        const scrollbarWidth = target === root
          ? Math.max(0, (view?.innerWidth ?? 0) - (root.clientWidth ?? 0))
          : Math.max(0, (target.offsetWidth ?? 0) - (target.clientWidth ?? 0));
        const scrollbarHeight = target === root
          ? Math.max(0, (view?.innerHeight ?? 0) - (root.clientHeight ?? 0))
          : Math.max(0, (target.offsetHeight ?? 0) - (target.clientHeight ?? 0));
        if (scrollbarWidth > 0) {
          const padding = Number.parseFloat(computed?.paddingRight ?? "0") || 0;
          style.paddingRight = `${padding + scrollbarWidth}px`;
        }
        if (scrollbarHeight > 0) {
          const padding = Number.parseFloat(computed?.paddingBottom ?? "0") || 0;
          style.paddingBottom = `${padding + scrollbarHeight}px`;
        }
        style.overflow = "hidden";
        style.overflowX = "hidden";
        style.overflowY = "hidden";
        style.overscrollBehavior = "none";
        style.overscrollBehaviorX = "none";
        style.overscrollBehaviorY = "none";
        style.overflowAnchor = "none";
      }
      for (const [target, position] of preOpen) {
        if (position.window) {
          if (target.scrollX === position.scrollX && target.scrollY === position.scrollY) continue;
          if (typeof target.scrollTo === "function") target.scrollTo(position.scrollX, position.scrollY);
          else { target.scrollX = position.scrollX; target.scrollY = position.scrollY; }
        } else {
          target.scrollTop = position.scrollTop;
          target.scrollLeft = position.scrollLeft;
        }
      }
      for (const snapshot of state.snapshots.values()) {
        if (snapshot.onScroll) continue;
        const target = snapshot.target;
        const onScroll = () => {
          if (snapshot.window) {
            if (target.scrollX === snapshot.scrollX && target.scrollY === snapshot.scrollY) return;
            if (typeof target.scrollTo === "function") target.scrollTo(snapshot.scrollX, snapshot.scrollY);
            else { target.scrollX = snapshot.scrollX; target.scrollY = snapshot.scrollY; }
          } else {
            if (target.scrollTop !== snapshot.scrollTop) target.scrollTop = snapshot.scrollTop;
            if (target.scrollLeft !== snapshot.scrollLeft) target.scrollLeft = snapshot.scrollLeft;
          }
        };
        snapshot.onScroll = onScroll;
        target.addEventListener?.("scroll", onScroll);
      }
      state.count += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (scrollLocks.get(hostDocument) !== state) return;
        state.count -= 1;
        if (state.count > 0) return;
        for (const snapshot of [...state.snapshots.values()].reverse()) {
          const target = snapshot.target;
          if (snapshot.onScroll) { target.removeEventListener?.("scroll", snapshot.onScroll); snapshot.onScroll = null; }
          if (snapshot.window) {
            if (typeof target.scrollTo === "function") target.scrollTo(snapshot.scrollX, snapshot.scrollY);
            else { target.scrollX = snapshot.scrollX; target.scrollY = snapshot.scrollY; }
            continue;
          }
          for (const name of SCROLL_STYLES) target.style[name] = snapshot.inline[name];
          target.scrollTop = snapshot.scrollTop;
          target.scrollLeft = snapshot.scrollLeft;
        }
        scrollLocks.delete(hostDocument);
      };
    }

    function focusTarget(value) {
      const resolved = typeof value === "function" ? value() : value;
      return resolved && typeof resolved === "object" && "current" in resolved ? resolved.current : resolved;
    }

    function canRestoreFocus(target) {
      if (!target || target.isConnected === false || target.disabled === true || target.hidden === true) return false;
      if (target.getAttribute?.("aria-hidden") === "true") return false;
      if (typeof target.getClientRects === "function" && target.getClientRects().length === 0) return false;
      return typeof target.focus === "function";
    }

    // Returning focus must never move the page: `focus()` scrolls the nearest
    // scrollable ancestor into view, and after a confirmed action the origin may
    // be gone (fallback = the page navigation at the top). Preserve every
    // scroll container the focus return could touch — the `.weir-ui-page`
    // document scroller, the destination's overflow ancestors and the window —
    // across the focus call so a shrunk content region keeps its clamped
    // position instead of jumping to 0.
    function focusScrollers(hostDocument, destination) {
      const view = hostDocument?.defaultView ?? null;
      const scrollers = [];
      const add = target => { if (target && !scrollers.includes(target)) scrollers.push(target); };
      for (const page of hostDocument?.querySelectorAll?.(".weir-ui-page") ?? []) add(page);
      let current = destination?.parentElement ?? null;
      while (current && current !== hostDocument) {
        const computed = view?.getComputedStyle?.(current) ?? current.computed;
        const overflowY = computed?.overflowY ?? current.style?.overflowY ?? current.style?.overflow;
        if (["auto", "scroll", "overlay"].includes(overflowY)) add(current);
        current = current.parentElement ?? null;
      }
      return { view, scrollers };
    }

    function focusWithoutScroll(destination) {
      const hostDocument = destination?.ownerDocument ?? globalThis.document ?? null;
      const { view, scrollers } = focusScrollers(hostDocument, destination);
      const positions = scrollers.map(target => ({ target, scrollTop: target.scrollTop, scrollLeft: target.scrollLeft }));
      const windowPosition = view && Number.isFinite(view.scrollX) && Number.isFinite(view.scrollY)
        ? { scrollX: view.scrollX, scrollY: view.scrollY }
        : null;
      try { destination.focus({ preventScroll: true }); }
      catch { destination.focus(); }
      for (const position of positions) {
        if (position.target.scrollTop !== position.scrollTop) position.target.scrollTop = position.scrollTop;
        if (position.target.scrollLeft !== position.scrollLeft) position.target.scrollLeft = position.scrollLeft;
      }
      if (windowPosition && (view.scrollX !== windowPosition.scrollX || view.scrollY !== windowPosition.scrollY)) {
        if (typeof view.scrollTo === "function") view.scrollTo(windowPosition.scrollX, windowPosition.scrollY);
        else { view.scrollX = windowPosition.scrollX; view.scrollY = windowPosition.scrollY; }
      }
    }

    function restoreFocus(target, fallback) {
      const preferred = focusTarget(target);
      const alternate = focusTarget(fallback);
      const destination = canRestoreFocus(preferred) ? preferred : canRestoreFocus(alternate) ? alternate : null;
      if (destination) focusWithoutScroll(destination);
    }

    const MODAL_VIEWPORT_STYLES = ["left", "top", "right", "bottom", "margin", "maxWidth", "maxHeight"];

    function containModalInVisualViewport(dialog, view) {
      const viewport = view?.visualViewport;
      if (!viewport || !dialog?.style) return () => {};
      const inline = Object.fromEntries(MODAL_VIEWPORT_STYLES.map(name => [name, dialog.style[name] ?? ""]));
      const restore = () => {
        for (const name of MODAL_VIEWPORT_STYLES) dialog.style[name] = inline[name];
      };
      const contain = () => {
        const scale = Number(viewport.scale ?? 1);
        const offsetLeft = Number(viewport.offsetLeft ?? 0);
        const offsetTop = Number(viewport.offsetTop ?? 0);
        const width = Number(viewport.width);
        const height = Number(viewport.height);
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 || (scale === 1 && offsetLeft === 0 && offsetTop === 0)) {
          restore();
          return;
        }
        const availableWidth = Math.max(0, width - 16);
        const availableHeight = Math.max(0, Math.min(560, height - 16));
        dialog.style.maxWidth = `${availableWidth}px`;
        dialog.style.maxHeight = `${availableHeight}px`;
        const bounds = dialog.getBoundingClientRect?.();
        if (!bounds || !Number.isFinite(bounds.width) || !Number.isFinite(bounds.height)) return;
        dialog.style.margin = "0px";
        dialog.style.right = "auto";
        dialog.style.bottom = "auto";
        dialog.style.left = `${offsetLeft + Math.max(8, (width - bounds.width) / 2)}px`;
        dialog.style.top = `${offsetTop + Math.max(8, (height - bounds.height) / 2)}px`;
      };
      viewport.addEventListener?.("resize", contain);
      viewport.addEventListener?.("scroll", contain);
      // The dialog can grow without a viewport event (e.g. import or preview).
      const observer = typeof view.ResizeObserver === "function" ? new view.ResizeObserver(contain) : null;
      observer?.observe(dialog);
      contain();
      return () => {
        observer?.disconnect();
        viewport.removeEventListener?.("resize", contain);
        viewport.removeEventListener?.("scroll", contain);
        restore();
      };
    }

    function ModalFrame(props) {
      const internalDialogRef = react.useRef(null);
      const dialogRef = props.dialogRef ?? internalDialogRef;
      const [openError, setOpenError] = react.useState(null);
      const requestClose = reason => {
        if (props.pending !== true) props.onRequestClose?.(reason);
      };
      react.useEffect(() => {
        const hostDocument = globalThis.document;
        const dialog = dialogRef.current;
        const previous = focusTarget(props.returnFocus) ?? hostDocument?.activeElement ?? null;
        if (!dialog || typeof dialog.showModal !== "function") {
          const error = new Error("Native dialog is unavailable");
          setOpenError(error);
          restoreFocus(previous, props.returnFocusFallback);
          props.onOpenError?.(error);
          return undefined;
        }
        let releaseScrollLock;
        try {
          releaseScrollLock = acquireScrollLock(
            hostDocument,
            focusTarget(props.scrollOrigin) ?? previous,
            () => dialog.showModal(),
          );
        } catch (reason) {
          const error = reason instanceof Error ? reason : new Error(String(reason));
          setOpenError(error);
          restoreFocus(previous, props.returnFocusFallback);
          props.onOpenError?.(error);
          return undefined;
        }
        const releaseViewportContainment = containModalInVisualViewport(dialog, hostDocument?.defaultView);
        const initial = focusTarget(props.initialFocus) ?? dialog;
        initial?.focus?.();
        return () => {
          dialog.close?.();
          releaseViewportContainment();
          releaseScrollLock();
          const restore = props.shouldRestoreFocus ? props.shouldRestoreFocus() : props.restoreFocus !== false;
          if (restore) restoreFocus(previous, props.returnFocusFallback);
        };
      }, []);
      if (openError) return jsx.jsxs(ErrorState, { children: [
        jsx.jsx("span", { children: props.openErrorLabel ?? "The dialog could not be opened." }, "message"),
        jsx.jsx(Button, { variant: "secondary", onClick: () => {
          if (props.onDismissError) props.onDismissError(openError);
          else requestClose("open-error");
        }, children: props.dismissLabel ?? "Close" }, "dismiss"),
      ] });
      return jsx.jsx("dialog", {
        ref: dialogRef, id: props.id, className: props.className,
        role: "dialog", "aria-modal": true,
        "aria-labelledby": props["aria-labelledby"], "aria-describedby": props["aria-describedby"],
        "aria-busy": props.pending === true, tabIndex: props.tabIndex,
        onCancel: event => { event.preventDefault?.(); requestClose("escape"); },
        onClick: event => {
          if (!props.closeOnBackdrop || event.target !== dialogRef.current) return;
          const bounds = dialogRef.current?.getBoundingClientRect?.();
          const outside = !bounds || event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom;
          if (outside) requestClose("backdrop");
        },
        onKeyDown: props.onKeyDown,
        children: props.children,
      });
    }

    function ConfirmDialog(props) {
      const internalCancelRef = react.useRef(null);
      const internalConfirmRef = react.useRef(null);
      const cancelRef = props.cancelRef ?? internalCancelRef;
      const confirmRef = props.confirmRef ?? internalConfirmRef;
      const confirmStartedRef = react.useRef(false);
      const focusOriginRef = react.useRef(null);
      if (!focusOriginRef.current) {
        focusOriginRef.current = { target: focusTarget(props.returnFocus) ?? globalThis.document?.activeElement ?? null };
      }
      const returnFocusFallback = props.returnFocusFallback;
      const onCancel = () => { if (!props.pending) props.onCancel?.(); };
      const onConfirm = () => {
        if (props.pending || confirmStartedRef.current) return undefined;
        confirmStartedRef.current = true;
        let result;
        try { result = props.onConfirm?.(); }
        catch (error) {
          restoreFocus(focusOriginRef.current.target, returnFocusFallback);
          throw error;
        }
        return Promise.resolve(result).finally(() => {
          const restore = () => restoreFocus(focusOriginRef.current.target, returnFocusFallback);
          if (typeof globalThis.requestAnimationFrame === "function") globalThis.requestAnimationFrame(restore);
          else restore();
        });
      };
      const onKeyDown = event => {
        if (event.key === "Escape") {
          event.preventDefault();
          onCancel();
          return;
        }
        if (event.key !== "Tab" || !cancelRef.current || !confirmRef.current) return;
        event.preventDefault();
        (event.target === confirmRef.current ? cancelRef : confirmRef).current?.focus?.();
      };
      return jsx.jsx(ModalFrame, {
        id: props.id, className: "weir-ui-overlay weir-ui-dialog",
        "aria-labelledby": `${props.id}-title`, "aria-describedby": `${props.id}-body`,
        pending: props.pending === true, onKeyDown, onRequestClose: onCancel,
        initialFocus: cancelRef, returnFocus: props.returnFocus, returnFocusFallback,
        shouldRestoreFocus: () => !confirmStartedRef.current,
        scrollOrigin: props.scrollOrigin ?? props.returnFocus,
        openErrorLabel: props.openErrorLabel, dismissLabel: props.dismissLabel, onOpenError: props.onOpenError,
        onDismissError: props.onDismissError,
        children: [
          jsx.jsx("h2", { id: `${props.id}-title`, children: props.title }, "title"),
          jsx.jsx("div", { id: `${props.id}-body`, children: props.body }, "body"),
          jsx.jsxs("div", { className: "weir-ui-actions", children: [
            jsx.jsx(Button, { buttonRef: cancelRef, variant: "secondary", disabled: props.pending, onClick: onCancel, children: props.cancelLabel }, "cancel"),
            jsx.jsx(Button, { buttonRef: confirmRef, variant: props.danger ? "danger" : "primary", disabled: props.pending, onClick: onConfirm, children: props.confirmLabel }, "confirm"),
          ] }, "actions"),
        ],
      });
    }

    function PageHeader(props) {
      return jsx.jsxs("header", { className: "weir-ui-page-header", children: [
        jsx.jsxs("div", { children: [
          jsx.jsx("h1", { children: props.title }, "title"),
          props.description ? jsx.jsx("p", { children: props.description }, "description") : null,
        ] }, "titles"),
        props.actions ? jsx.jsx("div", { className: "weir-ui-actions", "data-page-actions": true, children: props.actions }, "actions") : null,
      ] });
    }

    function Section(props) {
      const headingId = props.id ? `${props.id}-heading` : undefined;
      return jsx.jsxs("section", { className: "weir-ui-section", "data-section": props.id, "aria-labelledby": headingId, children: [
        props.title ? jsx.jsxs("div", { className: "weir-ui-section-header", children: [
          jsx.jsxs("div", { children: [
            jsx.jsx("h2", { id: headingId, children: props.title }, "title"),
            props.description ? jsx.jsx("p", { children: props.description }, "description") : null,
          ] }, "heading"),
          props.actions ? jsx.jsx("div", { className: "weir-ui-actions", children: props.actions }, "actions") : null,
        ] }, "header") : null,
        props.children,
      ] });
    }

    function Row(props) {
      return jsx.jsxs("div", { className: "weir-ui-row", "data-row": props.id, children: [
        jsx.jsxs("div", { className: "weir-ui-row-main", children: [
          props.title ? jsx.jsx("strong", { className: "weir-ui-truncate", children: props.title }, "title") : null,
          props.description ? jsx.jsx("span", { className: "weir-ui-caption weir-ui-clamp-2", children: props.description }, "description") : null,
        ] }, "main"),
        props.actions ? jsx.jsx("div", { className: "weir-ui-row-actions", children: props.actions }, "actions") : null,
      ] });
    }

    function Notice(props) {
      const tone = props.tone ?? "neutral";
      return jsx.jsx("div", { className: "weir-ui-notice", "data-tone": tone, role: tone === "error" ? "alert" : "status", children: props.children });
    }

    function Skeleton(props) {
      return jsx.jsx("div", { className: "weir-ui-skeleton", "aria-hidden": "true", style: { height: `${props.height ?? 12}px`, width: props.width ?? "100%" } });
    }

    function Tabs(props) {
      const tabs = Array.isArray(props.tabs) ? props.tabs : [];
      return jsx.jsx("div", { className: "weir-ui-tabs", role: "tablist", children: tabs.map(tab => jsx.jsx("button", {
        type: "button", role: "tab", id: tab.id, "aria-selected": tab.id === props.value, "aria-controls": tab.controls,
        onClick: () => props.onChange?.(tab.id), children: tab.label,
      }, tab.id)) });
    }

    // ---- Anchored menu -------------------------------------------------------
    // Shared menu material: R16 outer + 4px padding + R12/H32 items. Placement
    // clamps to the viewport; a vertical flip wins over losing horizontal
    // alignment, matching the official overlay rule.

    function placeAnchoredMenu(anchor, menu) {
      const view = anchor.ownerDocument.defaultView;
      const viewport = view.visualViewport;
      const margin = 8;
      const gap = 4;
      const leftEdge = (viewport?.offsetLeft ?? 0) + margin;
      const topEdge = (viewport?.offsetTop ?? 0) + margin;
      const width = Math.max(0, (viewport?.width ?? view.innerWidth) - margin * 2);
      const height = Math.max(0, (viewport?.height ?? view.innerHeight) - margin * 2);
      const rightEdge = leftEdge + width;
      const bottomEdge = topEdge + height;
      const rect = anchor.getBoundingClientRect();
      const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
      menu.style.maxWidth = `${Math.min(360, width)}px`;
      const menuWidth = menu.offsetWidth;
      const menuHeight = Math.min(320, menu.scrollHeight);
      const below = clamp(rect.bottom + gap, topEdge, bottomEdge);
      const above = clamp(rect.top - gap, topEdge, bottomEdge);
      // Try below, then above, then clamp a scrollable panel to the larger side.
      const flip = menuHeight > bottomEdge - below && above - topEdge > bottomEdge - below;
      const maxHeight = Math.min(320, flip ? above - topEdge : bottomEdge - below);
      const canAlignStart = rect.left + menuWidth <= rightEdge;
      const left = clamp(canAlignStart ? rect.left : rect.right - menuWidth, leftEdge, Math.max(leftEdge, rightEdge - menuWidth));
      menu.style.left = `${left}px`;
      menu.style.top = `${flip ? above - Math.min(menuHeight, maxHeight) : below}px`;
      menu.style.maxHeight = `${maxHeight}px`;
    }

    function MenuItem(props) {
      const disabled = props.disabled === true;
      return jsx.jsx("button", {
        type: "button", role: props.checked === undefined ? "menuitem" : "menuitemradio", className: "weir-ui-menu-item", tabIndex: -1,
        "aria-checked": props.checked,
        "data-selected": props.selected === true || undefined,
        "aria-disabled": disabled || undefined, disabled,
        "data-menu-value": props.value,
        onClick: event => { if (disabled) return; props.onSelect?.(event); },
        children: props.children,
      });
    }

    function MenuSeparator() {
      return jsx.jsx("div", { className: "weir-ui-menu-separator", role: "separator" });
    }

    function Menu({ open, anchorRef, onClose, focusKey, label, modelPicker, className, portal, outsideRef, children }) {
      const menuRef = react.useRef(null);
      const items = () => Array.from(menuRef.current?.querySelectorAll('[role="menuitem"]:not([disabled]), [role="menuitemradio"]:not([disabled])') ?? []);
      const close = reason => {
        // For Tab, moving to the trigger BEFORE its default action preserves the
        // native next/previous tab stop (the rows themselves are not tab stops).
        anchorRef.current?.focus({ preventScroll: true });
        onClose?.(reason);
      };
      react.useLayoutEffect(() => {
        if (!open) return undefined;
        const anchor = anchorRef.current;
        const menu = menuRef.current;
        if (!anchor || !menu) return undefined;
        const view = anchor.ownerDocument.defaultView;
        const viewport = view.visualViewport;
        // A non-modal top-layer popover escapes clipping and containing blocks
        // in the settings/assistant scrollers without moving the menu in the DOM.
        menu.showPopover?.();
        const place = event => { if (event?.target !== menu) placeAnchoredMenu(anchor, menu); };
        place();
        const resize = view.ResizeObserver ? new view.ResizeObserver(() => place()) : null;
        resize?.observe(anchor);
        resize?.observe(menu);
        view.addEventListener("scroll", place, true);
        view.addEventListener("resize", place);
        viewport?.addEventListener("scroll", place);
        viewport?.addEventListener("resize", place);
        return () => {
          resize?.disconnect();
          view.removeEventListener("scroll", place, true);
          view.removeEventListener("resize", place);
          viewport?.removeEventListener("scroll", place);
          viewport?.removeEventListener("resize", place);
          menu.hidePopover?.();
        };
      }, [open, anchorRef]);
      react.useLayoutEffect(() => {
        if (!open || !anchorRef.current || !menuRef.current) return;
        const menu = menuRef.current;
        menu.scrollTop = 0;
        placeAnchoredMenu(anchorRef.current, menu);
        (items()[0] ?? menu).focus({ preventScroll: true });
      }, [open, anchorRef, focusKey]);
      react.useLayoutEffect(() => {
        const menu = menuRef.current;
        if (!open || !menu) return undefined;
        // Click (not pointerdown): the browser's pointer focus default has
        // already run, so it cannot override restoration on a focusable target.
        const onOutsideClick = event => {
          if (!menu.contains(event.target) && !anchorRef.current?.contains(event.target) && !outsideRef?.current?.contains(event.target)) close("outside");
        };
        menu.ownerDocument.addEventListener("click", onOutsideClick, true);
        return () => menu.ownerDocument.removeEventListener("click", onOutsideClick, true);
      }, [open, anchorRef, onClose, outsideRef]);
      if (!open) return null;
      const content = jsx.jsx("div", {
        ref: menuRef, className: ["weir-ui-menu", className].filter(Boolean).join(" "), role: "menu", "aria-label": label, tabIndex: -1,
        popover: typeof globalThis.HTMLElement?.prototype.showPopover === "function" ? "manual" : undefined,
        "data-model-picker": modelPicker || undefined,
        onKeyDown: event => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close("escape");
          } else if (event.key === "Tab") close("blur");
          else {
            const list = items();
            if (!list.length) return;
            const index = list.indexOf(event.target);
            let next;
            if (event.key === "ArrowDown") next = list[(index + 1) % list.length];
            else if (event.key === "ArrowUp") next = list[(index < 0 ? list.length - 1 : (index - 1 + list.length) % list.length)];
            else if (event.key === "Home") next = list[0];
            else if (event.key === "End") next = list[list.length - 1];
            else return;
            event.preventDefault();
            next.focus({ preventScroll: true });
            next.scrollIntoView({ block: "nearest", container: "nearest" });
          }
        },
        children,
      });
      return portal ? require("react-dom").createPortal(content, anchorRef.current.ownerDocument.body) : content;
    }

    exports.WEIR_UI_CSS = WEIR_UI_CSS;
    exports.WeirStyles = WeirStyles;
    exports.WeirIcon = WeirIcon;
    exports.SegmentedControl = SegmentedControl;
    exports.Button = Button;
    exports.Badge = Badge;
    exports.Field = Field;
    exports.LoadingState = LoadingState;
    exports.EmptyState = EmptyState;
    exports.ErrorState = ErrorState;
    exports.Disclosure = Disclosure;
    exports.ModalFrame = ModalFrame;
    exports.ConfirmDialog = ConfirmDialog;
    exports.PageHeader = PageHeader;
    exports.Section = Section;
    exports.Row = Row;
    exports.Notice = Notice;
    exports.Skeleton = Skeleton;
    exports.Tabs = Tabs;
    exports.Menu = Menu;
    exports.MenuItem = MenuItem;
    exports.MenuSeparator = MenuSeparator;
    return module.exports;
  },
});
