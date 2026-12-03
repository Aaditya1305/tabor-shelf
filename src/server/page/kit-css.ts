// Shelf-authored styles, served under the existing asset names and mode selectors.
import { FALLBACK_TOKENS, FALLBACK_BUTTON, FALLBACK_FIELD, FALLBACK_SDK, FALLBACK_PROTOTYPE } from "./fallback-css.ts";

export const LIGHT_MODE = "cello-day";
export const DARK_MODE = "cello-dusk";

/** One mode's declarations from tokens.css: the body of its [data-kit-mode="<slug>"] rule. */
export function modeBlock(tokensCss: string, slug: string): string {
  const m = new RegExp(`\\[data-kit-mode="${slug}"\\]\\s*\\{([^}]*)\\}`).exec(tokensCss);
  if (!m || !/--kit-surface-canvas:/.test(m[1]!)) throw new Error(`tokens.css has no ${slug} mode; check the shelf fallback stylesheet`);
  return m[1]!;
}

/** kit-mode.css: light by default, the dark mode's roles on the light mode's element under prefers-color-scheme: dark.
 *  :root[data-kit-mode] outranks tokens.css' bare [data-kit-mode] selector, so dark wins whatever the sheet order. */
export function modeSheet(tokensCss: string): string {
  return `/* Derived at start from the shelf tokens.css (src/server/page/kit-css.ts): ${DARK_MODE}'s roles when the phone is dark. */
:root { color-scheme: light; }
@media (prefers-color-scheme: dark) {
  :root[data-kit-mode="${LIGHT_MODE}"] {
    color-scheme: dark;${modeBlock(tokensCss, DARK_MODE)}  }
}
`;
}

const tokensCss = FALLBACK_TOKENS;

/** The served name of each kit stylesheet, and its text. */
export const KIT_CSS: Record<string, string> = {
  "tokens.css": tokensCss,
  "kit-mode.css": modeSheet(tokensCss),
  "kit-sdk.css": FALLBACK_SDK,
  "kit-button.css": FALLBACK_BUTTON,
  "kit-field.css": FALLBACK_FIELD,
  "kit-prototype.css": FALLBACK_PROTOTYPE,
};
