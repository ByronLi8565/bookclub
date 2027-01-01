import * as Effect from "effect/Effect";
import { Directory, Filesystem } from "@capacitor/filesystem";
import { ArchiveTooLarge, decodeBookclubArchive } from "../../../shared/backups/bookclubArchive.ts";
import { MAX_ARCHIVE_UPLOAD_BYTES } from "../../../shared/http/uploads.ts";
import { isNative } from "../net/api.ts";
import { blobToBase64 } from "../files/blobData.ts";
import { downloadFile } from "../files/browserDownload.ts";

export async function saveGroupBackup(file: File): Promise<void> {
  if (!isNative) return downloadFile(file);
  await Filesystem.writeFile({
    path: file.name,
    data: await blobToBase64(file),
    directory: Directory.Documents,
  });
}

export const previewGroupBackup = Effect.fn("previewGroupBackup")(function* (file: File) {
  if (file.size > MAX_ARCHIVE_UPLOAD_BYTES) return yield* new ArchiveTooLarge();
  // A file moved or changed since it was picked cannot be read at all.
  const bytes = yield* Effect.tryPromise(() => file.arrayBuffer());
  const { manifest } = yield* decodeBookclubArchive(new Uint8Array(bytes));
  return manifest;
});
