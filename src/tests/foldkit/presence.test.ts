// @vitest-environment jsdom

import { Effect } from "effect";
import { Story } from "foldkit/test";
import { describe, expect, it, vi } from "vitest";
import {
  AskToDeleteImage,
  CancelledBookDelete,
  ChangedBookDeleteTitle,
  ChangedMemberRole,
  ChangedPresencePage,
  ChoseMemberRole,
  CompletedBookDownload,
  ConfirmedBookDeleteConfirm,
  ConfirmedImageDelete,
  ConfirmedRoleChange,
  DeleteGroupBook,
  DeleteGroupImage,
  DeletedBook,
  DeletedGroupImage,
  DownloadBookCopy,
  FailedBookDelete,
  FailedBookDownload,
  FailedBookMetadata,
  FailedGroupImageDelete,
  FailedGroupImages,
  FailedRoleChange,
  LoadGroupImages,
  LoadedGroupImages,
  OpenedPresence,
  PresenceModel,
  RequestedBookDownload,
  RequestedImageDelete,
  SavedBookMetadata,
  SetMemberRole,
  StartedBookDeleteConfirm,
  SubmittedBookAuthor,
  SubmittedBookDelete,
  ToggledBookTools,
  ToggledRoleMenu,
  initialPresenceModel,
  presencePeopleView,
  presenceView,
  updatePresence,
  type OnlinePeer,
  type PresenceMessage,
  type PresenceRosterContext,
} from "../../client/foldkit/presence.ts";
import { renderFoldkit } from "../parity/render.ts";
import { GroupRole, type GroupSummary, type RosterEntry } from "../../shared/types/groups.ts";

let respond: () => Promise<Response> = () => Promise.reject(new TypeError("Failed to fetch"));
vi.stubGlobal("fetch", () => respond());

const GROUP_REF = "parity-club-abc123";

const group: GroupSummary = {
  groupId: "group-1",
  slug: "parity-club",
  publicId: "abc123",
  displayName: "Parity Club",
  ownerId: "reader-1",
  sources: ["source-1", "source-2"],
  bookTitles: { "source-1": "The Picture of Dorian Gray", "source-2": "Dracula" },
  sourceMeta: {
    "source-1": {
      kind: "epub",
      contentType: "application/epub+zip",
      size: 2048,
      author: "Oscar Wilde",
      wordCount: 78000,
      addedBy: "reader-1",
    },
  },
  memberCount: 2,
};

const members: RosterEntry[] = [
  { id: "reader-1", name: "Owner", email: "owner@bookclub.test", role: GroupRole.Owner },
  { id: "reader-2", name: "Second", email: "second@bookclub.test", role: GroupRole.Member },
];

const peers: OnlinePeer[] = [{ id: "reader-2", name: "Second", role: GroupRole.Member }];

const image = {
  id: "image-1",
  size: 1024,
  contentType: "image/webp",
  uploadedAt: "2026-08-15T00:00:00.000Z",
  uploadedBy: "reader-1",
  uploaderName: "Owner",
};

const opened = (): PresenceModel => ({ ...initialPresenceModel(), groupRef: GROUP_REF });

const roster: PresenceRosterContext = { members, peers, viewerRole: GroupRole.Owner };

const render = (model: PresenceModel): Promise<HTMLElement> =>
  renderFoldkit<PresenceModel, PresenceMessage>({
    Model: PresenceModel,
    model,
    view: (current, h) =>
      presenceView(
        current,
        {
          group,
          ...roster,
          viewerId: "reader-1",
          onClose: CancelledBookDelete(),
          inviteControls: [presencePeopleView(current, roster, h)],
          backupControls: [],
        },
        h,
      ),
  });

