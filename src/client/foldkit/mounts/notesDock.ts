import { Effect, Queue, Schema, Stream } from "effect";
import { Mount } from "foldkit";
import { m } from "foldkit/message";
import { HighlightAnchor } from "../../../shared/types/notes.ts";

/** How far the book and the dock move up, in pixels, to stay in sight. */
export const MeasuredNotesDock = m("MeasuredNotesDock", {
  bookLift: Schema.Number,
  keyboard: Schema.Number,
});

const GAP_PX = 12;

const passageEdges = (anchor: HighlightAnchor): { top: number; bottom: number } | null => {
  if (anchor.kind === "epub-cfi")
    return (
      document
        .querySelector(`.reader-surface [data-epubcfi="${CSS.escape(anchor.value)}"]`)
        ?.getBoundingClientRect() ?? null
    );
  // The two pages of a spread share their top and height, so either will do.
  const page = document.querySelector(".pdf-highlights")?.getBoundingClientRect();
  if (page === undefined || anchor.rects.length === 0) return null;
  return {
    top: page.top + page.height * Math.min(...anchor.rects.map(({ y }) => y)),
    bottom: page.top + page.height * Math.max(...anchor.rects.map(({ y, height }) => y + height)),
  };
};

const measure = (dock: HTMLElement, anchor: HighlightAnchor | null) => {
  const view = window.visualViewport;
  const covered =
    view === null || view.scale !== 1 ? 0 : window.innerHeight - view.height - view.offsetTop;
  const room = window.innerHeight - (dock.parentElement?.getBoundingClientRect().bottom ?? 0);
  const keyboard = Math.max(0, Math.round(covered - room));
  const track = document.querySelector<HTMLElement>(".pager-track");
  const passage = anchor === null ? null : passageEdges(anchor);
  if (track === null || passage === null) return MeasuredNotesDock({ bookLift: 0, keyboard });
  // Measured from the track, which the lift itself moves.
  const { top } = track.getBoundingClientRect();
  const hidden =
    passage.bottom - top + GAP_PX - (track.offsetHeight - dock.offsetHeight - keyboard);
  const spare = passage.top - top - GAP_PX;
  return MeasuredNotesDock({
    bookLift: Math.round(Math.max(0, Math.min(hidden, spare))),
    keyboard,
  });
};

/**
 * On a phone the composer and the open conversation lie over the bottom of the book. This keeps
 * the passage they are about above them, and both above the on-screen keyboard.
 */
export const KeepPassageInSight = Mount.defineStream(
  "KeepPassageInSight",
  { anchor: Schema.NullOr(HighlightAnchor) },
  MeasuredNotesDock,
)(
  ({ anchor }) =>
    (element) =>
      Stream.callback<typeof MeasuredNotesDock.Type>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const dock = element.closest<HTMLElement>(".notes-dock-body");
            if (dock === null) return () => {};
            let frame = 0;
            const remeasure = () => {
              cancelAnimationFrame(frame);
              frame = requestAnimationFrame(() => {
                Queue.offerUnsafe(queue, measure(dock, anchor));
              });
            };
            const resized = new ResizeObserver(remeasure);
            resized.observe(dock);
            // A jump to another passage draws its page later.
            const redrawn = new MutationObserver(remeasure);
            const book = document.querySelector(".reader-surface");
            if (book !== null) redrawn.observe(book, { childList: true, subtree: true });
            window.visualViewport?.addEventListener("resize", remeasure);
            return () => {
              cancelAnimationFrame(frame);
              resized.disconnect();
              redrawn.disconnect();
              window.visualViewport?.removeEventListener("resize", remeasure);
            };
          }),
          (stop) => Effect.sync(stop),
        ).pipe(Effect.andThen(Effect.never)),
      ),
);
