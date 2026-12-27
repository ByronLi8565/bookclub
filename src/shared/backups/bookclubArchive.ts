import * as Schema from "effect/Schema";
import { strToU8, unzipSync, zipSync, type Zippable } from "fflate";
import { decode } from "../schema.ts";
import { noteImageIds } from "../notes/images.ts";
import { sha256Hex } from "../crypto.ts";
import { Highlight, Note, type Note as NoteType } from "../types/notes.ts";
import { SourceMeta } from "../types/groups.ts";

type SchemaType<S extends Schema.Top> = S["Type"];

export const BOOKCLUB_ARCHIVE_CONTENT_TYPE = "application/vnd.bookclub.backup+zip";
export const BOOKCLUB_ARCHIVE_EXTENSION = ".bookclub";
export const MAX_BOOKCLUB_ARCHIVE_BYTES = 100 * 1024 * 1024;
const MAX_EXPANDED_ARCHIVE_BYTES = 250 * 1024 * 1024;
export const MAX_BOOKCLUB_ARCHIVE_ENTRIES = 10_000;
const IMAGE_CONTENT_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

export const BookclubArchiveError = {
  InvalidArchive: "invalid_archive",
  UnsupportedVersion: "unsupported_version",
  TooLarge: "too_large",
  MissingEntry: "missing_entry",
  IntegrityMismatch: "integrity_mismatch",
} as const;

export type BookclubArchiveError = (typeof BookclubArchiveError)[keyof typeof BookclubArchiveError];

export const BookclubArchiveClub = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  publicId: Schema.String,
});
export interface BookclubArchiveClub extends SchemaType<typeof BookclubArchiveClub> {}

export const BookclubArchiveBook = Schema.Struct({
  sourceId: Schema.String,
  title: Schema.NullOr(Schema.String),
  meta: SourceMeta,
});
export interface BookclubArchiveBook extends SchemaType<typeof BookclubArchiveBook> {}

export interface BookclubArchiveImage {
  id: string;
  contentType: string;
  uploadedBy: string | null;
  bytes: Uint8Array;
}

interface ManifestNote extends Omit<NoteType, "body"> {
  file: string;
}

interface ManifestImage extends SchemaType<typeof ManifestImage> {}

export interface BookclubArchiveData {
  manifest: BookclubArchiveManifest;
  notes: NoteType[];
  images: BookclubArchiveImage[];
}

export interface CreateBookclubArchiveInput {
  createdAt: string;
  club: BookclubArchiveClub;
  nextSeq: number;
  books: BookclubArchiveBook[];
  notes: NoteType[];
  images: BookclubArchiveImage[];
}

type CreateBookclubArchiveResult =
  | { ok: true; value: Uint8Array }
  | { ok: false; error: typeof BookclubArchiveError.TooLarge };

export type DecodeBookclubArchiveResult =
  | { ok: true; value: BookclubArchiveData }
  | { ok: false; error: BookclubArchiveError };

const ManifestNote = Schema.Struct({
  id: Note.fields.id,
  seq: Note.fields.seq,
  sourceId: Note.fields.sourceId,
  author: Note.fields.author,
  parent: Note.fields.parent,
  file: Schema.String,
  highlights: Schema.mutable(Schema.Array(Highlight)),
  createdAt: Note.fields.createdAt,
  editedAt: Note.fields.editedAt,
  deletedAt: Note.fields.deletedAt,
  version: Note.fields.version,
  tags: Note.fields.tags,
});
const ManifestImage = Schema.Struct({
  id: Schema.String,
  file: Schema.String,
  contentType: Schema.String,
  size: Schema.Number,
  sha256: Schema.String,
  uploadedBy: Schema.NullOr(Schema.String),
});
export const BookclubArchiveManifest = Schema.Struct({
  format: Schema.Literal("bookclub-backup"),
  version: Schema.Literal(1),
  createdAt: Schema.String,
  club: BookclubArchiveClub,
  nextSeq: Schema.Number,
  books: Schema.mutable(Schema.Array(BookclubArchiveBook)),
  notes: Schema.mutable(Schema.Array(ManifestNote)),
  images: Schema.mutable(Schema.Array(ManifestImage)),
});
export interface BookclubArchiveManifest extends SchemaType<typeof BookclubArchiveManifest> {}

function imageExtension(contentType: string): string {
  if (contentType === "image/jpeg") return "jpg";
  if (contentType === "image/png") return "png";
  if (contentType === "image/gif") return "gif";
  return "webp";
}

function notePath(note: NoteType): string {
  return `notes/${String(note.seq).padStart(6, "0")}-${note.id}.md`;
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
): Promise<CreateBookclubArchiveResult> {
  const tooLarge = { ok: false, error: BookclubArchiveError.TooLarge } as const;
  if (input.notes.length + input.images.length + 1 > MAX_BOOKCLUB_ARCHIVE_ENTRIES) {
    return tooLarge;
  }

  // Images are stored without compression and count towards both size limits.
  let expandedSize = input.images.reduce((size, image) => size + image.bytes.byteLength, 0);
  if (expandedSize > MAX_BOOKCLUB_ARCHIVE_BYTES) return tooLarge;

  const entries: Zippable = {};
  const notes: ManifestNote[] = [];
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
        const file = `images/${image.id}.${imageExtension(image.contentType)}`;
        entries[file] = [image.bytes, { level: 0 }];
        return {
          id: image.id,
          file,
          contentType: image.contentType,
          size: image.bytes.byteLength,
          sha256: await sha256Hex(Uint8Array.from(image.bytes).buffer),
          uploadedBy: image.uploadedBy,
        } satisfies ManifestImage;
      }),
  );
  const manifest: BookclubArchiveManifest = {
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
  entries["manifest.json"] = manifestBytes;
  const bytes = zipSync(entries, { level: 6 });
  return bytes.byteLength > MAX_BOOKCLUB_ARCHIVE_BYTES ? tooLarge : { ok: true, value: bytes };
}

