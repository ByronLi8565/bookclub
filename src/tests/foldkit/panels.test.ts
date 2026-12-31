import { expect, it } from "vitest";
import {
  ChangedInviteEmail,
  LoadedInviteLink,
  OpenedInvite,
  SettledInvite,
  SubmittedInvite,
  initialInviteModel,
  updateInvite,
} from "../../client/foldkit/invite.ts";
import {
  ChangedBookTools,
  ChangedMemberRole,
  CompletedBookDownload,
  DeletedBook,
  DeletedGroupImage,
  FailedClubChange,
  KeptGroupImage,
  LoadedGroupImages,
  type PresenceModel,
  SavedBookMetadata,
  SubmittedBookDetails,
  initialPresenceModel,
  updatePresence,
} from "../../client/foldkit/presence.ts";
import {
  CompletedBookInspection,
  EditedBookField,
  FailedBookUpload,
  type InspectedBook,
  SelectedBookFile,
  SubmittedBookUpload,
  UploadedBook,
  type UploadModel,
  initialUploadModel,
  updateUpload,
} from "../../client/foldkit/upload.ts";
import { clubWith, commandNames } from "../fixtures/application.ts";

const here = "club-alpha";
const elsewhere = "club-beta";
const group = clubWith({ "source-1": "epub", "source-2": "epub" });

it.each([
  LoadedGroupImages({ groupRef: elsewhere, images: [] }),
  ChangedMemberRole({ groupRef: elsewhere, members: [] }),
  SavedBookMetadata({ groupRef: elsewhere, sourceId: "source-1", group }),
  DeletedBook({ groupRef: elsewhere, group }),
  DeletedGroupImage({ groupRef: elsewhere, imageId: "image-1" }),
  KeptGroupImage({ groupRef: elsewhere, error: "Could not delete image." }),
  CompletedBookDownload({ groupRef: elsewhere, sourceId: "source-1" }),
  FailedClubChange({ groupRef: elsewhere, change: "role", sourceId: null }),
  FailedClubChange({ groupRef: elsewhere, change: "delete", sourceId: "source-1" }),
])("ignores $_tag from a club the reader has left", (late) => {
  const working: PresenceModel = {
    ...initialPresenceModel(here),
    savingRole: true,
    roleChange: { memberId: "reader-2", role: "admin" },
    deletingId: "source-1",
    downloadingSourceIds: ["source-1"],
  };
  expect(updatePresence(working, late)[0]).toBe(working);
});

it.each([
  SavedBookMetadata({ groupRef: here, sourceId: "source-1", group }),
  FailedClubChange({ groupRef: here, change: "details", sourceId: "source-1" }),
])("keeps the next book's form open when $_tag for the last one arrives late", (late) => {
  const typing = (sourceId: string) =>
    ChangedBookTools({ tools: { sourceId, title: null, author: "Bram Stoker", saving: false } });
  const editing = [
    typing("source-1"),
    SubmittedBookDetails(),
    typing("source-2"),
    SubmittedBookDetails(),
  ].reduce<PresenceModel>(
    (model, message) => updatePresence(model, message)[0],
    initialPresenceModel(here),
  );
  expect(updatePresence(editing, late)[0]).toEqual(editing);
});

const inviting = { ...initialInviteModel({ groupRef: here }), email: "reader@bookclub.test" };

it.each([true, false])(
  "keeps an address typed here when another club's settles, sent: %s",
  (sent) => {
    const busy = { ...inviting, busy: true };
    const late = SettledInvite({ groupRef: elsewhere, email: "friend@bookclub.test", sent });
    expect(updateInvite(busy, late)[0]).toEqual(busy);
  },
);

it("never shows one club's invite link in another club's modal", () => {
  const [opened] = updateInvite(inviting, OpenedInvite({ groupRef: elsewhere }));
  const late = LoadedInviteLink({ groupRef: here, link: "https://bookclub.test/join/token-1" });
  expect(updateInvite(opened, late)[0]).toEqual(opened);
});

it("does not send an invite twice when a link arrives mid-send", () => {
  const [typed] = updateInvite(inviting, ChangedInviteEmail({ email: "reader@bookclub.test" }));
  const [sending, commands] = updateInvite(typed, SubmittedInvite());
  expect(commandNames(commands)).toEqual(["SendInvite"]);
  const [answered] = updateInvite(sending, LoadedInviteLink({ groupRef: here, link: null }));
  expect(updateInvite(answered, SubmittedInvite())[1]).toEqual([]);
});

const book: InspectedBook = {
  title: "The Picture of Dorian Gray",
  author: "Oscar Wilde",
  wordCount: 1234,
  checks: [],
};
const chosen = (name: string) => new File([name], name);
const ready = (file: File): UploadModel => ({
  ...initialUploadModel(),
  status: "ready",
  file,
  inspected: book,
});

it("uploads the book picked last even when an earlier pick finishes inspecting after it", () => {
  const [first, second] = [chosen("first.epub"), chosen("second.epub")];
  const model = [
    SelectedBookFile({ file: first }),
    SelectedBookFile({ file: second }),
    CompletedBookInspection({ file: second, book: { ...book, title: "The Replacement" } }),
    CompletedBookInspection({ file: first, book }),
  ].reduce<UploadModel>(
    (current, message) => updateUpload(current, message)[0],
    initialUploadModel(),
  );
  const [, [upload]] = updateUpload(model, SubmittedBookUpload({ groupRef: here }));
  expect(upload?.args).toMatchObject({ file: second, title: "The Replacement" });
});

it("keeps a book chosen while an earlier one was still uploading", () => {
  const next = ready(chosen("next.epub"));
  const file = chosen("earlier.epub");
  const uploaded = UploadedBook({ groupRef: here, file, sourceId: "hash" });
  expect(updateUpload(next, uploaded)[0]).toBe(next);
  expect(updateUpload(next, FailedBookUpload({ file, message: "boom" }))[0]).toBe(next);
});

it("takes an emptied title as no title at all", () => {
  const emptied = EditedBookField({ field: "title", value: "   " });
  const [typed] = updateUpload(ready(chosen("book.epub")), emptied);
  const [, [upload]] = updateUpload(typed, SubmittedBookUpload({ groupRef: here }));
  expect(upload?.args).toMatchObject({ title: null, author: "Oscar Wilde" });
});
