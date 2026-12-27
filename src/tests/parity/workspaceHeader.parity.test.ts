// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import {
  Model,
  init,
  workspaceHeaderView,
  type Message,
} from "../../client/foldkit/application.ts";
import { expectRecordedParity, renderFoldkit } from "./parity.ts";

describe("workspace header parity", () => {
  const renderAs = (role: "admin" | "member") => {
    const peers = [
      { id: "reader-1", name: "Reader One", role: "member" as const },
      { id: "reader-2", name: "Reader Two", role: "member" as const },
    ];
    const [initial] = init();
    return renderFoldkit<Model, Message>({
      Model,
      model: {
        ...initial,
        membership: { isMember: true, role },
        notes: { ...initial.notes, peers },
      },
      view: (current, h) => workspaceHeaderView(current, "Club Alpha", h),
    });
  };

  it("renders the topbar", async () => {
    expectRecordedParity("workspace-header", await renderAs("admin"));
  });

  it("offers the club rename only to a role that may rename it", async () => {
    const heading = (await renderAs("member")).querySelector("h1");
    expect(heading?.textContent).toBe("Club Alpha");
    expect(heading?.hasAttribute("title")).toBe(false);
  });
});
