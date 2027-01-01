import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { expect, type Locator, type Page } from "@playwright/test";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import {
  addBookButton,
  authenticateContext,
  books,
  connectNotes,
  createClub,
  eventually,
  finishUpload,
  openClub,
  openClubDialog,
  openWorkspace,
  rename,
  pickUpload,
  seedWorkspace,
  uploadBook,
  uploadPart,
  test,
} from "./browserSupport.ts";

function epubWithNavigationOnlyCover(): Buffer {
  const text = (value: string) => strToU8(value);
  return Buffer.from(
    zipSync({
      mimetype: [text("application/epub+zip"), { level: 0 }],
      "META-INF/container.xml": text(`<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`),
      "OEBPS/content.opf": text(`<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="book-id" version="2.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="book-id">navigation-only-cover</dc:identifier>
    <dc:title>Navigation-only cover</dc:title>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>
    <item id="title" href="title.xhtml" media-type="application/xhtml+xml"/>
    <item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="cover" linear="no"/>
    <itemref idref="title"/>
    <itemref idref="chapter"/>
  </spine>
</package>`),
      "OEBPS/toc.ncx": text(`<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="navigation-only-cover"/></head>
  <docTitle><text>Navigation-only cover</text></docTitle>
  <navMap>
    <navPoint id="cover" playOrder="1">
      <navLabel><text>Cover</text></navLabel><content src="cover.xhtml"/>
    </navPoint>
    <navPoint id="title" playOrder="2">
      <navLabel><text>Title</text></navLabel><content src="title.xhtml"/>
    </navPoint>
    <navPoint id="chapter" playOrder="3">
      <navLabel><text>Chapter</text></navLabel><content src="chapter.xhtml"/>
    </navPoint>
  </navMap>
</ncx>`),
      "OEBPS/cover.xhtml": text(`<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Cover</title></head>
<body><p>Navigation-only cover</p></body></html>`),
      "OEBPS/title.xhtml": text(`<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Title</title></head>
<body><h1>Linear reading start</h1></body></html>`),
      "OEBPS/chapter.xhtml": text(`<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter</title></head>
<body><h1>Chapter one</h1></body></html>`),
    }),
  );
}

/** The same book, whose package lists a chapter the archive does not hold. */
function epubMissingAChapter(): Buffer {
  const files = unzipSync(epubWithNavigationOnlyCover());
  const listed = strFromU8(files["OEBPS/content.opf"]!)
    .replace(
      "<manifest>",
      '<manifest><item id="lost" href="lost.xhtml" media-type="application/xhtml+xml"/>',
    )
    .replace('<itemref idref="chapter"/>', '<itemref idref="chapter"/><itemref idref="lost"/>');
  return Buffer.from(zipSync({ ...files, "OEBPS/content.opf": strToU8(listed) }));
}

/** Picks a file in the "Add a book" dialog, as far as its inspection. */
async function chooseUpload(
  page: Page,
  file: Parameters<Locator["setInputFiles"]>[0],
): Promise<Locator> {
  await page.getByTitle("switch book").click();
  await page.getByTitle("Add a book").click();
  return pickUpload(page, file);
}

test("Group roles · an owner demotes a member and the live roster reflects it", async ({
  newReader,
  page,
}) => {
  const { ref } = await seedWorkspace(page.context());
  const {
    context: memberContext,
    page: memberPage,
    identity: member,
  } = await newReader("member", { joins: ref });
  await Promise.all([openWorkspace(page, ref), openWorkspace(memberPage, ref)]);

  const ownerDialog = await openClubDialog(page, "People");
  const memberRow = ownerDialog.locator("li").filter({ hasText: member.email });
  await memberRow.getByLabel(`Change role for ${member.name}`).click();
  await memberRow.getByRole("menuitemradio", { name: "Visitor" }).click();
  await memberRow.getByRole("button", { name: "Make visitor" }).click();
  await expect(
    memberRow.locator(".invite-person-role"),
    "the owner's roster shows the new role",
  ).toContainText("Visitor");

  const memberDialog = await openClubDialog(memberPage, "People");
  const ownRow = memberDialog.locator("li").filter({ hasText: member.email });
  await eventually(
    ownRow.locator(".invite-person-role"),
    "the connected member sees their demotion without refreshing",
  ).toContainText("Visitor");

  await expect(
    memberDialog.getByLabel("Invite by email"),
    "who cannot invite is not asked to",
  ).toHaveCount(0);
  await expect(memberDialog.getByRole("button", { name: "Copy link" })).toHaveCount(0);

  const forbiddenUpload = await memberContext.request.post(`/groups/${ref}/images`, {
    multipart: uploadPart(Buffer.from([1, 2, 3]), "image/png", "pixel.png"),
  });
  expect(forbiddenUpload.status(), "the demoted visitor immediately loses write access").toBe(403);
});

