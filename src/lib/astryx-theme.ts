import { defineTheme } from "@astryxdesign/core/theme";

/**
 * The app's Astryx theme: Astryx defaults, with the brand emerald (the color of
 * `src/web/pwa/icon.svg`, #059669) as the accent only. Surfaces, text, and borders stay the
 * Astryx neutrals. The values are the ones Astryx derives from the #059669 seed for each mode
 * (`defineTheme({ color: { accent } })`), which keep the contrast of text on and next to the
 * accent; the seed itself is not used because it also tints the neutrals.
 */
const accent: [light: string, dark: string] = ["#006E46", "#63DCA9"];

/**
 * The small controls of the app's dense rows and toolbars (`size="sm"`): 12px text on a 24px
 * row, as before Astryx. The Astryx default (14px on 28px) made every filter, row action, and
 * field in them larger. Medium controls keep the Astryx size.
 */
const compactControl = {
  "size:sm": {
    "--text-label-size": "var(--font-size-sm)",
    "--text-body-size": "var(--font-size-sm)",
    "--size-element-sm": "24px",
  },
};

/**
 * The rows of every popup menu (DropdownMenu items, its submenus, radio and checkbox rows, and
 * Selector options): 13px text on a 28px row. The Astryx default (14px with 6px padding, 36px
 * with an icon) made the account, More, and selector menus larger than the sidebar beside them.
 * Under a finger, `menuRowTouch` raises them, and the command palette's result items (36px by
 * default, which Astryx styles with no touch size of its own), to a 44px minimum.
 */
const menuRow = {
  base: {
    "--text-label-size": "0.8125rem",
    "--text-label-leading": "1.25rem",
    "--text-body-size": "0.8125rem",
    "--text-body-leading": "1.25rem",
    paddingBlock: "var(--spacing-1)",
  },
};
const menuRowTouch = { base: { minHeight: "2.75rem" } };

/**
 * The command palette's highlighted result, the one Enter runs, ringed the way a focused control is. Focus
 * stays in the search field while the arrow keys move the highlight, so the highlight is the only mark of
 * where they are, and the Astryx wash alone is about 1.1:1 against the list, under the 3:1 a state needs.
 * The ring takes the focus outline tokens, drawn inside the row so the scrolling list does not clip it.
 */
const paletteItemHighlight = {
  highlighted: {
    outlineWidth: "var(--focus-outline-width)",
    outlineStyle: "var(--focus-outline-style)",
    outlineColor: "var(--focus-outline-color)",
    outlineOffset: "calc(-1 * var(--focus-outline-width))",
  },
};

/**
 * Every radio circle (the menu radio rows, such as the account menu's languages, and RadioList):
 * 16px, in proportion to the 13-14px text beside it. The Astryx default (20px small, 24px medium)
 * drew the circle nearly twice the height of its label. The dot keeps its share of the circle.
 * An unchecked circle takes the secondary text colour for its edge: the default border is under
 * the 3:1 a control's boundary needs against the menu.
 */
const radioIndicator = {
  base: {
    width: "1rem",
    height: "1rem",
    ':not([data-checked="checked"])': {
      borderColor: "var(--color-text-secondary)",
    },
  },
};

/**
 * The resting edge of every field (text input, text area, selector, date input) and of an
 * unchecked checkbox box: the secondary text colour. The Astryx default, `--color-border-emphasized`,
 * is under the 3:1 a control's boundary needs against the page and cards. Only the resting edge is
 * set: a focused, status (error, warning, success), or disabled field and a checked box keep the
 * Astryx colours, which the theme layer would otherwise override, so the scope excludes them.
 */
const fieldRestingEdge = {
  ':not([data-status]):not([data-disabled]):not(:focus-within)': {
    borderColor: "var(--color-text-secondary)",
  },
};
const fieldEdge = { ...compactControl, base: fieldRestingEdge };
/** A selector's input look only; its ghost and secondary looks have no field edge to raise. */
const selectorEdge = { ...compactControl, "variant:input": fieldRestingEdge };
const checkboxIndicator = {
  base: {
    ":not([data-checked]):not([data-disabled])": {
      borderColor: "var(--color-text-secondary)",
    },
  },
};

/**
 * An off switch's track: the mid gray of the Astryx palette, `--color-border-gray`. A switch's track
 * needs 3:1 against what it sits on and its thumb 3:1 against the track; the Astryx default, the
 * translucent `--color-background-gray`, reaches only 1.2-1.7:1 for either, and the mid gray at least
 * 3.8:1 in both modes on the page, cards, and popovers. It is set as the switch's own gray, so the off
 * fill, its hover tint, and the disabled look still derive from it as in Astryx.
 */
const switchTrack = { base: { "--color-background-gray": "var(--color-border-gray)" } };

/**
 * A menu radio row's circle before its label under a finger too, where it is under a mouse and
 * where radios conventionally go. Astryx moves it to the row's end on a coarse pointer, so the
 * account menu's language choices put it on opposite sides on a phone and on a laptop.
 */
const menuRadioAtStart = { base: { order: "0", marginInlineStart: "0" } };

/**
 * A dialog's header (DialogHeader) in line with the dialog's body: the app's dialogs put their
 * content straight in the dialog, inside the dialog's own padding, so the header adds none of its
 * own across. The Astryx default indented the title and the close button by a further 16px.
 */
const dialogHeader = { "container:dialog": { "--layout-padding-own-outer-x": "0px" } };

/**
 * The owner's chat bubbles in the muted accent, so they read apart from the agent's neutral ones
 * at a glance, as in a messenger. The Astryx default gives both senders the same gray.
 */
const chatMessageBubble = { "sender:user+variant:filled": { backgroundColor: "var(--color-accent-muted)" } };

export const toodoTheme = defineTheme({
  name: "toodo",
  // Geist, loaded in `src/index.css`; Hangul and other scripts it lacks fall back to the
  // platform's default sans-serif font (Apple SD Gothic Neo on Apple devices) rather than the
  // system UI font, whose Hangul has different shapes and metrics.
  typography: { body: { family: "Geist Variable", fallbacks: "sans-serif" } },
  tokens: {
    "--color-accent": accent,
    "--color-text-accent": accent,
    "--color-icon-accent": accent,
    "--focus-outline-color": accent,
    "--color-accent-muted": ["rgba(0, 110, 70, 0.2)", "rgba(99, 220, 169, 0.25)"],
    "--color-on-accent": ["#FFFFFF", "#003D1A"],
  },
  components: {
    button: compactControl,
    "text-input": fieldEdge,
    "text-area": fieldEdge,
    selector: selectorEdge,
    "date-input": fieldEdge,
    "checkbox-indicator": checkboxIndicator,
    "number-input": compactControl,
    typeahead: compactControl,
    "segmented-control": compactControl,
    switch: switchTrack,
    "dropdown-menu-item": menuRow,
    "selector-option-row": menuRow,
    "command-palette-item": paletteItemHighlight,
    "radio-indicator": radioIndicator,
    "dropdown-menu-radio": menuRadioAtStart,
    "layout-header": dialogHeader,
    "chat-message-bubble": chatMessageBubble,
  },
  adaptations: {
    rules: [
      {
        when: { pointer: "coarse" },
        value: {
          components: {
            "dropdown-menu-item": menuRowTouch,
            "selector-option-row": menuRowTouch,
            "command-palette-item": menuRowTouch,
          },
        },
      },
    ],
  },
});
