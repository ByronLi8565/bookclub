// @vitest-environment jsdom

import { describe, it } from "vitest";
import { Model, init, loginModalView, type Message } from "../../client/foldkit/application.ts";
import { expectRecordedParity, renderFoldkit } from "./parity.ts";

const EMAIL = "reader@example.com";

const foldkitLogin = (overrides: Partial<Model>) => {
  const [initial] = init();
  return renderFoldkit<Model, Message>({
    Model,
    model: { ...initial, passkeysAvailable: true, ...overrides },
    view: loginModalView,
  });
};

describe("login modal parity", () => {
  it("renders the email step", async () => {
    expectRecordedParity("login-email-step", await foldkitLogin({}));
  });

  it("renders a typed email and password", async () => {
    expectRecordedParity(
      "login-typed",
      await foldkitLogin({ loginEmail: EMAIL, loginPassword: "hunter2" }),
    );
  });

  it("renders the code step", async () => {
    expectRecordedParity(
      "login-code-step",
      await foldkitLogin({ loginEmail: EMAIL, loginStep: "code" }),
    );
  });

  it("renders the wrong-password error", async () => {
    expectRecordedParity(
      "login-wrong-password",
      await foldkitLogin({
        loginEmail: EMAIL,
        loginPassword: "wrong",
        loginError: "Wrong password. Try again, or sign in with a code.",
      }),
    );
  });
});
