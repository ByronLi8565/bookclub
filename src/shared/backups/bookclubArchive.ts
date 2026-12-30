import * as Schema from "effect/Schema";
import { strToU8, unzipSync, zipSync, type Zippable } from "fflate";
import { decode } from "../schema.ts";
import { noteImageIds } from "../notes/images.ts";
import { sha256Hex } from "../crypto.ts";
import { IMAGE_CONTENT_TYPES, MAX_ARCHIVE_UPLOAD_BYTES } from "../http/uploads.ts";
import { Note } from "../types/notes.ts";
import { SourceMeta } from "../types/groups.ts";

export const BOOKCLUB_ARCHIVE_CONTENT_TYPE = "application/vnd.bookclub.backup+zip";
export const BOOKCLUB_ARCHIVE_EXTENSION = ".bookclub";
const MAX_EXPANDED_ARCHIVE_BYTES = 250 * 1024 * 1024;
const MANIFEST_FILE = "manifest.json";
export const MAX_BOOKCLUB_ARCHIVE_ENTRIES = 10_000;

export const BookclubArchiveError = { Invalid: "invalid", TooLarge: "too_large" } as const;

export type BookclubArchiveError = (typeof BookclubArchiveError)[keyof typeof BookclubArchiveError];

export interface BookclubArchiveImage {
  id: string;
  contentType: string;
  uploadedBy: string | null;
  bytes: Uint8Array;
}

type ArchiveResult<A, E = BookclubArchiveError> = { ok: true; value: A } | { ok: false; error: E };

const INVALID = { ok: false, error: BookclubArchiveError.Invalid } as const;
const TOO_LARGE = { ok: false, error: BookclubArchiveError.TooLarge } as const;

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const { body: _body, ...noteFields } = Note.fields;
const ManifestImage = Schema.Struct({
  id: Schema.String,
  file: Schema.String,
  contentType: Schema.String.check(Schema.makeFilter((type) => IMAGE_CONTENT_TYPES.includes(type))),
  size: Schema.Natural,
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  uploadedBy: Schema.NullOr(Schema.String),
});
const Manifest = Schema.Struct({
  format: Schema.Literal("bookclub-backup"),
  version: Schema.Literal(1),
  createdAt: Schema.String.check(
    Schema.makeFilter((date) => Number.isFinite(Date.parse(date)), { message: "a date" }),
  ),
  club: Schema.Struct({
    id: Schema.NonEmptyString,
    name: Schema.NonEmptyString,
    publicId: Schema.String,
  }),
  nextSeq: PositiveInt,
  books: Schema.mutable(
    Schema.Array(
      Schema.Struct({
        sourceId: Schema.NonEmptyString,
        title: Schema.NullOr(Schema.String),
        meta: Schema.Struct({
          ...SourceMeta.fields,
          size: Schema.Natural,
          wordCount: Schema.optionalKey(Schema.NullOr(Schema.Natural)),
        }),
      }),
    ),
  ),
  notes: Schema.mutable(
    Schema.Array(
      Schema.Struct({ ...noteFields, seq: PositiveInt, version: PositiveInt, file: Schema.String }),
    ),
  ),
  images: Schema.mutable(Schema.Array(ManifestImage)),
});
type Manifest = typeof Manifest.Type;

export interface CreateBookclubArchiveInput {
  createdAt: string;
  club: Manifest["club"];
  nextSeq: number;
  books: Manifest["books"];
  notes: Note[];
  images: BookclubArchiveImage[];
}

export interface BookclubArchiveData {
  manifest: Manifest;
  notes: Note[];
  images: BookclubArchiveImage[];
}

function imageExtension(contentType: string): string {
  if (contentType === "image/jpeg") return "jpg";
  if (contentType === "image/png") return "png";
  if (contentType === "image/gif") return "gif";
  return "webp";
}

function notePath(note: Pick<Note, "id" | "seq">): string {
  return `notes/${String(note.seq).padStart(6, "0")}-${note.id}.md`;
}

function imagePath(image: Pick<BookclubArchiveImage, "id" | "contentType">): string {
  return `images/${image.id}.${imageExtension(image.contentType)}`;
}