for (const mobile of [false, true]) {
  test(`Library · a long book menu scrolls and keeps book selection and upload reachable${mobile ? " @mobile" : ""}`, async ({
    page,
  }) => {
    const { ref } = await seedWorkspace(page.context());
    const pdf = await readFile(books.pdf.file);
    for (let index = 1; index <= 14; index += 1) {
      const title = `Library book ${index}`;
      // A trailing PDF comment gives each copy its own content identity without changing the pages.
      await uploadBook(page.context(), ref, {
        file: Buffer.concat([pdf, Buffer.from(`\n% ${title}\n`)]),
        contentType: books.pdf.contentType,
        title,
      });
    }
    await openWorkspace(page, ref);
    await page.getByTitle("Switch book").click();
    const menu = page.locator(".topbar").getByRole("menu");
    await expect(menu).toBeVisible();
    const bounds = await menu.boundingBox();
    expect(bounds!.y + bounds!.height, "the dropdown fits within the viewport").toBeLessThanOrEqual(
      page.viewportSize()!.height,
    );
    if (mobile) {
      // Mobile WebKit has no wheel input in Playwright; scroll the visible menu directly.
      await menu.evaluate((element) => element.scrollTo(0, element.scrollHeight));
    } else {
      await menu.hover();
      await page.mouse.wheel(0, 900);
    }
    const lastBook = menu.getByRole("menuitemradio", { name: "Library book 14", exact: true });
    await expect(lastBook, "scrolling exposes the final book").toBeInViewport({ ratio: 1 });
    await expect.poll(() => menu.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await lastBook.click();
    await expect(menu).toHaveCount(0);
    await expect(page.locator(".reader-title")).toHaveText("Library book 14");
    await expect(page.locator(books.pdf.ready).first()).toBeVisible();
    await page.getByTitle("Switch book").click();
    await menu.getByRole("menuitem", { name: "Add a book", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "add a book" })).toBeVisible();
  });
}

test("Library · deleting the open book requires its title and opens the remaining book", async ({
  page,
}) => {
  const { ref, sourceId } = await seedWorkspace(page.context());
  await uploadBook(page.context(), ref, books.epub);
  await openWorkspace(page, ref);

  const clubDialog = await openClubDialog(page, "Books");
  await clubDialog.getByRole("button", { name: `Edit ${books.pdf.title}` }).click();
  await clubDialog.getByRole("button", { name: "Delete book" }).click();

  const confirmation = page.getByRole("dialog", { name: /^Type the title to delete/u });
  const titleConfirmation = confirmation.getByLabel("Title");
  await expect(titleConfirmation, "the question is ready for typing").toBeFocused();
  const finalDelete = confirmation.getByRole("button", { name: "Delete book" });
  await titleConfirmation.fill("Moby");
  await expect(finalDelete, "a partial title cannot delete the shared book").toBeDisabled();
  await titleConfirmation.fill(books.pdf.title);
  await expect(finalDelete, "the exact title unlocks the destructive action").toBeEnabled();
  await finalDelete.click();

  await expect(page.getByRole("dialog"), "finishing deletion returns to the reader").toHaveCount(0);
  await eventually(
    page.locator(books.epub.ready),
    "the reader falls forward to the remaining EPUB",
  ).toBeVisible();
  await expect(page.getByText(books.epub.title, { exact: true })).toBeVisible();

  const deletedSource = await page
    .context()
    .request.get(`/groups/${ref}/book?sourceId=${encodeURIComponent(sourceId)}`);
  expect(deletedSource.status(), "the removed book is no longer downloadable").toBe(404);
});

