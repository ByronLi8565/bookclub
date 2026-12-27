// @vitest-environment jsdom

import { describe, it } from "vitest";
import {
  Model,
  init,
  workspaceHeaderView,
  type Message,
} from "../../client/foldkit/application.ts";
import { expectRecordedParity, renderFoldkit } from "./parity.ts";

describe("workspace header parity", () => {
  it("renders the topbar", async () => {
    const peers = [
      { id: "reader-1", name: "Reader One", role: "member" as const },
      { id: "reader-2", name: "Reader Two", role: "member" as const },
    ];
    const [initial] = init();
    const foldkit = await renderFoldkit<Model, Message>({
      Model,
      model: { ...initial, notes: { ...initial.notes, peers } },
      view: (current, h) => workspaceHeaderView(current, "Club Alpha", h),
    });

    expectRecordedParity("workspace-header", foldkit);
  });
});
