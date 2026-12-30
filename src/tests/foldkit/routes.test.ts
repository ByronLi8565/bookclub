import { expect, it } from "vitest";
import { Club, Home, hrefFor, routeOf } from "../../client/foldkit/routes.ts";
import { urlOf } from "../fixtures/application.ts";

const href = "/clubs/club-alpha-public-1";

it("carries the invite and linked book in, and never offers a spent invite again", () => {
  const route = routeOf(urlOf(`${href}?invite=tok-123&book=source-456`));
  expect(route).toEqual(
    Club({ groupRef: "club-alpha-public-1", invite: "tok-123", book: "source-456" }),
  );
  expect(hrefFor(route)).toBe(`${href}?book=source-456`);
});

it("puts a URL it does not serve on the clubs card", () => {
  expect(routeOf(urlOf("/nope/nowhere"))).toEqual(Home());
});