for (const mobile of [false, true]) {
  test(`Library · an owner deletes the club by typing its name${mobile ? " @mobile" : ""}`, async ({
    page,
  }) => {
    const { group, ref } = await seedWorkspace(page.context());
    await openWorkspace(page, ref);

    const clubDialog = await openClubDialog(page, "Books");
    await clubDialog.getByRole("button", { name: "Delete club" }).click();
    const confirmation = page.getByRole("dialog", { name: "name to delete it" });
    const name = confirmation.getByLabel("Club name");
    await expect(name, "the question is ready for typing").toBeFocused();
    const finalDelete = confirmation.getByRole("button", { name: "Delete club" });
    await name.fill("Workspace");
    await expect(finalDelete, "part of the name cannot delete the club").toBeDisabled();
    await name.clear();
    await name.pressSequentially(group.displayName);
    await expect(confirmation, "the question fits on the screen").toBeInViewport({ ratio: 1 });
    await finalDelete.click();

    await expect(page, "the reader lands on their clubs").toHaveURL("/");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByText(group.displayName)).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole("button", { name: "new club" })).toBeVisible();
    await expect(page.getByText(group.displayName), "and it stays gone").toHaveCount(0);
  });
}

for (const mobile of [false, true]) {
  test(`Library · the club's books open from its dialog and take a new title and author together${mobile ? " @mobile" : ""}`, async ({
    page,
  }) => {
    const { ref } = await seedWorkspace(page.context());
    await uploadBook(page.context(), ref, books.epub);
    await openWorkspace(page, ref);

    const dialog = await openClubDialog(page, "Books");
    const row = (title: string) => dialog.getByRole("button", { name: `Open ${title}` });
    await expect(row(books.pdf.title)).toHaveAttribute("aria-current", "true");
    await dialog.getByRole("button", { name: `Edit ${books.epub.title}` }).click();
    await dialog.getByLabel("Title").fill("Dorian");
    await dialog.getByLabel("Author").fill("O. Wilde");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(row("Dorian")).toContainText("O. Wilde");

    await row("Dorian").click();
    await expect(dialog).toHaveCount(0);
    await eventually(page.locator(books.epub.ready)).toBeVisible();
    await expect(page.locator(".reader-title")).toHaveText("Dorian");
  });
}

test("Library · choosing a PDF shows how much of it has been checked, then its editable details", async ({
  page,
}) => {
  await openClub(page, books.epub);
  // The bar is gone once the check ends, so every value it takes is recorded as it renders.
  const checked = await page.evaluateHandle(() => {
    const seen: number[] = [];
    new MutationObserver(() => {
      const bar = document.querySelector('.modal--upload [role="progressbar"]');
      if (bar !== null) seen.push(Number(bar.getAttribute("aria-valuenow")));
    }).observe(document.body, { attributes: true, childList: true, subtree: true });
    return seen;
  });

  const dialog = await chooseUpload(page, fileURLToPath(books.pdf.file));
  await eventually(addBookButton(dialog)).toBeEnabled();
  await expect(dialog.getByRole("progressbar")).toHaveCount(0);
  const seen = await checked.jsonValue();
  expect(seen, "the bar only moves forward").toEqual(seen.toSorted((a, b) => a - b));
  expect(
    seen.some((percent) => percent > 0 && percent < 100),
    "the reader sees the check part-way through",
  ).toBe(true);

  await dialog.getByRole("textbox", { name: "Title" }).fill("The Whale");
  await finishUpload(dialog, books.pdf);
  await expect(page.locator(".reader-title"), "the book takes the title given here").toHaveText(
    "The Whale",
  );
});

test("Library · a file dropped beside the drop area is taken instead of opened by the browser", async ({
  page,
}) => {
  await openClub(page);
  /** Drops a file on the page itself, and says whether the browser was left to open it. */
  const dropOnPage = () =>
    page.evaluate(() => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(["%PDF-1.6"], "dropped.pdf", { type: "application/pdf" }));
      return ["dragover", "drop"].map((type) => {
        const event = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer });
        document.body.dispatchEvent(event);
        return event.defaultPrevented;
      });
    });

  await page.getByTitle("Switch book").click();
  await page.getByTitle("Add a book").click();
  const dialog = page.getByRole("dialog", { name: "add a book" });
  await expect(dialog).toBeVisible();
  expect(await dropOnPage(), "the browser never gets the file").toEqual([true, true]);
  await expect(dialog.locator(".upload-error"), "the dropped file was read").toHaveText(
    /This PDF could not be opened/u,
  );
});

test("Library · an open reader can add a PDF after inspection assets retire", async ({ page }) => {
  await openClub(page, books.epub);
  // A deployment removes the old inspector chunk while the reader stays open.
  await page.route("**/assets/inspectSource-*.js", (route) => route.fulfill({ status: 404 }));

  const dialog = await chooseUpload(page, fileURLToPath(books.pdf.file));
  await eventually(
    addBookButton(dialog),
    "an already-open app can inspect a PDF after a deployment",
  ).toBeEnabled();
  await finishUpload(dialog, books.pdf);
});