describe("Foldkit presence stories", () => {
  it("starts every field over when a club's modal opens", () => {
    Story.story(
      updatePresence,
      Story.given({ ...opened(), page: "images", visibleImages: ["image-1"] }),
      Story.message(OpenedPresence({ groupRef: "other-club-def456" })),
      Story.Command.expectNone(),
      Story.model((model) => {
        expect(model.groupRef).toBe("other-club-def456");
        expect(model.page).toBe("people");
        expect(model.visibleImages).toEqual([]);
      }),
    );
  });

  it("loads the image page once and keeps what it found", () => {
    Story.story(
      updatePresence,
      Story.given(opened()),
      Story.message(ChangedPresencePage({ page: "images" })),
      Story.Command.expectExact(LoadGroupImages({ groupRef: GROUP_REF })),
      Story.Command.resolve(
        LoadGroupImages,
        LoadedGroupImages({ groupRef: GROUP_REF, images: [image] }),
      ),
      Story.message(ChangedPresencePage({ page: "people" })),
      Story.message(ChangedPresencePage({ page: "images" })),
      Story.Command.expectNone(),
      Story.model((model) => expect(model.images).toHaveLength(1)),
    );
  });

  const elsewhere = "other-club-def456";
  it.each([
    LoadedGroupImages({ groupRef: elsewhere, images: [] }),
    FailedGroupImages({ groupRef: elsewhere }),
    ChangedMemberRole({ groupRef: elsewhere, members: [] }),
    FailedRoleChange({ groupRef: elsewhere }),
    SavedBookMetadata({ groupRef: elsewhere, sourceId: "source-1", group }),
    FailedBookMetadata({ groupRef: elsewhere, sourceId: "source-1" }),
    DeletedBook({ groupRef: elsewhere, group }),
    FailedBookDelete({ groupRef: elsewhere }),
    DeletedGroupImage({ groupRef: elsewhere, imageId: "image-1" }),
    FailedGroupImageDelete({ groupRef: elsewhere }),
    CompletedBookDownload({ groupRef: elsewhere, sourceId: "source-1" }),
    FailedBookDownload({ groupRef: elsewhere, sourceId: "source-1" }),
  ])("ignores $_tag from a club the reader has left", (late) => {
    const working: PresenceModel = {
      ...opened(),
      images: [image],
      savingRole: true,
      pendingRoleMemberId: "reader-2",
      pendingRole: GroupRole.Admin,
      editingMetadataSourceId: "source-1",
      savingAuthor: true,
      pendingBookDelete: { sourceId: "source-1", title: "The Picture of Dorian Gray" },
      deletingId: "source-1",
    };

    expect(updatePresence(working, late)[0]).toBe(working);
  });

  it("takes the load error away once a retry brings the images", () => {
    Story.story(
      updatePresence,
      Story.given(opened()),
      Story.message(ChangedPresencePage({ page: "images" })),
      Story.Command.resolve(LoadGroupImages, FailedGroupImages({ groupRef: GROUP_REF })),
      Story.model((model) => expect(model.imageError).toBe("Could not load images.")),
      Story.message(ChangedPresencePage({ page: "books" })),
      Story.message(ChangedPresencePage({ page: "images" })),
      Story.Command.resolve(
        LoadGroupImages,
        LoadedGroupImages({ groupRef: GROUP_REF, images: [image] }),
      ),
      Story.model((model) => expect(model.imageError).toBeNull()),
    );
  });

  it.each([
    ["the server cannot be reached", () => Promise.reject(new TypeError("Failed to fetch"))],
    [
      "the server refuses",
      () =>
        Promise.resolve(Response.json({ _tag: "NotFound", error: "not_found" }, { status: 404 })),
    ],
  ])("answers a book download with a failure, not a crash, when %s", async (_, answer) => {
    respond = answer;
    const download = DownloadBookCopy({ groupRef: GROUP_REF, sourceId: "source-1" });
    expect(await Effect.runPromise(download.effect)).toEqual(
      FailedBookDownload({ groupRef: GROUP_REF, sourceId: "source-1" }),
    );
  });

  it("asks before it deletes an upload, then drops that upload", () => {
    Story.story(
      updatePresence,
      Story.given({ ...opened(), page: "images", visibleImages: ["image-1"], images: [image] }),
      Story.message(RequestedImageDelete({ imageId: "image-1", index: 0 })),
      Story.Command.expectExact(AskToDeleteImage({ imageId: "image-1", index: 0 })),
      Story.Command.resolve(AskToDeleteImage, ConfirmedImageDelete({ imageId: "image-1" })),
      Story.Command.expectExact(DeleteGroupImage({ groupRef: GROUP_REF, imageId: "image-1" })),
      Story.Command.resolve(
        DeleteGroupImage,
        DeletedGroupImage({ groupRef: GROUP_REF, imageId: "image-1" }),
      ),
      Story.model((model) => {
        expect(model.images).toEqual([]);
        expect(model.visibleImages).toEqual([]);
      }),
    );
  });

  it("holds a book delete behind the popover, the modal, and the typed title", () => {
    Story.story(
      updatePresence,
      Story.given({ ...opened(), page: "books" }),
      Story.message(StartedBookDeleteConfirm({ sourceId: "source-1" })),
      Story.model((model) => expect(model.confirmingDeleteSourceId).toBe("source-1")),
      Story.message(
        ConfirmedBookDeleteConfirm({ sourceId: "source-1", title: "The Picture of Dorian Gray" }),
      ),
      Story.model((model) => expect(model.pendingBookDelete?.sourceId).toBe("source-1")),
      Story.message(SubmittedBookDelete()),
      Story.Command.expectNone(),
      Story.message(ChangedBookDeleteTitle({ title: "The Picture of Dorian Gray" })),
      Story.message(SubmittedBookDelete()),
      Story.Command.expectExact(DeleteGroupBook({ groupRef: GROUP_REF, sourceId: "source-1" })),
      Story.model((model) => expect(model.deletingId).toBe("source-1")),
      Story.Command.resolve(DeleteGroupBook, DeletedBook({ groupRef: GROUP_REF, group })),
      Story.model((model) => expect(model.pendingBookDelete).toBeNull()),
    );
  });

  it.each([
    ["a save", SavedBookMetadata({ groupRef: GROUP_REF, sourceId: "source-1", group })],
    ["a failed save", FailedBookMetadata({ groupRef: GROUP_REF, sourceId: "source-1" })],
  ])("keeps the next book's author open when %s for the last one arrives late", (_, late) => {
    const editing = [
      ToggledBookTools({ sourceId: "source-1", author: null }),
      SubmittedBookAuthor(),
      ToggledBookTools({ sourceId: "source-2", author: "Bram Stoker" }),
      SubmittedBookAuthor(),
    ].reduce<PresenceModel>((model, message) => updatePresence(model, message)[0], opened());

    expect(updatePresence(editing, late)[0]).toEqual(editing);
    const [saved] = updatePresence(
      editing,
      SavedBookMetadata({ groupRef: GROUP_REF, sourceId: "source-2", group }),
    );
    expect(saved).toMatchObject({ savingAuthor: false, editingMetadataSourceId: null });
  });

  it.each([CompletedBookDownload, FailedBookDownload])(
    "shows each book's own download until that one answers",
    async (Answered) => {
      const step = (from: PresenceModel, ...messages: PresenceMessage[]) =>
        messages.reduce<PresenceModel>((model, message) => updatePresence(model, message)[0], from);
      const openTools = (sourceId: string) => ToggledBookTools({ sourceId, author: null });
      const downloadLabel = async (model: PresenceModel) =>
        (await render(model)).querySelector(".group-book-download")?.textContent;

      const both = step(
        { ...opened(), page: "books" },
        openTools("source-1"),
        RequestedBookDownload({ sourceId: "source-1" }),
        openTools("source-2"),
        RequestedBookDownload({ sourceId: "source-2" }),
      );
      const firstDone = step(both, Answered({ groupRef: GROUP_REF, sourceId: "source-1" }));
      expect(await downloadLabel(firstDone)).toBe("downloading…");
      expect(await downloadLabel(step(firstDone, openTools("source-1")))).toBe(
        "Download local copy",
      );
      expect(await downloadLabel(step(both, openTools("source-1")))).toBe("downloading…");
    },
  );

  it("confirms a role change before it writes one", () => {
    Story.story(
      updatePresence,
      Story.given(opened()),
      Story.message(ToggledRoleMenu({ memberId: "reader-2" })),
      Story.model((model) => expect(model.openRoleMenuId).toBe("reader-2")),
      Story.message(ChoseMemberRole({ memberId: "reader-2", role: GroupRole.Admin })),
      Story.model((model) => {
        expect(model.openRoleMenuId).toBeNull();
        expect(model.pendingRole).toBe(GroupRole.Admin);
      }),
      Story.message(ConfirmedRoleChange()),
      Story.Command.expectExact(
        SetMemberRole({ groupRef: GROUP_REF, memberId: "reader-2", role: GroupRole.Admin }),
      ),
      Story.Command.resolve(
        SetMemberRole,
        ChangedMemberRole({
          groupRef: GROUP_REF,
          members: [members[0]!, { ...members[1]!, role: GroupRole.Admin }],
        }),
      ),
      Story.model((model) => {
        expect(model.savingRole).toBe(false);
        expect(model.pendingRole).toBeNull();
      }),
    );
  });
});

