import { expect, it, vi } from "vitest";
import { sendInvite } from "../server/services/email.ts";

it("escapes a club name before placing it in an invite's HTML", async () => {
  const send = vi.fn((_message: { html: string }) => Promise.resolve());
  const env = { EMAIL: { send }, EMAIL_FROM: "bookclub@example.com" };
  await sendInvite(env, "reader@example.com", "<img src=x>", "https://bookclub.example/clubs/test");
  expect(send.mock.calls[0]?.[0].html).toContain("&lt;img src=x&gt;");
  expect(send.mock.calls[0]?.[0].html).not.toContain("<img src=x>");
});