for (const asset of ["parser", "viewer", "worker"] as const) {
  test(`Library · a failed PDF ${asset} download recovers with the selected file`, async ({
    page,
  }) => {
    await openClub(page, books.epub);
    let assetRequests = 0;
    await page.route(`**/assets/pdf-${asset}-*.js?*`, (route) => {
      assetRequests++;
      // PDF.js can attempt a main-thread fallback for the same worker URL.
      return route.request().url().endsWith("?attempt=0")
        ? route.fulfill({ status: 404 })
        : route.continue();
    });

    const dialog = await chooseUpload(page, fileURLToPath(books.pdf.file));
    const upload = addBookButton(dialog);
    await eventually(
      upload,
      "the app recovers without reloading or choosing the file again",
    ).toBeEnabled();
    expect(
      assetRequests,
      "a fresh module request retries the failed download",
    ).toBeGreaterThanOrEqual(2);
    await expect(dialog.locator(".upload-error")).toHaveCount(0);
    await finishUpload(dialog, books.pdf);
  });
}

test("Library · a deployment during PDF startup recovers without losing the file", async ({
  page,
}) => {
  await openClub(page, books.epub);
  let lookups = 0;
  await page.route("**/assets/pdf-runtime.json", (route) => {
    lookups++;
    return lookups === 1
      ? route.fulfill({
          json: {
            parser: "/assets/retired-pdf-parser.js",
            viewer: "/assets/retired-pdf-viewer.js",
            worker: "/assets/retired-pdf-worker.js",
          },
        })
      : route.continue();
  });

  const dialog = await chooseUpload(page, fileURLToPath(books.pdf.file));
  await eventually(
    addBookButton(dialog),
    "a fresh deployment lookup automatically resumes inspection",
  ).toBeEnabled();
  expect(lookups, "recovery discovers the currently deployed assets").toBe(2);
  await finishUpload(dialog, books.pdf);
});

test("Library · unavailable PDF assets stop retrying and show a concise error", async ({
  page,
}) => {
  await openClub(page, books.epub);
  let lookups = 0;
  await page.route("**/assets/pdf-runtime.json", (route) => {
    lookups++;
    return route.fulfill({ status: 503 });
  });

  const dialog = await chooseUpload(page, fileURLToPath(books.pdf.file));
  await expect(dialog.locator(".upload-error")).toHaveText(
    "Couldn't inspect “moby-dick.pdf”. The PDF reader is temporarily unavailable.",
  );
  expect(lookups, "a continuing outage cannot cause a retry or reload loop").toBe(2);
  await expect(addBookButton(dialog)).toHaveCount(0);
});

test("Library · a damaged PDF reports its parser error before upload", async ({ page }) => {
  await openClub(page, books.epub);
  const dialog = await chooseUpload(page, {
    name: "damaged.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.6\ntruncated document"),
  });
  await expect(
    dialog.getByText(/This PDF could not be opened\. Invalid PDF structure/u),
    "the parser explains why the PDF cannot open",
  ).toBeVisible();
  await expect(addBookButton(dialog)).toHaveCount(0);
});

test("Reader · an EPUB starts and advances in linear spine order", async ({ page }) => {
  await openClub(page);

  const uploadDialog = await chooseUpload(page, {
    name: "navigation-only-cover.epub",
    mimeType: "application/epub+zip",
    buffer: epubWithNavigationOnlyCover(),
  });
  await eventually(addBookButton(uploadDialog)).toBeVisible();
  await addBookButton(uploadDialog).click();

  const book = page.frameLocator(books.epub.ready);
  await eventually(
    book.getByRole("heading", { name: "Linear reading start" }),
    "a navigation-only cover cannot replace the EPUB's reading order",
  ).toBeVisible();

  await page.getByTitle("Next page").click();
  await expect(
    book.getByRole("heading", { name: "Chapter one" }),
    "page turns continue through linear spine items",
  ).toBeVisible();
});

