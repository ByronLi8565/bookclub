import * as Effect from "effect/Effect";
import type { Book } from "epubjs";
import type Section from "epubjs/types/section";
import { epubAnchor } from "../../../shared/types/notes.ts";
import { findAllRanges, type SearchMatch } from "../notes/highlights.ts";

/** Every match in the book, each with the CFI that finds it again. */
export const searchEpub = Effect.fn("searchEpub")(function* (book: Book, query: string) {
  if (query.trim() === "") return [];
  const sections: Section[] = [];
  book.spine.each((section: Section) => sections.push(section));
  const results: SearchMatch[] = [];
  for (const section of sections) {
    // Isolate each section: a spine item that fails to load (cover, nav, a
    // malformed doc) is skipped rather than aborting the whole scan.
    const found = yield* Effect.acquireUseRelease(
      // `load` resolves with `contents` (the <html> element), but sets
      // `section.document` to the parsed Document as a side effect —
      // that's what we need so `doc.body` (and its text) is reachable.
      Effect.tryPromise(() => Promise.resolve(section.load(book.load.bind(book)))),
      () =>
        Effect.sync(() =>
          findAllRanges(section.document, query).flatMap(({ range, excerpt }) => {
            const cfi = section.cfiFromRange(range);
            return cfi ? [{ anchor: epubAnchor(cfi), excerpt }] : [];
          }),
        ),
      () => Effect.sync(() => section.unload()),
    ).pipe(Effect.orElseSucceed((): SearchMatch[] => []));
    results.push(...found);
  }
  return results;
});
