// @vitest-environment jsdom

import { afterAll, beforeAll, describe, it } from "vitest";
import {
  FocusedNoteHighlight,
  NotesModel,
  initialNotesModel,
  notesView,
  type NotesMessage,
} from "../../client/foldkit/notes.ts";
import { highlight, notes, rootNote, viewer } from "./notesFixture.ts";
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
          avatarImageIds: new Map(),
          bookTitles,
          canWrite: true,
          showTags: true,
          extractTags: true,
          narrow: false,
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
    expectRecordedParity(
      "notes-composing",
      await foldkitPanel({ ...ready, composer: { kind: "new" }, draftHighlights: [highlight] }),
    );
  });

  it("renders the empty panel", async () => {
    expectRecordedParity("notes-empty", await foldkitPanel({ ...ready, notes: [] }));
  });
});