export async function createBookclubArchive(
  input: CreateBookclubArchiveInput,
): Promise<ArchiveResult<Uint8Array, typeof BookclubArchiveError.TooLarge>> {
  if (input.notes.length + input.images.length + 1 > MAX_BOOKCLUB_ARCHIVE_ENTRIES) {
    return TOO_LARGE;
  }

  // Images are stored without compression and count towards both size limits.
  let expandedSize = input.images.reduce((size, image) => size + image.bytes.byteLength, 0);
  if (expandedSize > MAX_ARCHIVE_UPLOAD_BYTES) return TOO_LARGE;

  const entries: Zippable = {};
  const notes: Manifest["notes"] = [];
  for (const note of input.notes.toSorted((a, b) => a.seq - b.seq)) {
    const file = notePath(note);
    const { body, ...metadata } = note;
    const bodyBytes = strToU8(body);
    expandedSize += bodyBytes.byteLength;
    if (expandedSize > MAX_EXPANDED_ARCHIVE_BYTES) return TOO_LARGE;
    entries[file] = bodyBytes;
    notes.push({ ...metadata, file });
  }
  const images = await Promise.all(
    input.images
      .toSorted((a, b) => a.id.localeCompare(b.id))
      .map(async (image) => {
        const file = imagePath(image);
        entries[file] = [image.bytes, { level: 0 }];
        return {
          id: image.id,
          file,
          contentType: image.contentType,
          size: image.bytes.byteLength,
          sha256: await sha256Hex(Uint8Array.from(image.bytes).buffer),
          uploadedBy: image.uploadedBy,
        } satisfies Manifest["images"][number];
      }),
  );
  const manifest: Manifest = {
    format: "bookclub-backup",
    version: 1,
    createdAt: input.createdAt,
    club: input.club,
    nextSeq: input.nextSeq,
    books: input.books,
    notes,
    images,
  };
  const manifestBytes = strToU8(JSON.stringify(manifest, null, 2));
  if (expandedSize + manifestBytes.byteLength > MAX_EXPANDED_ARCHIVE_BYTES) return TOO_LARGE;
  entries[MANIFEST_FILE] = manifestBytes;
  const bytes = zipSync(entries, { level: 6 });
  return bytes.byteLength > MAX_ARCHIVE_UPLOAD_BYTES ? TOO_LARGE : { ok: true, value: bytes };
}

function utf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

const unique = (values: unknown[]): boolean => new Set(values).size === values.length;

/** Whether the manifest agrees with itself and names exactly the files in the archive. */
function consistent(
  { books, notes, images, nextSeq }: Manifest,
  entries: Record<string, Uint8Array>,
): boolean {
  const noteIds = new Set(notes.map((note) => note.id));
  const files = [
    MANIFEST_FILE,
    ...notes.map(({ file }) => file),
    ...images.map(({ file }) => file),
  ];
  return (
    unique(books.map((book) => book.sourceId)) &&
    unique(notes.map((note) => note.id)) &&
    unique(notes.map((note) => note.seq)) &&
    unique(images.map((image) => image.id)) &&
    files.length === Object.keys(entries).length &&
    files.every((file) => Object.hasOwn(entries, file)) &&
    images.every((image) => image.file === imagePath(image)) &&
    notes.every(
      (note) =>
        note.file === notePath(note) &&
        note.seq < nextSeq &&
        (note.parent === null || noteIds.has(note.parent)),
    )
  );
}

export async function decodeBookclubArchive(
  bytes: Uint8Array,
): Promise<ArchiveResult<BookclubArchiveData>> {
  if (bytes.byteLength > MAX_ARCHIVE_UPLOAD_BYTES) return TOO_LARGE;

  let entryCount = 0;
  let expandedSize = 0;
  // Counted from the ZIP directory, so an oversized archive is refused before it is inflated.
  const isTooLarge = () =>
    entryCount > MAX_BOOKCLUB_ARCHIVE_ENTRIES || expandedSize > MAX_EXPANDED_ARCHIVE_BYTES;
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes, {
      filter: (entry) => {
        entryCount += 1;
        expandedSize += entry.originalSize;
        return !isTooLarge();
      },
    });
  } catch {
    return INVALID;
  }
  if (isTooLarge()) return TOO_LARGE;

  const manifestBytes = entries[MANIFEST_FILE];
  const manifest = manifestBytes && decode(Schema.fromJsonString(Manifest), utf8(manifestBytes));
  if (!manifest || !consistent(manifest, entries)) return INVALID;

  const notes: Note[] = [];
  for (const { file, ...metadata } of manifest.notes) {
    const body = utf8(entries[file]!);
    if (body === null) return INVALID;
    notes.push({ ...metadata, body });
  }

  // A note can outlive its image, as it can its book, and is still worth
  // restoring; an image no note refers to never came from an export.
  const referencedImages = new Set(notes.flatMap((note) => [...noteImageIds(note.body)]));
  const images: BookclubArchiveImage[] = [];
  for (const { id, contentType, uploadedBy, file, size, sha256 } of manifest.images) {
    const imageBytes = entries[file]!;
    if (
      !referencedImages.has(id) ||
      imageBytes.byteLength !== size ||
      (await sha256Hex(Uint8Array.from(imageBytes).buffer)) !== sha256
    ) {
      return INVALID;
    }
    images.push({ id, contentType, uploadedBy, bytes: imageBytes });
  }

  return { ok: true, value: { manifest, notes, images } };
}