test("Reader · jumping to a chapter the EPUB lacks leaves the reader in place and able to turn pages", async ({
  page,
}) => {
  await authenticateContext(page.context());
  const { group, ref } = await createClub(page.context(), "Lost Chapter Club");
  const sourceId = await uploadBook(page.context(), ref, {
    ...books.epub,
    file: epubMissingAChapter(),
    title: "Lost chapter",
  });
  const notes = await connectNotes(page.context(), group.groupId);
  await notes.addNote(sourceId, "about the lost chapter", [
    {
      id: "lost-passage",
      sourceId,
      anchor: { kind: "epub-cfi", value: "epubcfi(/6/8!/4/2/1:0)" },
      quote: { type: "TextQuoteSelector", exact: "a lost passage", prefix: "", suffix: "" },
      createdAt: new Date().toISOString(),
    },
  ]);
  notes.close();

  await openWorkspace(page, ref, books.epub.ready);
  const book = page.frameLocator(books.epub.ready);
  const start = book.getByRole("heading", { name: "Linear reading start" });
  await eventually(start).toBeVisible();

  const failure = page.waitForEvent("console", (message) =>
    message.text().includes("Reader command failed"),
  );
  await page.getByTitle("Jump to highlight").click();
  await failure;
  await expect(start, "the reader stays where they were").toBeVisible();

  await page.getByTitle("Next page").click();
  await expect(book.getByRole("heading", { name: "Chapter one" })).toBeVisible();
});

test("Reader · a saved non-linear EPUB position falls forward to reading order", async ({
  page,
}) => {
  const { group, ref } = await seedWorkspace(page.context());
  const sourceId = await uploadBook(page.context(), ref, {
    ...books.epub,
    file: epubWithNavigationOnlyCover(),
    title: "Navigation-only cover",
  });

  const positioned = await page
    .context()
    .request.put("/me/reading-position", {
      data: {
        groupId: group.groupId,
        sourceId,
        position: {
          kind: "epub",
          groupId: group.groupId,
          sourceId,
          updatedAt: new Date().toISOString(),
          cfi: "epubcfi(/6/2!/4/1:0)",
          percentage: 0,
        },
      },
    });
  expect(positioned.ok(), "the old cover position is stored").toBe(true);

  await page.addInitScript(
    ({ groupId, selectedSourceId }) =>
      localStorage.setItem(`bookclub.selectedSource.${groupId}`, selectedSourceId),
    { groupId: group.groupId, selectedSourceId: sourceId },
  );
  await openWorkspace(page, ref, books.epub.ready);
  const book = page.frameLocator(books.epub.ready);
  await eventually(
    book.getByRole("heading", { name: "Linear reading start" }),
    "a saved position cannot restore a reader to a non-linear cover",
  ).toBeVisible();

  await page.getByTitle("Next page").click();
  await expect(book.getByRole("heading", { name: "Chapter one" })).toBeVisible();
});

test("Naming · club and book renames survive a reload", async ({ page }) => {
  await openClub(page);

  await rename(page, "club", "Renamed Reading Club");
  await expect(page.getByRole("heading", { name: "Renamed Reading Club" })).toBeVisible();

  await rename(page, "book", "The Whale");
  await expect(page.getByText("The Whale", { exact: true })).toBeVisible();

  await page.reload();
  await eventually(page.locator(books.pdf.ready)).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Renamed Reading Club" }),
    "the club rename is stored on the server",
  ).toBeVisible();
  await expect(
    page.getByText("The Whale", { exact: true }),
    "the book rename is stored on the server",
  ).toBeVisible();
});

test("Library · an expired session prompts sign-in and preserves the chosen upload @chromium", async ({
  page,
}) => {
  const { ref, owner } = await openClub(page);
  const uploadDialog = await chooseUpload(page, fileURLToPath(books.epub.file));
  await eventually(addBookButton(uploadDialog)).toBeVisible();
  await page.context().clearCookies();
  await addBookButton(uploadDialog).click();
  const login = page.getByRole("dialog", { name: "sign in" });
  await expect(
    login,
    "a rejected session cannot leave the app pretending to be signed in",
  ).toBeVisible();
  await expect(
    page.getByText("Please sign in again. Your session is no longer valid."),
  ).toBeVisible();
  await login.getByLabel("Email").fill(owner.email);
  await login.getByRole("button", { name: "email me a code" }).click();
  await expect(uploadDialog, "signing in returns to the already inspected file").toBeVisible();
  await expect(uploadDialog.getByText("dorian.epub")).toBeVisible();
  await finishUpload(uploadDialog, books.epub);
  const response = await page.context().request.get(`/groups/${ref}`);
  expect(response.ok()).toBe(true);
  const body = await response.json();
  expect(body.group.sources, "the upload succeeds after session recovery").toHaveLength(2);
});
