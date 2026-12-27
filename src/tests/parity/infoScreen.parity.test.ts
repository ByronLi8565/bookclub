// @vitest-environment jsdom

import { describe, it } from "vitest";
import {
  InfoModel,
  infoView,
  initialInfoModel,
  type InfoMessage,
} from "../../client/foldkit/info.ts";
import { expectRecordedParity, renderFoldkit } from "./parity.ts";

const Close = { _tag: "Close" } as const;

describe("info screen parity", () => {
  it("renders the info page", async () => {
    const foldkit = await renderFoldkit<InfoModel, typeof Close | InfoMessage>({
      Model: InfoModel,
      model: initialInfoModel(),
      view: (model, h) => infoView(model, { onClose: Close }, h),
    });
    expectRecordedParity("info-screen", foldkit);
  });
});
