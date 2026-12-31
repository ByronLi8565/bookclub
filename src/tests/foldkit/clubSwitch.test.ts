// @vitest-environment jsdom

import { expect, it } from "vitest";
import {
  CreatedGroup,
  LoadedGroup,
  Navigated,
  update,
  type Model,
} from "../../client/foldkit/application.ts";
import { LoadedSession, SignedOut } from "../../client/foldkit/login.ts";
import { ChangedNoteDraft } from "../../client/foldkit/mounts/lexical.ts";
import { DiscardNoteImage, UploadedNoteImage } from "../../client/foldkit/notes.ts";
import { Club, Home } from "../../client/foldkit/routes.ts";
import { clubWith, initial, reader } from "../fixtures/application.ts";

const club = (publicId: string) => clubWith({}, { groupId: `group-${publicId}`, publicId });

const signIn = (model: Model, user = reader): Model => update(model, LoadedSession({ user }))[0];
const goHome = (model: Model): Model => update(model, Navigated({ route: Home() }))[0];
const enter = (model: Model, publicId: string) => {
  const groupRef = `club-${publicId}`;
  return update(
    update(model, Navigated({ route: Club({ groupRef }) }))[0],
    LoadedGroup({
      groupRef,
      group: club(publicId),
      membership: { isMember: true, role: "member" },
      members: [],
      lastSourceId: null,
    }),
  );
};
const drafting = (): Model => {
  const [inClub] = enter(signIn(initial), "alpha");
  const composing: Model = { ...inClub, notes: { ...inClub.notes, composer: { kind: "new" } } };
  return update(composing, ChangedNoteDraft({ body: "for alpha only", unresolvedImages: 0 }))[0];
};

const discarding = expect.objectContaining({
  name: DiscardNoteImage.name,
  args: { groupRef: "club-alpha", imageId: "image-1" },
});

it("leaves a draft and its uploads behind when the reader opens another club", () => {
  const { notes, ...model } = drafting();
  const uploaded = {
    ...model,
    notes: { ...notes, uploadedImages: [{ groupRef: "club-alpha", imageId: "image-1" }] },
  };
  const [moved, commands] = enter(uploaded, "beta");
  expect(moved.notes.draft).toBe("");
  expect(moved.notes.composerGeneration).toBeGreaterThan(notes.composerGeneration);
  expect(commands).toContainEqual(discarding);
});

it("discards an upload that finishes after the reader left from the club it was sent to", () => {
  const [moved] = enter(drafting(), "beta");
  const late = UploadedNoteImage({ groupRef: "club-alpha", token: "token", imageId: "image-1" });
  expect(update(moved, late)[1]).toEqual([discarding]);
});

it("keeps a draft when the reader comes back to the same club", () => {
  expect(enter(goHome(drafting()), "alpha")[0].notes.draft).toBe("for alpha only");
});

it("does not hand one reader's draft to the next on the same device", () => {
  const [signedOut] = update(drafting(), SignedOut());
  const next = signIn(goHome(signedOut), { ...reader, id: "reader-2" });
  expect(enter(next, "alpha")[0].notes.draft).toBe("");
});

it("does not give the maker of a new club their role in the last one", () => {
  const [created] = update(goHome(drafting()), CreatedGroup({ group: club("gamma") }));
  expect(created.membership).toBeNull();
  expect(created.members).toEqual([]);
});

it("opens a new club cleanly when it is made while another club is on screen", () => {
  const [created] = update(drafting(), CreatedGroup({ group: club("gamma") }));
  expect(created.membership).toBeNull();
  expect(created.notes.draft).toBe("");
});
