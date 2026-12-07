import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { SupervisorScreen } from "@/lib/supervisor-status";
import {
  parsePlainScreen,
  parseStyledScreen,
  TERMINAL_BACKGROUND,
  TERMINAL_FOREGROUND,
  type TerminalStyle,
  wrapRows,
} from "@/lib/terminal-screen";

/** The share of the window's height the screen may take before it is scaled down to fit. */
const MAX_HEIGHT_SHARE = 0.6;
/** The smallest scale the text stays readable at; a screen wider than that allows is folded instead. */
const MIN_SCALE = 0.6;
/** The widest a letter's glyph is stretched to fill its two-cell slot. */
const MAX_STRETCH = 1.4;
/** The scripts whose wide characters are letters; emoji and symbols are left as the font draws them. */
const WIDE_LETTER = /[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

function cssOf(style: TerminalStyle): CSSProperties {
  const lines = [style.underline && "underline", style.strike && "line-through"].filter(Boolean).join(" ");
  return {
    color: style.color,
    ...(style.background !== undefined && { backgroundColor: style.background }),
    ...(style.bold && { fontWeight: 700 }),
    ...(style.dim && { opacity: 0.6 }),
    ...(style.italic && { fontStyle: "italic" }),
    ...(lines !== "" && { textDecorationLine: lines }),
  };
}

type Fit = { readonly scale: number; readonly height: number; readonly wrap: number | null };

/**
 * A lane's terminal lines as its terminal shows them: its colors and styles on the terminal's background, at the
 * terminal's width in cells, scaled down to the width it is given (and to most of the window's height) instead of
 * scrolling sideways. A screen too wide to stay readable that way is folded at the width that does, as a terminal
 * made that narrow would show it.
 */
export function TerminalScreen({ screen, label }: { screen: SupervisorScreen; label: string }) {
  const rows = useMemo(
    () => (screen.styled !== undefined ? parseStyledScreen(screen.styled) : parsePlainScreen(screen.text)),
    [screen.styled, screen.text],
  );
  const columns = Math.max(1, ...rows.map((row) => row.cells));
  const frame = useRef<HTMLElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState<Fit | null>(null);
  const [stretch, setStretch] = useState(1);
  const shown = useMemo(() => (fit?.wrap == null ? rows : wrapRows(rows, fit.wrap)), [rows, fit?.wrap]);
  const width = fit?.wrap ?? columns;

  useLayoutEffect(() => {
    const outer = frame.current;
    const inner = content.current;
    if (outer === null || inner === null) return;
    const settle = (next: Fit) =>
      setFit((last) => (last !== null && last.scale === next.scale && last.height === next.height && last.wrap === next.wrap ? last : next));
    const measure = () => {
      const style = getComputedStyle(outer);
      const available = outer.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      // A hidden tab has no width yet; it is measured again once it shows.
      if (available <= 0 || inner.offsetWidth === 0) return;
      const cell = inner.offsetWidth / width;
      // The font that draws wide letters is a fallback whose glyphs are narrower than two cells, which leaves a gap
      // around each one; the glyphs are stretched to fill the slot. offsetWidth ignores the transform that scales
      // the screen, so the sample is measured at its unscaled size.
      const sample = document.createElement("span");
      sample.style.display = "inline-block";
      sample.textContent = "한";
      inner.appendChild(sample);
      const glyph = sample.offsetWidth;
      inner.removeChild(sample);
      const factor = glyph > 0 ? Math.min(MAX_STRETCH, Math.max(1, (cell * 2) / glyph)) : 1;
      setStretch((last) => (last === factor ? last : factor));
      const line = inner.offsetHeight / shown.length;
      const tall = window.innerHeight * MAX_HEIGHT_SHARE;
      const whole = available / (columns * cell);
      if (whole >= MIN_SCALE) {
        const scale = Math.min(1, whole, Math.max(MIN_SCALE, tall / (rows.length * line)));
        settle({ scale, height: rows.length * line * scale, wrap: null });
        return;
      }
      const wrap = Math.max(1, Math.floor(available / (cell * MIN_SCALE)));
      const scale = Math.min(1, available / (wrap * cell));
      settle({ scale, height: wrapRows(rows, wrap).length * line * scale, wrap });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(outer);
    return () => observer.disconnect();
  }, [rows, shown, columns, width]);

  return (
    <figure
      ref={frame}
      aria-label={label}
      className="m-0 overflow-hidden rounded-md px-2 py-1.5"
      style={{ backgroundColor: TERMINAL_BACKGROUND, color: TERMINAL_FOREGROUND }}
    >
      <div style={fit === null ? undefined : { height: fit.height }}>
        <div
          ref={content}
          className="origin-top-left font-mono text-xs leading-snug whitespace-pre"
          style={{ width: `${width}ch`, ...(fit !== null && { transform: `scale(${fit.scale})` }) }}
        >
          {shown.map((row, index) => (
            <div key={index}>
              {row.runs.map((run, at) => (
                <span
                  key={at}
                  style={run.wide ? { ...cssOf(run.style), display: "inline-block", width: "2ch", textAlign: "center" } : cssOf(run.style)}
                >
                  {run.wide && stretch > 1 && WIDE_LETTER.test(run.text) ? (
                    <span style={{ display: "inline-block", transform: `scaleX(${stretch})`, transformOrigin: "center" }}>{run.text}</span>
                  ) : (
                    run.text
                  )}
                </span>
              ))}
              {row.runs.length === 0 && " "}
            </div>
          ))}
        </div>
      </div>
    </figure>
  );
}
