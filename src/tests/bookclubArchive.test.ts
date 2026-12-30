import { describe, expect, it } from "vitest";
import { strToU8, unzipSync, zipSync } from "fflate";
import {
  BookclubArchiveError,
  MAX_BOOKCLUB_ARCHIVE_ENTRIES,
  createBookclubArchive,
  decodeBookclubArchive,
  type CreateBookclubArchiveInput,
} from "../shared/backups/bookclubArchive.ts";

const IMAGE_ID = "01JH0000000000000000000000";
const IMAGE_FILE = `images/${IMAGE_ID}.webp`;
const NOTE_FILE = "notes/000001-note-one.md";

function source(): CreateBookclubArchiveInput {
  return {
    createdAt: "2026-07-12T12:00:00.000Z",
    club: { id: "club-id", name: "Readers", publicId: "reader" },
    nextSeq: 3,
    books: [
      {
        sourceId: "book-id",
        title: "Book",
        meta: {
          kind: "epub",
          contentType: "application/epub+zip",
          size: 100,
          addedBy: "author-id",
        },
      },
    ],
    notes: [
      {
        id: "note-one",
        seq: 1,
        sourceId: "book-id",
        author: { id: "author-id", name: "Reader" },
        parent: null,
        body: `Hello\n\n[[image:${IMAGE_ID}]]`,
        highlights: [],
        createdAt: "2026-07-01T12:00:00.000Z",
        editedAt: null,
        deletedAt: null,
        version: 1,
        tags: ["highlight", "theme/identity"],
      },
      {
        id: "note-two",
        seq: 2,
        sourceId: "book-id",
        author: { id: "author-id", name: "Reader" },
        parent: "note-one",
        body: "A reply",
        highlights: [],
        createdAt: "2026-07-01T13:00:00.000Z",
        editedAt: null,
        deletedAt: null,
        version: 1,
      },
    ],
    images: [
      {
        id: IMAGE_ID,
        contentType: "image/webp",
        uploadedBy: "author-id",
        bytes: new Uint8Array([1, 2, 3]),
      },
    ],
  };
}

async function decodeExported(changes: Partial<CreateBookclubArchiveInput>) {
  const decoded = await decodeBookclubArchive(await exportArchive({ ...source(), ...changes }));
  if (!decoded.ok) throw new Error(decoded.error);
  return decoded.value;
}

async function exportArchive(input: CreateBookclubArchiveInput): Promise<Uint8Array> {
  const archive = await createBookclubArchive(input);
  if (!archive.ok) throw new Error(archive.error);
  return archive.value;
}

describe(".bookclub archives", () => {
  it("round-trips Markdown bodies, note metadata, and images", async () => {
    const archive = await exportArchive(source());
    const decoded = await decodeExported({});
    expect(decoded.manifest.format).toBe("bookclub-backup");
    expect(decoded.notes).toEqual(source().notes);
    expect(decoded.images[0]?.bytes).toEqual(new Uint8Array([1, 2, 3]));
    expect(Object.keys(unzipSync(archive)).toSorted()).toEqual([
      IMAGE_FILE,
      "manifest.json",
      NOTE_FILE,
      "notes/000002-note-two.md",
    ]);
  });

  it("keeps a note whose book and image are gone, with its reference intact", async () => {
    const decoded = await decodeExported({ books: [], images: [] });
    expect(decoded.notes).toEqual(source().notes);
  });

  it.each<[string, (files: Record<string, Uint8Array>) => void]>([
    ["missing an image its manifest lists", (files) => delete files[IMAGE_FILE]],
    ["with an image changed since the export", (files) => (files[IMAGE_FILE] = strToU8("odd"))],
    ["with a file its manifest does not list", (files) => (files["../extra"] = strToU8(""))],
    ["whose notes no longer show an image", (files) => (files[NOTE_FILE] = strToU8("Hello"))],
  ])("rejects an archive %s", async (_, tamper) => {
    const files = unzipSync(await exportArchive(source()));
    tamper(files);
    expect(await decodeBookclubArchive(zipSync(files))).toEqual({
      ok: false,
      error: BookclubArchiveError.Invalid,
    });
  });

  it("rejects an export whose notes, images, and manifest exceed the import entry limit", async () => {
    const input = source();
    const [note] = input.notes;
    input.notes = Array.from({ length: MAX_BOOKCLUB_ARCHIVE_ENTRIES - 2 }, (_, index) => ({
      ...note,
      id: `note-${index + 1}`,
      seq: index + 1,
    }));
    input.nextSeq = input.notes.length + 2;
    expect((await decodeBookclubArchive(await exportArchive(input))).ok).toBe(true);

    input.notes.push({ ...note, id: "extra-note", seq: input.notes.length + 1 });
    expect(await createBookclubArchive(input)).toEqual({
      ok: false,
      error: BookclubArchiveError.TooLarge,
    });
  });
});
