// @vitest-environment jsdom

import { Runtime } from "foldkit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  NotesModel,
  initialNotesModel,
  notesView,
  updateNotes,
  type NotesMessage,
} from "../../client/foldkit/notes.ts";

const filtered = (): NotesModel => ({
  ...initialNotesModel(),
  ready: true,
  filterTerms: [{ kind: "tag", value: "answer", negated: false }],
});

const filterInput = (): HTMLInputElement | null =>
  document.querySelector<HTMLInputElement>('input[aria-label="Filter notes"]');

const clearButton = (): HTMLButtonElement | undefined =>
  [...document.querySelectorAll("button")].find((button) => button.textContent === "Clear");

describe("the notes filter input", () => {
  let dispose = (): void => {};

  beforeEach(() => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      setTimeout(() => callback(performance.now()), 0),
    );
  });

  afterEach(() => {
    dispose();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });

  it("stays the same element when the filters are cleared, so typing right after is kept", async () => {
    const container = document.createElement("div");
    container.id = "notes-filter-input-test";
    document.body.appendChild(container);
    const handle = Runtime.embed(
      Runtime.makeElement<NotesModel, NotesMessage>({
        Model: NotesModel,
        container,
        init: () => [filtered(), []],
        update: (model, message) => [updateNotes(model, message)[0], []],
        view: (model, h) => notesView(model, { sourceId: "source-1", groupRef: "club-abc" }, h),
        devTools: false,
        slow: false,
      }),
    );
    dispose = () => handle.dispose();
    await vi.waitFor(() => expect(clearButton()).toBeDefined());
    const before = filterInput();

    clearButton()?.click();
    before?.focus();
    await vi.waitFor(() => expect(clearButton()).toBeUndefined());

    expect(before?.isConnected, "the input the reader is typing into is not replaced").toBe(true);
    expect(filterInput()).toBe(before);
    expect(document.activeElement, "moving the input in the page would drop its focus").toBe(
      before,
    );
  });
});
