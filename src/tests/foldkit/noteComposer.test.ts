// @vitest-environment jsdom

import { Runtime } from "foldkit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AttachedNoteHighlight,
  NotesModel,
  SubmittedNoteOperation,
  highlightNoteOp,
  initialNotesModel,
  notesView,
  updateNotes,
  type NotesCommand,
  type NotesMessage,
} from "../../client/foldkit/notes.ts";
import { NOTE_IMAGE_REMOVED, NOTE_IMAGE_TAG } from "../../client/logic/notes/noteImageElement.ts";
import { nextFrames } from "../../client/logic/mountSupport.ts";
import { makeHighlight, makeNote } from "../fixtures/notes.ts";
import { attachedEditor, stubAnimationFrames, writeBody } from "./noteEditorSupport.ts";

const IMAGE = "[[image:01ARZ3NDEKTSV4RRFFQ69G5FAV]]";

const note = makeNote({
  id: "note-1",
  sourceId: "source-1",
  author: { id: "reader-1", name: "Reader" },
  body: `the posted words\n\n${IMAGE}`,
});

const highlight = makeHighlight();

describe("the note composer", () => {
  let dispose = (): void => {};
  let model: NotesModel;
  let commands: NotesCommand[];

  beforeEach(() => {
    stubAnimationFrames();
    commands = [];
  });

  afterEach(() => {
    dispose();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });

  const openPanel = async (extractTags = true, start: Partial<NotesModel> = {}): Promise<void> => {
    model = { ...initialNotesModel(), ready: true, notes: [note], ...start };
    const container = document.createElement("div");
    container.id = "note-composer-test";
    document.body.appendChild(container);
    const handle = Runtime.embed(
      Runtime.makeElement<NotesModel, NotesMessage>({
        Model: NotesModel,
        container,
        init: () => [model, []],
        update: (current, message) => {
          const [next, requested] = updateNotes(current, message);
          model = next;
          commands.push(...requested);
          return [next, []];
        },
        view: (current, h) =>
          notesView(
            current,
            {
              sourceId: "source-1",
              groupRef: "club-abc",
              viewer: { userId: "reader-1", isOwner: true },
              extractTags,
            },
            h,
          ),
        devTools: false,
        slow: false,
      }),
    );
    dispose = () => handle.dispose();
    await vi.waitFor(() => expect(document.querySelector(".note-panel")).not.toBeNull());
  };

  const buttonCalled = (label: string) =>
    [...document.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === label || candidate.title === label,
    );

  const press = (label: string): void => {
    const button = buttonCalled(label);
    if (!button) throw new Error(`no ${label} button: ${document.body.innerHTML}`);
    button.click();
  };

  const editorShowing = async (body: string): Promise<Element> => {
    await vi.waitFor(() => expect(model.draft).toBe(body));
    await nextFrames();
    const input = document.querySelector(".note-editor-input");
    if (!input) throw new Error(`no editor: ${document.body.innerHTML}`);
    return input;
  };

  const discarded = () => commands.filter((command) => command.name === "DiscardNoteImage");

  const posted = () =>
    commands.flatMap((command) =>
      command.name === "EnqueueNoteOperation" ? [command.args.op] : [],
    );

  it("leaves a posted note's image alone when its edit is cancelled", async () => {
    await openPanel();
    press("Edit");
    await editorShowing(note.body);

    press("Cancel");

    await vi.waitFor(() => expect(model.editingNoteId).toBeNull());
    expect(discarded()).toEqual([]);
  });

  it("leaves a posted image alone when it is taken out of an edit that is then abandoned", async () => {
    await openPanel();
    press("Edit");
    const input = await editorShowing(note.body);
    input
      .querySelector(NOTE_IMAGE_TAG)
      ?.dispatchEvent(new CustomEvent(NOTE_IMAGE_REMOVED, { bubbles: true }));
    await editorShowing("the posted words");

    press("Cancel");

    await vi.waitFor(() => expect(model.editingNoteId).toBeNull());
    expect(discarded()).toEqual([]);
  });

  it.each([
    ["Publish", { composing: true }, { kind: "add" }],
    ["Reply", { replyingToNoteId: note.id }, { kind: "reply", parent: note.id }],
    ["Save", { editingNoteId: note.id }, { kind: "edit", noteId: note.id }],
  ])("takes the hashtag that ends a note on %s", async (_label, open, op) => {
    await openPanel(true, open);
    writeBody(attachedEditor(await editorShowing("")), "Great ##theme");
    await editorShowing("Great ##theme");

    document.querySelector<HTMLButtonElement>("button.primary")?.click();

    await vi.waitFor(() => expect(posted()).toHaveLength(1));
    expect(posted()[0]).toMatchObject({
      ...op,
      body: "Great",
      [op.kind === "edit" ? "addTags" : "tags"]: ["theme"],
    });
  });

  it("posts the hashtag as written when the reader turned hashtags off", async () => {
    await openPanel(false, { composing: true, draft: "Great ##theme" });
    await editorShowing("Great ##theme");

    press("Publish");

    await vi.waitFor(() => expect(posted()).toHaveLength(1));
    expect(posted()[0]).toMatchObject({ body: "Great ##theme" });
    expect(posted()[0]).not.toHaveProperty("tags");
  });

  it("keeps a passage and the edit it was added to, down to the saved note", async () => {
    const editing = { ...initialNotesModel(), editingNoteId: note.id, draft: note.body };
    const [attached] = updateNotes(editing, AttachedNoteHighlight({ highlight }));
    await openPanel(true, { ...attached, ready: true, notes: [note] });
    await editorShowing(`${note.body}\n\n> passage`);
    press("Save");

    await vi.waitFor(() => expect(posted()).toHaveLength(1));
    expect(posted()[0]).toMatchObject({ kind: "edit", body: `${note.body}\n\n> passage` });
  });

  const filterInput = () =>
    document.querySelector<HTMLInputElement>('input[aria-label="Filter notes"]');

  it("keeps the filter input in place when the filters are cleared, so typing goes on", async () => {
    await openPanel(true, { filterTerms: [{ kind: "tag", value: "answer", negated: false }] });
    const before = filterInput();

    press("Clear");
    before?.focus();
    await vi.waitFor(() => expect(buttonCalled("Clear")).toBeUndefined());

    expect(before?.isConnected, "the input the reader is typing into is not replaced").toBe(true);
    expect(filterInput()).toBe(before);
    expect(document.activeElement, "moving the input in the page would drop its focus").toBe(
      before,
    );
  });

  it("adds no filter when Enter is pressed in an empty filter box", async () => {
    await openPanel();
    const input = filterInput()!;
    const enter = () =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    enter();
    input.value = "Reader";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() =>
      expect(document.querySelector(".note-filter-suggestions")).not.toBeNull(),
    );
    enter();

    await vi.waitFor(() => expect(model.filterTerms).toHaveLength(1));
  });

  it("posts a highlight without touching the draft that is open", () => {
    const drafting: NotesModel = {
      ...initialNotesModel(),
      groupRef: "club-abc",
      replyingToNoteId: note.id,
      draft: "half a thought",
      uploadedImageIds: ["image-1"],
    };
    const op = highlightNoteOp("source-1", highlight);

    const [next, requested] = updateNotes(drafting, SubmittedNoteOperation({ op }));

    expect(next).toEqual(drafting);
    expect(requested.map((command) => command.name)).toEqual(["EnqueueNoteOperation"]);
  });
});
