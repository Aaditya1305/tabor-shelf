// Shelf-owned styles for releases without the optional design packages.
const common = `
  --kit-font-ui: system-ui, sans-serif;
  --kit-font-data: ui-monospace, monospace;
  --kit-radius-control: 4px;
  --kit-radius-md: 8px;
  --kit-space-4: 4px; --kit-space-8: 8px; --kit-space-12: 12px;
  --kit-space-16: 16px; --kit-space-24: 24px; --kit-space-32: 32px;
`;
export const FALLBACK_TOKENS = `[data-kit-mode="cello-day"] {
  --kit-surface-canvas: #ffffff;
  --kit-surface-raised: #f5f5f5; --kit-surface-sunken: #ededed; --kit-surface-selected: #dce9fc;
  --kit-surface-hover: #e4e4e4; --kit-text-primary: #202020; --kit-text-muted: #595959;
  --kit-action-primary: #174da6; --kit-action-text: #174da6; --kit-text-on-action: #ffffff;
  --kit-border-default: #a0a0a0; --kit-border-strong: #595959; --kit-focus-ring: #174da6;
  --kit-status-danger-bg: #ffe5e5; --kit-status-danger-text: #8b1717;
  --kit-status-warn-bg: #fff0cf; --kit-status-warn-text: #704800;
  --kit-status-info-bg: #e3edff; --kit-status-info-text: #174da6;
  --kit-status-ok-bg: #e1f3e5; --kit-status-ok-text: #1c6030;${common}}
[data-kit-mode="cello-dusk"] {
  --kit-surface-canvas: #171717;
  --kit-surface-raised: #242424; --kit-surface-sunken: #101010; --kit-surface-selected: #263c58;
  --kit-surface-hover: #333333; --kit-text-primary: #f1f1f1; --kit-text-muted: #bdbdbd;
  --kit-action-primary: #9ac4ff; --kit-action-text: #9ac4ff; --kit-text-on-action: #122440;
  --kit-border-default: #777777; --kit-border-strong: #bdbdbd; --kit-focus-ring: #9ac4ff;
  --kit-status-danger-bg: #462020; --kit-status-danger-text: #ffbcbc;
  --kit-status-warn-bg: #443413; --kit-status-warn-text: #ffda8c;
  --kit-status-info-bg: #203553; --kit-status-info-text: #b3d0ff;
  --kit-status-ok-bg: #1b3d27; --kit-status-ok-text: #a6e6b7;${common}}
`;
export const FALLBACK_BUTTON = `.kit-button {
  display: inline-flex; align-items: center; justify-content: center; gap: var(--kit-space-8);
  padding: 8px 12px; border: 1px solid var(--kit-border-default); border-radius: var(--kit-radius-control);
  background: var(--kit-surface-raised); color: var(--kit-text-primary); font: inherit; cursor: pointer;
}
.kit-button[data-size="touch"] { min-block-size: 44px; }
.kit-button[data-style="primary"] { background: var(--kit-action-primary); color: var(--kit-text-on-action); border-color: transparent; }
.kit-button[data-style="danger"] { background: var(--kit-status-danger-bg); color: var(--kit-status-danger-text); }
.kit-button[aria-busy="true"] { cursor: progress; }
.kit-button[data-style="quiet"] { background: transparent; border-color: transparent; }
.kit-button:hover { filter: brightness(.9); }
.kit-button:disabled { opacity: .55; cursor: default; }
.kit-button:focus-visible { outline: 2px solid var(--kit-focus-ring); outline-offset: 2px; }
`;
export const FALLBACK_FIELD = `.kit-field { display: grid; gap: var(--kit-space-4); min-inline-size: 0; }
.kit-field__label { color: var(--kit-text-primary); font: inherit; }
.kit-field__input {
  box-sizing: border-box; width: 100%; min-inline-size: 0; min-block-size: 44px; padding: 8px 12px;
  border: 1px solid var(--kit-border-default); border-radius: var(--kit-radius-control);
  background: var(--kit-surface-canvas); color: var(--kit-text-primary); font: inherit;
}
.kit-field__input::placeholder { color: var(--kit-text-muted); opacity: 1; }
.kit-field__input:focus-visible { outline: 2px solid var(--kit-focus-ring); outline-offset: 2px; }
.kit-field__input:disabled { opacity: .55; }
.kit-field__input[aria-invalid="true"] { border-color: var(--kit-status-danger-text); }
.kit-field__help { margin: 0; color: var(--kit-text-muted); }
@media (pointer: coarse) { .kit-field__input { font-size: 16px; } }
`;
export const FALLBACK_SDK = `[data-slot="tabs-list"] { display: flex; gap: var(--kit-space-16); }
[data-slot="tabs-tab"] { color: var(--kit-text-muted); min-block-size: 44px; padding-block: 8px; }
[data-slot="tabs-tab"][data-selected] { color: var(--kit-action-text); box-shadow: inset 0 -2px currentColor; }
[data-slot="tabs-tab"]:focus-visible { outline: 2px solid var(--kit-focus-ring); outline-offset: -2px; }
`;
export const FALLBACK_PROTOTYPE = `.kit-prototype { color: var(--kit-text-primary); min-inline-size: 0; }
.kit-prototype__frame { border: 1px solid var(--kit-border-strong); }
.kit-prototype__bar, .kit-prototype__sizes { display: flex; flex-wrap: wrap; gap: 8px; }
.kit-prototype__bar { justify-content: space-between; padding: 8px; }
.kit-prototype__size { min-block-size: 44px; padding: 8px; font: inherit; border: 1px solid var(--kit-border-default); background: var(--kit-surface-raised); color: var(--kit-text-primary); cursor: pointer; }
.kit-prototype__size[aria-pressed="true"] { background: var(--kit-surface-selected); }
.kit-prototype__size:focus-visible, .kit-prototype__stage:focus-visible { outline: 2px solid var(--kit-focus-ring); outline-offset: 2px; }
.kit-prototype__stage { overflow: auto; background: var(--kit-surface-raised); }
.kit-prototype__stage iframe { display: block; margin-inline: auto; border: 0; max-inline-size: none; }
.kit-prototype__foot { margin-block-start: 16px; color: var(--kit-text-muted); }
`;
