// @vitest-environment jsdom

import { Effect } from "effect";
import { Story } from "foldkit/test";
import { describe, expect, it, vi } from "vitest";
import {
  ChangedInviteEmail,
  ClearedInviteLinkCopied,
  CopiedInviteLink,
  CopyInviteLink,
  FailedInvite,
  FailedInviteLinkCopy,
  FailedInviteLinkRotation,
  ForgetInviteLinkCopied,
  InviteModel,
  LoadInviteLink,
  LoadedInviteLink,
  MarkedInviteLinkCopied,
  OpenedInvite,
  RotatedInviteLink,
  SendInvite,
  SentInvite,
  SubmittedInvite,
  initialInviteModel,
  inviteView,
  updateInvite,
  type InviteMessage,
} from "../../client/foldkit/invite.ts";
import { renderFoldkit } from "../parity/render.ts";

const group = { slug: "parity-club", publicId: "abc123", displayName: "Parity Club" };
const groupRef = "parity-club-abc123";
const link = "https://bookclub.test/join/token-1";

const loaded = (): InviteModel => ({ ...initialInviteModel(), groupRef, link, linkLoading: false });

const render = (model: InviteModel): Promise<HTMLElement> =>
  renderFoldkit<InviteModel, InviteMessage>({
    Model: InviteModel,
    model,
    view: (current, h) => inviteView(current, { group, onClose: FailedInvite({ groupRef }) }, h),
  });

describe("Foldkit invite stories", () => {
  it("asks for the club's link when the modal opens", () => {
    const sourceId = "source-1";
    Story.story(
      updateInvite,
      Story.given({ ...loaded(), email: "left@over.test" }),
      Story.message(OpenedInvite({ groupRef, sourceId })),
      Story.model((model) => {
        expect(model).toEqual({ ...initialInviteModel(), groupRef, linkLoading: true });
      }),
      Story.Command.expectExact(LoadInviteLink({ groupRef, rotate: false, sourceId })),
      Story.Command.resolve(LoadInviteLink, LoadedInviteLink({ groupRef, link })),
      Story.model((model) => {
        expect(model.link).toBe(link);
        expect(model.linkLoading).toBe(false);
      }),
    );
  });

  it("sends an invite and empties the field the sender typed into", () => {
    const sourceId = "source-1";
    Story.story(
      updateInvite,
      Story.given(loaded()),
      Story.message(ChangedInviteEmail({ email: "reader@bookclub.test" })),
      Story.message(SubmittedInvite({ groupRef, sourceId })),
      Story.model((model) => expect(model.busy).toBe(true)),
      Story.Command.expectExact(SendInvite({ groupRef, email: "reader@bookclub.test", sourceId })),
      Story.Command.resolve(SendInvite, SentInvite({ groupRef, email: "reader@bookclub.test" })),
      Story.model((model) => {
        expect(model.email).toBe("");
        expect(model.busy).toBe(false);
      }),
    );
  });

  it("keeps the typed address when the invite fails", () => {
    Story.story(
      updateInvite,
      Story.given(loaded()),
      Story.message(ChangedInviteEmail({ email: "reader@bookclub.test" })),
      Story.message(SubmittedInvite({ groupRef })),
      Story.Command.resolve(SendInvite, FailedInvite({ groupRef })),
      Story.model((model) => {
        expect(model.email).toBe("reader@bookclub.test");
        expect(model.busy).toBe(false);
      }),
    );
  });

  it("keeps an address being typed when another club's invite settles late", () => {
    const typing = { ...loaded(), email: "reader@bookclub.test", busy: true };
    const elsewhere = "other-club-xyz789";
    for (const late of [
      SentInvite({ groupRef: elsewhere, email: "friend@bookclub.test" }),
      FailedInvite({ groupRef: elsewhere }),
    ]) {
      expect(updateInvite(typing, late)).toEqual([typing, []]);
    }
  });

  it("says Copied for a beat and then stops saying it", () => {
    Story.story(
      updateInvite,
      Story.given(loaded()),
      Story.message(CopiedInviteLink()),
      Story.Command.expectExact(CopyInviteLink({ link })),
      Story.Command.resolve(CopyInviteLink, MarkedInviteLinkCopied()),
      Story.model((model) => expect(model.copied).toBe(true)),
      Story.Command.resolve(ForgetInviteLinkCopied, ClearedInviteLinkCopied()),
      Story.model((model) => expect(model.copied).toBe(false)),
    );
  });

  it("rotates the link, and leaves the shown one alone when rotation fails", () => {
    Story.story(
      updateInvite,
      Story.given(loaded()),
      Story.message(RotatedInviteLink({ groupRef })),
      Story.model((model) => expect(model.rotating).toBe(true)),
      Story.Command.expectExact(LoadInviteLink({ groupRef, rotate: true })),
      Story.Command.resolve(LoadInviteLink, FailedInviteLinkRotation({ groupRef })),
      Story.model((model) => {
        expect(model.rotating).toBe(false);
        expect(model.link).toBe(link);
      }),
      Story.message(RotatedInviteLink({ groupRef })),
      Story.Command.resolve(
        LoadInviteLink,
        LoadedInviteLink({ groupRef, link: "https://bookclub.test/b" }),
      ),
      Story.model((model) => {
        expect(model.link).toBe("https://bookclub.test/b");
        expect(model.rotating).toBe(false);
      }),
    );
  });

  it("never shows one club's link in another club's modal", () => {
    const [opened] = updateInvite(loaded(), OpenedInvite({ groupRef: "other-club-def456" }));
    const [late] = updateInvite(opened, LoadedInviteLink({ groupRef, link }));
    expect(late).toEqual(opened);
  });

  it("does not re-enable sending when a link arrives mid-send", () => {
    const [typed] = updateInvite(loaded(), ChangedInviteEmail({ email: "reader@bookclub.test" }));
    const [sending] = updateInvite(typed, SubmittedInvite({ groupRef }));
    for (const reply of [
      LoadedInviteLink({ groupRef, link }),
      FailedInviteLinkRotation({ groupRef }),
    ]) {
      const [answered] = updateInvite(sending, reply);
      expect(updateInvite(answered, SubmittedInvite({ groupRef }))[1]).toEqual([]);
    }
  });

  it.each([
    ["accepts", () => Promise.resolve(), MarkedInviteLinkCopied()],
    ["refuses", () => Promise.reject(new Error("denied")), FailedInviteLinkCopy()],
  ])("reports what happened when the clipboard %s the link", async (_, writeText, outcome) => {
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    try {
      expect(await Effect.runPromise(CopyInviteLink({ link }).effect)).toEqual(outcome);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it("lets an invite be sent only once an address is typed", async () => {
  const sendDisabled = async (model: InviteModel) =>
    (await render(model)).querySelector<HTMLButtonElement>("form button.primary")?.disabled;
  expect(await sendDisabled(loaded())).toBe(true);
  expect(await sendDisabled({ ...loaded(), email: "reader@bookclub.test" })).toBe(false);
});
