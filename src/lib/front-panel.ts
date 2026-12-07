/**
 * Which of the two floating panels, the chat popup and a task's details sheet, lies on top where
 * they overlap on desktop widths: the one used last, like sticky notes. The chat lies on top unless
 * the root carries `data-front-panel="details"`, which the `details-front` variant in
 * `src/index.css` reads to drop the chat below the details.
 */
export function bringToFront(panel: "chat" | "details") {
  if (panel === "details") {
    document.documentElement.dataset.frontPanel = "details";
  } else {
    delete document.documentElement.dataset.frontPanel;
  }
}