function invalid(error: BookclubArchiveError): DecodeBookclubArchiveResult {
  return { ok: false, error };
}

export async function decodeBookclubArchive(
  bytes: Uint8Array,
): Promise<DecodeBookclubArchiveResult> {
  if (bytes.byteLength > MAX_BOOKCLUB_ARCHIVE_BYTES) return invalid(BookclubArchiveError.TooLarge);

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

  const manifestBytes = entries["manifest.json"];
  if (!manifestBytes) return invalid(BookclubArchiveError.MissingEntry);
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes));
  } catch {
    return invalid(BookclubArchiveError.InvalidArchive);
  }
  if (
    rawManifest &&
    typeof rawManifest === "object" &&
    "format" in rawManifest &&
    rawManifest.format === "bookclub-backup" &&
    "version" in rawManifest &&
    rawManifest.version !== 1
  ) {
    return invalid(BookclubArchiveError.UnsupportedVersion);
  }
  const decoded = decode(BookclubArchiveManifest, rawManifest);
  if (!decoded) return invalid(BookclubArchiveError.InvalidArchive);
  const manifest = decoded;
  const manifestSourceIds = manifest.books.map((book) => book.sourceId);
  if (
    !manifest.club.id ||
    !manifest.club.name ||
    !Number.isFinite(Date.parse(manifest.createdAt)) ||
    new Set(manifestSourceIds).size !== manifestSourceIds.length ||
    manifest.books.some(
      (book) =>
        !book.sourceId ||
        !Number.isSafeInteger(book.meta.size) ||
        book.meta.size < 0 ||
        (book.meta.wordCount !== undefined &&
          book.meta.wordCount !== null &&
          (!Number.isSafeInteger(book.meta.wordCount) || book.meta.wordCount < 0)),
    )
  ) {
    return invalid(BookclubArchiveError.InvalidArchive);
  }

  const noteIds = new Set<string>();
  const sequences = new Set<number>();
  const files = new Set(["manifest.json"]);
  const sourceIds = new Set(manifestSourceIds);
  const notes: Note[] = [];
  for (const metadata of manifest.notes) {
    if (
      !safeArchivePath(metadata.file) ||
      metadata.file !== notePath({ ...metadata, body: "" }) ||
      files.has(metadata.file) ||
      noteIds.has(metadata.id) ||
      sequences.has(metadata.seq) ||
      !Number.isSafeInteger(metadata.seq) ||
      metadata.seq < 1 ||
      !Number.isSafeInteger(metadata.version) ||
      metadata.version < 1 ||
      !sourceIds.has(metadata.sourceId)
    ) {
      return invalid(BookclubArchiveError.InvalidArchive);
    }
    const bodyBytes = entries[metadata.file];
    if (!bodyBytes) return invalid(BookclubArchiveError.MissingEntry);
    let body: string;
    try {
      body = new TextDecoder("utf-8", { fatal: true }).decode(bodyBytes);
    } catch {
      return invalid(BookclubArchiveError.InvalidArchive);
    }
    const { file: _, ...noteMetadata } = metadata;
    notes.push({ ...noteMetadata, body });
    noteIds.add(metadata.id);
    sequences.add(metadata.seq);
    files.add(metadata.file);
  }
  if (
    notes.some((note) => note.parent !== null && !noteIds.has(note.parent)) ||
    !Number.isSafeInteger(manifest.nextSeq) ||
    manifest.nextSeq <= Math.max(0, ...sequences)
  ) {
    return invalid(BookclubArchiveError.InvalidArchive);
  }

  const referencedImages = new Set(notes.flatMap((note) => [...noteImageIds(note.body)]));
  const imageIds = new Set<string>();
  const images: BookclubArchiveImage[] = [];
  for (const metadata of manifest.images) {
    if (
      !safeArchivePath(metadata.file) ||
      metadata.file !== `images/${metadata.id}.${imageExtension(metadata.contentType)}` ||
      files.has(metadata.file) ||
      imageIds.has(metadata.id) ||
      !IMAGE_CONTENT_TYPES.has(metadata.contentType) ||
      !Number.isSafeInteger(metadata.size) ||
      metadata.size < 0 ||
      !/^[a-f0-9]{64}$/u.test(metadata.sha256)
    ) {
      return invalid(BookclubArchiveError.InvalidArchive);
    }
    const imageBytes = entries[metadata.file];
    if (!imageBytes) return invalid(BookclubArchiveError.MissingEntry);
    if (
      imageBytes.byteLength !== metadata.size ||
      (await sha256Hex(Uint8Array.from(imageBytes).buffer)) !== metadata.sha256
    ) {
      return invalid(BookclubArchiveError.IntegrityMismatch);
    }
    images.push({
      id: metadata.id,
      contentType: metadata.contentType,
      uploadedBy: metadata.uploadedBy,
      bytes: imageBytes,
    });
    imageIds.add(metadata.id);
    files.add(metadata.file);
  }
  if (
    referencedImages.size !== imageIds.size ||
    [...referencedImages].some((id) => !imageIds.has(id)) ||
    Object.keys(entries).some((file) => !files.has(file))
  ) {
    return invalid(BookclubArchiveError.InvalidArchive);
  }

  return { ok: true, value: { manifest, notes, images } };
}
