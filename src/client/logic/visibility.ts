export type ExpandedPane = "left" | "right" | null;

/** Moving the divider left uncovers the right pane, by way of the split when the left one was open. */
export function stepExpandedPane(pane: ExpandedPane, direction: "left" | "right"): ExpandedPane {
  const uncovered = direction === "left" ? "right" : "left";
  return pane === null || pane === uncovered ? uncovered : null;
}
