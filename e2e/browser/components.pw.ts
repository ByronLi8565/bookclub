import { expect, type Locator } from "@playwright/test";
import { pdfNoteOp } from "../src/fixtures.ts";
import {
  connectNotes,
  openClubDialog,
  openSettings,
  openWorkspace,
  seedWorkspace,
  test,
} from "./browserSupport.ts";

/** What a container's own rules would change in a component nested inside it. */
const look = async (part: Locator) => {
  await expect(part).toBeVisible();
  return part.evaluate((element) => {
    const own = ["display", "rowGap", "listStyleType", "borderTopWidth"] as const;
    const box = ["minHeight", "borderTopWidth", "paddingTop", "paddingLeft", "fontSize"] as const;
    const read = (of: Element, names: readonly (keyof CSSStyleDeclaration)[]) => {
      const style = getComputedStyle(of);
      return names.map((name) => `${String(name)}: ${String(style[name])}`);
    };
    const button = element.querySelector("button");
    return [...read(element, own), ...(button === null ? [] : read(button, box))];
  });
};

test("Components · a menu and a set of choices look the same wherever they open", async ({
  newReader,
  page,
}) => {
  const { group, ref, sourceId } = await seedWorkspace(page.context());
  await newReader("member", { joins: ref });
  const session = await connectNotes(page.context(), group.groupId);
  await session.applyOperations([pdfNoteOp(sourceId, 1, "A note with a menu")]);
  session.close();
  await openWorkspace(page, ref);

  await page.getByTitle("Switch book").click();
  const menu = await look(page.getByRole("menu", { name: "Books" }));
  await page.keyboard.press("Escape");

  await page.locator(".note").hover();
  await page.getByRole("button", { name: /^More for note/u }).click();
  expect(await look(page.getByRole("menu", { name: /^Note/u })), "a note's menu").toEqual(
    expect.arrayContaining(menu.filter((rule) => !rule.startsWith("borderTopWidth: 3"))),
  );
  await page.keyboard.press("Escape");

  await page.getByTitle("Text size and layout").click();
  const choices = await look(page.getByRole("group", { name: "Page layout" }));
  await page.keyboard.press("Escape");

  await page.getByTitle("Note filters").click();
  expect(await look(page.getByRole("group", { name: "Notes scope" })), "the notes filter").toEqual(
    choices,
  );

  const club = await openClubDialog(page, "People");
  await club.getByRole("button", { name: /^Change role/u }).click();
  expect(await look(club.getByRole("menu")), "a role menu").toEqual(menu);
  await club.getByLabel("close").click();

  await openSettings(page, "Reading");
  expect(await look(page.getByRole("radiogroup", { name: "Margins" })), "settings").toEqual(
    choices,
  );
});
