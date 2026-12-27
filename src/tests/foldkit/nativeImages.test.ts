// @vitest-environment jsdom

import { NATIVE_SESSION_TOKEN } from "../fixtures/nativePlatform.ts";
import { Schema } from "effect";
import { Runtime } from "foldkit";
import type { Html, HtmlBuilder } from "foldkit/html";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noteBodyView } from "../../client/foldkit/noteBody.ts";
import { sessionImageView } from "../../client/foldkit/sessionImage.ts";
import { registerSessionImageElement } from "../../client/logic/net/sessionImage.ts";
import {
  NOTE_IMAGE_TAG,
  registerNoteImageElement,
  type NoteImageWidget,
} from "../../client/logic/notes/noteImageElement.ts";
import { noteImageBlock } from "../../shared/notes/images.ts";

registerNoteImageElement();
registerSessionImageElement();

const AVATAR = "/users/reader-1/avatar/avatar-1";
const IMAGE_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

const requests: { url: string; authorization: string | null }[] = [];
const live = new Set<string>();
let status = 200;

const render = (view: (h: HtmlBuilder<never>) => Html) => {
  const container = document.createElement("div");
  container.id = crypto.randomUUID();
  document.body.appendChild(container);
  return Runtime.embed(
    Runtime.makeElement({
      Model: Schema.Null,
      container,
      init: () => [null, []],
      update: () => [null, []],
      view: (_model, h: HtmlBuilder<never>) => view(h),
      devTools: false,
      slow: false,
    }),
  );
};

const shownSources = () =>
  [...document.querySelectorAll("img")].map((image) => image.getAttribute("src"));

/** Lets a finished download and any release it queued run. */
const settled = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve);
  });

const noteImage = (src: string): NoteImageWidget => {
  // SAFETY: the registered `<note-image>` element implements this contract.
  const widget = document.createElement(NOTE_IMAGE_TAG) as NoteImageWidget;
  document.body.appendChild(widget);
  widget.src = src;
  return widget;
};

describe("images in the native app", () => {
  beforeEach(() => {
    requests.length = 0;
    live.clear();
    status = 200;
    let nextUrl = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      requests.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
      });
      return Promise.resolve(new Response("picture", { status }));
    });
    URL.createObjectURL = () => {
      nextUrl += 1;
      const url = `blob:${nextUrl}`;
      live.add(url);
      return url;
    };
    URL.revokeObjectURL = (url) => void live.delete(url);
  });
  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  it("shows views' images from the Worker, and lets them go with the view", async () => {
    const running = render((h) =>
      h.div(
        [],
        [
          sessionImageView({ src: AVATAR, alt: "" }, h),
          sessionImageView({ src: AVATAR, alt: "Upload 1", imageClass: "group-image-preview" }, h),
          noteBodyView(
            noteImageBlock({ id: IMAGE_ID, width: 50 }),
            { refs: new Map(), imageUrlBase: "/groups/club/images" },
            h,
          ),
        ],
      ),
    );

    await vi.waitFor(() => expect(shownSources()).toEqual(["blob:1", "blob:1", "blob:2"]));
    expect(document.querySelector("img.group-image-preview")?.getAttribute("alt")).toBe("Upload 1");
    const authorization = `Bearer ${NATIVE_SESSION_TOKEN}`;
    expect(requests).toEqual([
      { url: `https://bookclub.byron.land${AVATAR}`, authorization },
      { url: `https://bookclub.byron.land/groups/club/images/${IMAGE_ID}`, authorization },
    ]);

    running.dispose();
    document.body.replaceChildren();
    await vi.waitFor(() => expect([...live]).toEqual([]));
  });

  it("keeps a shared image until the last place showing it is gone", async () => {
    const [first, second] = [noteImage(AVATAR), noteImage(AVATAR)];
    await vi.waitFor(() => expect(shownSources()).toEqual(["blob:1", "blob:1"]));

    first.remove();
    document.body.insertBefore(second, document.body.firstChild);
    await settled();

    expect(shownSources()).toEqual(["blob:1"]);
    expect([...live]).toEqual(["blob:1"]);
    expect(requests).toHaveLength(1);
  });

  it("releases an image that was taken away while it was downloading", async () => {
    const created = vi.spyOn(URL, "createObjectURL");
    noteImage(AVATAR).remove();

    await vi.waitFor(() => expect(created).toHaveBeenCalled());
    await vi.waitFor(() => expect([...live]).toEqual([]));
  });

  it("asks again for an image that failed to download", async () => {
    status = 503;
    noteImage(AVATAR);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await settled();
    expect(shownSources()).toEqual([null]);

    status = 200;
    noteImage(AVATAR);
    await vi.waitFor(() => expect(shownSources()).toEqual([null, "blob:1"]));
  });

  it("shows the local preview of a picture still being uploaded", () => {
    noteImage("blob:preview");

    expect(shownSources()).toEqual(["blob:preview"]);
    expect(requests).toEqual([]);
  });
});
