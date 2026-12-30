// @vitest-environment jsdom

import { afterAll, beforeAll, describe, it } from "vitest";
import { blockquote } from "../../client/logic/notes/format.ts";
import {
  FocusedNoteHighlight,
  NotesModel,
  initialNotesModel,
  notesView,
  type NotesMessage,
} from "../../client/foldkit/notes.ts";
import { avatarFor, highlight, notes, rootNote, viewer } from "./notesFixture.ts";
import { expectRecordedParity, renderFoldkit } from "./parity.ts";

const sourceId = rootNote.sourceId;
const groupRef = "club-alpha";
const bookTitles = new Map([[sourceId, "The Book"]]);

const ready: NotesModel = { ...initialNotesModel(), ready: true, notes };
const originalTimezone = process.env.TZ;

const foldkitPanel = (model: NotesModel) =>
  renderFoldkit<NotesModel, NotesMessage>({
    Model: NotesModel,
    model,
    view: (current, h) =>
      notesView(
        current,
        {
          sourceId,
          groupRef,
          viewer,
          avatarFor,
          bookTitles,
          canWrite: true,
          showTags: true,
          extractTags: true,
          jumpToHighlight: () => FocusedNoteHighlight({ highlightId: null }),
        },
        h,
      ),
  });

describe("note panel parity", () => {
  beforeAll(() => {
    process.env.TZ = "America/Chicago";
  });
  afterAll(() => {
    process.env.TZ = originalTimezone;
  });

  it("renders the thread", async () => {
    expectRecordedParity("notes-thread", await foldkitPanel(ready));
  });

  it("marks an unsynced note", async () => {
    expectRecordedParity(
      "notes-unsynced",
      await foldkitPanel({ ...ready, pendingNoteIds: [notes[0].id], failedNoteIds: [notes[1].id] }),
    );
  });

  it("renders the loading panel", async () => {
    expectRecordedParity("notes-loading", await foldkitPanel(initialNotesModel()));
  });

  it("opens the composer on a quoted passage", async () => {
    // The passage lands in the body as a blockquote and the highlight itself
    // stays out of sight — no chip, and no separate control to attach it with.
    expectRecordedParity(
      "notes-composing",
      await foldkitPanel({
        ...ready,
        composer: { kind: "new" },
        draft: `${blockquote(highlight.quote.exact)}\n\n`,
        draftHighlights: [highlight],
      }),
    );
  });

  it("renders the empty panel", async () => {
    expectRecordedParity("notes-empty", await foldkitPanel({ ...ready, notes: [] }));
  });
});
