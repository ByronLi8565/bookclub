import { describe, expect, it } from "vitest";
import { ChangedNotes } from "../../client/foldkit/resources/noteAgent.ts";
import {
  AttachedNoteHighlight,
  StartedNoteReply,
  CancelledNoteComposer,
  StartedNoteEdit,
  SubmittedNoteDraft,
  initialNotesModel,
  updateNotes,
  type NotesModel,
} from "../../client/foldkit/notes.ts";
import { addNoteOp } from "../../client/logic/notes/noteOps.ts";
import type { Highlight } from "../../shared/types/notes.ts";
import { makeHighlight, makeNote } from "../fixtures/notes.ts";

const highlight = makeHighlight();
const note = makeNote({ id: "note-1", body: "passage", highlights: [highlight] });

const panel = (over: Partial<NotesModel> = {}): NotesModel => ({
  ...initialNotesModel(),
  connectionKey: "club-alpha",
  notes: [note],
  ...over,
});
const editing = { composer: { kind: "edit", noteId: note.id } } as const;
const replying = { composer: { kind: "reply", noteId: note.id } } as const;

const attach = (model: NotesModel, added: Highlight) =>
  updateNotes(model, AttachedNoteHighlight({ highlight: added }))[0];

describe("a passage attached to the draft", () => {
  it("is known by where it points, since each selection of it has a new id", () => {
    const once = attach(panel(), highlight);
    expect(attach(once, { ...highlight, id: "highlight-2" }).draftHighlights).toEqual([highlight]);
  });

  it("gives way to a second one, keeping what was written under it", () => {
    const second = makeHighlight({
      id: "second",
      anchor: { kind: "epub-cfi", value: "epubcfi(/6/4)" },
      quote: { ...highlight.quote, exact: "passage B" },
    });
    const written = { ...attach(panel(), highlight), draft: "> passage\n\nmy thought" };
    expect(attach(written, second)).toMatchObject({
      draft: "> passage B\n\nmy thought",
      draftHighlights: [second],
    });
  });

  it.each([editing, replying])("joins an open $composer.kind as a quote after its text", (open) => {
    expect(attach(panel({ ...open, draft: "half a thought" }), highlight)).toMatchObject({
      ...open,
      draft: "half a thought\n\n> passage\n\n",
      draftHighlights: [],
      composerGeneration: 1,
    });
  });
});

describe("uploads of a draft that is put away", () => {
  const imageId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const uploaded = panel({
    composer: { kind: "new" },
    draft: "words",
    uploadedImages: [{ groupRef: "club-alpha", imageId }],
  });

  it.each([
    ["cancelling", CancelledNoteComposer()],
    ["starting a reply", StartedNoteReply({ noteId: note.id })],
    ["starting an edit", StartedNoteEdit({ noteId: note.id })],
    ["posting without it", SubmittedNoteDraft({ op: addNoteOp("source-1", "words", []) })],
  ])("are deleted on %s", (_name, message) => {
    const [next, commands] = updateNotes(uploaded, message);
    expect(commands).toContainEqual(
      expect.objectContaining({
        name: "DiscardNoteImage",
        args: { groupRef: "club-alpha", imageId },
      }),
    );
    expect(next.uploadedImages).toEqual([]);
  });

  it("are kept when a posted note shows them, wherever it was posted from", () => {
    const posted = { ...note, body: `copied\n\n[[image:${imageId}:50]]` };
    const [, commands] = updateNotes({ ...uploaded, notes: [posted] }, CancelledNoteComposer());
    expect(commands).toEqual([]);
  });
});

it.each([editing, replying])(
  "keeps the draft as a new note when the note its $composer.kind is on is deleted",
  (open) => {
    const deleteNote = (model: NotesModel) =>
      updateNotes(model, ChangedNotes({ notes: [], pendingNoteIds: [], failedNoteIds: [] }))[0];

    expect(deleteNote(panel({ ...open, draft: "my words" }))).toMatchObject({
      draft: "my words",
      composer: { kind: "new" },
    });
    const untouched = panel({ ...open, draft: open === editing ? note.body : "" });
    expect(deleteNote(untouched)).toMatchObject({ draft: "", composer: null });
  },
);

it("keeps a draft posted before there is anything open to keep it", () => {
  const drafted = panel({ composer: { kind: "new" }, draft: "words", connectionKey: null });
  const post = SubmittedNoteDraft({ op: addNoteOp("source-1", "words", []) });
  expect(updateNotes(drafted, post)).toEqual([drafted, []]);
});