describe("Foldkit presence view", () => {
  it("offers the assignable roles for a member whose menu is open", async () => {
    const tree = await render({ ...opened(), openRoleMenuId: "reader-2" });
    const options = [...tree.querySelectorAll('button[role="menuitemradio"]')];
    expect(
      options.map((option) => [option.getAttribute("title"), option.getAttribute("aria-checked")]),
    ).toEqual([
      ["Change role to visitor", "false"],
      ["Change role to member", "true"],
      ["Change role to admin", "false"],
    ]);
    expect(tree.querySelector(".book-menu-item.is-active")?.textContent).toBe("member");
  });

  it("opens the book tools into the metadata editor", async () => {
    const tree = await render({
      ...opened(),
      page: "books",
      editingMetadataSourceId: "source-1",
      authorDraft: "Oscar Wilde",
    });

    const editor = tree.querySelector(".group-books-list > li > .group-book-metadata");
    expect(editor).not.toBeNull();
    expect(
      editor?.querySelector("form.settings-text-submit-form input#book-author-source-1"),
    ).not.toBeNull();
    expect(
      editor?.querySelector("button.settings-action.settings-text-submit-button"),
    ).not.toBeNull();
    expect(editor?.querySelector(".settings-action.group-book-download")).not.toBeNull();
  });

  it("draws the images page, its loading state, and an open preview", async () => {
    const loading = await render({ ...opened(), page: "images" });
    expect(loading.querySelector(".group-images > .group-books-summary")?.textContent).toBe(
      "Loading images…",
    );

    const tree = await render({
      ...opened(),
      page: "images",
      visibleImages: ["image-1"],
      images: [image],
    });
    expect(tree.querySelector(".group-images > .group-books-summary.label")?.textContent).toBe(
      "1 image · 1.0 KB total",
    );
    const row = tree.querySelector(".group-images-list > li > .group-image-row");
    expect(row?.querySelector(".group-image-info")?.textContent).toBe(
      "image 1uploaded by Owner · size 1.0 KB",
    );
    expect(row?.querySelector(".group-image-actions > .group-image-view")?.textContent).toBe(
      "[hide]",
    );
    expect(tree.querySelector(".group-images-list > li > img.group-image-preview")).not.toBeNull();
  });
});
