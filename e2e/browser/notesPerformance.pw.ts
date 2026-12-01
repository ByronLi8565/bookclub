import { expect, type Page } from "@playwright/test";
import { ulid } from "ulidx";
import type { NoteOp } from "../../src/shared/types/notes.ts";
import { makeNotesSurface, type NoteSession } from "../src/surfaces/notes.ts";
import { targetBaseUrl } from "../src/ports.ts";
import { books, seedWorkspace, test } from "./browserSupport.ts";

// A measurement loop, not a pass/fail gate: how the reader and the notes panel
// hold up in a club with a large note history. Only the Performance project
// runs it (READER_PERF=1, `bun run test:perf`).

const noteCount = Math.max(1, Number(process.env.NOTES_PERF_COUNT ?? 2000));
const iterations = Math.max(1, Number(process.env.READER_PERF_ITERATIONS ?? 5));
const SEED_BATCH = 200;

function median(samples: readonly number[]): number {
  const ordered = samples.toSorted((a, b) => a - b);
  return Math.round(ordered[Math.floor(ordered.length / 2)] * 10) / 10;
}

function seedOp(sourceId: string, index: number): NoteOp {
  const page = 1 + (index % 40);
  return {
    opId: ulid(),
    noteId: ulid(),
    kind: "add",
    sourceId,
    body: `Note ${index}: a thought about page ${page}, long enough to wrap onto a second line in the panel like a real note does.`,
    highlights: [
      {
        id: ulid(),
        sourceId,
        anchor: { kind: "pdf-text", page, rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.02 }] },
        quote: { type: "TextQuoteSelector", exact: "Call me Ishmael", prefix: "", suffix: "" },
        createdAt: new Date().toISOString(),
      },
    ],
    createdAt: new Date().toISOString(),
    tags: index % 3 === 0 ? ["question"] : [],
  };
}

/** Time from an action in the page to the end of the frame that shows its
 * effect, measured inside the page so the harness's own clicks do not count. */
function frameAfter(page: Page, action: "type in the filter" | "turn the page"): Promise<number> {
  return page.evaluate(
    (which) =>
      new Promise<number>((resolve, reject) => {
        const painted = (started: number) => {
          requestAnimationFrame(() => setTimeout(() => resolve(performance.now() - started), 0));
        };
        if (which === "type in the filter") {
          const input = document.querySelector<HTMLInputElement>(
            'input[aria-label="Filter notes"]',
          );
          if (!input) {
            reject(new Error("no filter input"));
            return;
          }
          const started = performance.now();
          input.value += "q";
          input.dispatchEvent(new Event("input", { bubbles: true }));
          painted(started);
          return;
        }
        const count = document.querySelector(".page-count");
        const next = document.querySelector<HTMLButtonElement>('button[title="Next page"]');
        if (!count || !next) {
          reject(new Error("no page controls"));
          return;
        }
        const before = count.textContent;
        const started = performance.now();
        const observer = new MutationObserver(() => {
          if (count.textContent === before) return;
          observer.disconnect();
          painted(started);
        });
        observer.observe(count, { childList: true, characterData: true, subtree: true });
        next.click();
      }),
    action,
  );
}

/** The wall-clock moment the panel first shows `threads` threads, painted. */
function paintedThreadCount(page: Page, threads: number): Promise<number> {
  return page.evaluate(
    (wanted) =>
      new Promise<number>((resolve) => {
        const check = () => {
          if (document.querySelectorAll(".note-thread").length < wanted) return false;
          requestAnimationFrame(() => setTimeout(() => resolve(Date.now()), 0));
          return true;
        };
        if (check()) return;
        const observer = new MutationObserver(() => {
          if (check()) observer.disconnect();
        });
        observer.observe(document.body, { childList: true, subtree: true });
      }),
    threads,
  );
}

test("Notes performance · a club with a long note history @perf", async ({ page }, testInfo) => {
  test.setTimeout(600_000);
  const { group, ref, sourceId } = await seedWorkspace(page.context(), books.pdf);
  const cookies = await page.context().cookies();
  const session = cookies.find((cookie) => cookie.name === "bc_session");
  if (!session) throw new Error("The seeded context has no session cookie");
  const notes: NoteSession = await makeNotesSurface(targetBaseUrl("browser")).connect(
    group.groupId,
    { user: { id: "", email: "", name: "" }, cookie: `bc_session=${session.value}`, label: "seed" },
  );

  const seedAcks: number[] = [];
  for (let start = 0; start < noteCount; start += SEED_BATCH) {
    const ops = Array.from({ length: Math.min(SEED_BATCH, noteCount - start) }, (_, offset) =>
      seedOp(sourceId, start + offset),
    );
    const sent = performance.now();
    await notes.applyOperations(ops);
    seedAcks.push(performance.now() - sent);
  }

  const threads = page.locator(".note-thread");
  const coldOpen: number[] = [];
  for (let index = 0; index < iterations; index++) {
    const started = performance.now();
    await page.goto(`/clubs/${ref}`);
    await expect(threads).toHaveCount(noteCount, { timeout: 120_000 });
    coldOpen.push(performance.now() - started);
  }
  await expect(page.locator(books.pdf.ready)).toBeVisible({ timeout: 30_000 });

  // One more note from another device: the server's round trip, then the moment it shows.
  const serverAck: number[] = [];
  const liveNote: number[] = [];
  for (let index = 0; index < iterations; index++) {
    const shown = paintedThreadCount(page, noteCount + index + 1);
    const sent = Date.now();
    serverAck.push(
      await notes
        .applyOperations([seedOp(sourceId, noteCount + index)])
        .then(() => Date.now() - sent),
    );
    liveNote.push((await shown) - sent);
  }

  const filterKey: number[] = [];
  const filter = page.getByLabel("Filter notes");
  for (let index = 0; index < iterations; index++) {
    await filter.fill("");
    filterKey.push(await frameAfter(page, "type in the filter"));
  }
  await filter.fill("");
  await expect(threads).toHaveCount(noteCount + iterations);

  const pageTurn: number[] = [];
  for (let index = 0; index < iterations; index++) {
    pageTurn.push(await frameAfter(page, "turn the page"));
  }

  notes.close();
  const report = {
    noteCount,
    iterations,
    seedBatchAckMs: median(seedAcks),
    coldOpenToAllNotesMs: median(coldOpen),
    serverAckOneOpMs: median(serverAck),
    liveNoteVisibleMs: median(liveNote),
    filterKeystrokeFrameMs: median(filterKey),
    pdfPageTurnMs: median(pageTurn),
  };
  console.log(`NOTES_PERF ${JSON.stringify(report)}`);
  await testInfo.attach("notes-performance.json", {
    body: JSON.stringify(report, null, 2),
    contentType: "application/json",
  });
});
