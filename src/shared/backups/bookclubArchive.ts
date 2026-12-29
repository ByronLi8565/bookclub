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

export const BookclubArchiveError = {
  InvalidArchive: "invalid_archive",
  UnsupportedVersion: "unsupported_version",
  TooLarge: "too_large",
  MissingEntry: "missing_entry",
  IntegrityMismatch: "integrity_mismatch",
} as const;

export type BookclubArchiveError = (typeof BookclubArchiveError)[keyof typeof BookclubArchiveError];

export interface BookclubArchiveImage {
  id: string;
  contentType: string;
  uploadedBy: string | null;
  bytes: Uint8Array;
}

type ArchiveResult<A, E = BookclubArchiveError> = { ok: true; value: A } | { ok: false; error: E };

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
const ManifestHeader = Schema.Struct({ format: Manifest.fields.format, version: Schema.Unknown });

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

function safeArchivePath(path: string): boolean {
  return (
    path.length > 0 &&
    !path.startsWith("/") &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

export async function createBookclubArchive(
  input: CreateBookclubArchiveInput,
): Promise<ArchiveResult<Uint8Array, typeof BookclubArchiveError.TooLarge>> {
  const tooLarge = { ok: false, error: BookclubArchiveError.TooLarge } as const;
  if (input.notes.length + input.images.length + 1 > MAX_BOOKCLUB_ARCHIVE_ENTRIES) {
    return tooLarge;
  }

  // Images are stored without compression and count towards both size limits.
  let expandedSize = input.images.reduce((size, image) => size + image.bytes.byteLength, 0);
  if (expandedSize > MAX_ARCHIVE_UPLOAD_BYTES) return tooLarge;

  const entries: Zippable = {};
  const notes: Manifest["notes"] = [];
  for (const note of input.notes.toSorted((a, b) => a.seq - b.seq)) {
    const file = notePath(note);
    const { body, ...metadata } = note;
    const bodyBytes = strToU8(body);
    expandedSize += bodyBytes.byteLength;
    if (expandedSize > MAX_EXPANDED_ARCHIVE_BYTES) return tooLarge;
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
  if (expandedSize + manifestBytes.byteLength > MAX_EXPANDED_ARCHIVE_BYTES) return tooLarge;
  entries[MANIFEST_FILE] = manifestBytes;
  const bytes = zipSync(entries, { level: 6 });
  return bytes.byteLength > MAX_ARCHIVE_UPLOAD_BYTES ? tooLarge : { ok: true, value: bytes };
}

function invalid(error: BookclubArchiveError) {
  return { ok: false, error } as const;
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
function consistent({ books, notes, images, nextSeq }: Manifest, archived: string[]): boolean {
  const noteIds = new Set(notes.map((note) => note.id));
  const files = [
    MANIFEST_FILE,
    ...notes.map(({ file }) => file),
    ...images.map(({ file }) => file),
  ];
  const listed = new Set(files);
  return (
    unique(books.map((book) => book.sourceId)) &&
    unique(notes.map((note) => note.id)) &&
    unique(notes.map((note) => note.seq)) &&
    unique(images.map((image) => image.id)) &&
    unique(files) &&
    archived.every((file) => listed.has(file)) &&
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
  if (bytes.byteLength > MAX_ARCHIVE_UPLOAD_BYTES) return invalid(BookclubArchiveError.TooLarge);

  let limitError: BookclubArchiveError | null = null;
  let entryCount = 0;
  let expandedSize = 0;
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes, {
      filter: (entry) => {
        entryCount += 1;
        expandedSize += entry.originalSize;
        if (
          entryCount > MAX_BOOKCLUB_ARCHIVE_ENTRIES ||
          expandedSize > MAX_EXPANDED_ARCHIVE_BYTES
        ) {
          limitError = BookclubArchiveError.TooLarge;
          throw new Error(BookclubArchiveError.TooLarge);
        }
        if (!safeArchivePath(entry.name)) {
          limitError = BookclubArchiveError.InvalidArchive;
          throw new Error(BookclubArchiveError.InvalidArchive);
        }
        return true;
      },
    });
  } catch {
    return invalid(limitError ?? BookclubArchiveError.InvalidArchive);
  }

  const manifestBytes = entries[MANIFEST_FILE];
  if (!manifestBytes) return invalid(BookclubArchiveError.MissingEntry);
  const rawManifest = decode(Schema.fromJsonString(Schema.Unknown), utf8(manifestBytes));
  const header = decode(ManifestHeader, rawManifest);
  if (header && header.version !== 1) return invalid(BookclubArchiveError.UnsupportedVersion);
  const manifest = decode(Manifest, rawManifest);
  if (!manifest || !consistent(manifest, Object.keys(entries))) {
    return invalid(BookclubArchiveError.InvalidArchive);
  }

  const notes: Note[] = [];
  for (const { file, ...metadata } of manifest.notes) {
    const bodyBytes = entries[file];
    if (!bodyBytes) return invalid(BookclubArchiveError.MissingEntry);
    const body = utf8(bodyBytes);
    if (body === null) return invalid(BookclubArchiveError.InvalidArchive);
    notes.push({ ...metadata, body });
  }

  // A note can outlive its image, as it can its book, and is still worth
  // restoring; an image no note refers to never came from an export.
  const referencedImages = new Set(notes.flatMap((note) => [...noteImageIds(note.body)]));
  if (manifest.images.some((image) => !referencedImages.has(image.id))) {
    return invalid(BookclubArchiveError.InvalidArchive);
  }
  const images: BookclubArchiveImage[] = [];
  for (const { id, contentType, uploadedBy, file, size, sha256 } of manifest.images) {
    const imageBytes = entries[file];
    if (!imageBytes) return invalid(BookclubArchiveError.MissingEntry);
    if (
      imageBytes.byteLength !== size ||
      (await sha256Hex(Uint8Array.from(imageBytes).buffer)) !== sha256
    ) {
      return invalid(BookclubArchiveError.IntegrityMismatch);
    }
    images.push({ id, contentType, uploadedBy, bytes: imageBytes });
  }

  return { ok: true, value: { manifest, notes, images } };
}
