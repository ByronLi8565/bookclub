// @vitest-environment jsdom

import { expect, it } from "vitest";
import {
  CreatedGroup,
  LoadedGroup,
  LoadedSession,
  Navigated,
  update,
  type Model,
} from "../../client/foldkit/application.ts";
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
    }),
  );
};
const inAlpha = (): Model => enter(signIn(initial), "alpha")[0];

it("does not give the maker of a new club their role in the last one", () => {
  const [created] = update(goHome(inAlpha()), CreatedGroup({ group: club("gamma") }));
  expect(created.membership).toBeNull();
  expect(created.members).toEqual([]);
});

it("opens a new club cleanly when it is made while another club is on screen", () => {
  const [created] = update(inAlpha(), CreatedGroup({ group: club("gamma") }));
  expect(created.membership).toBeNull();
});
