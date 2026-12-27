import { Directory, Filesystem } from "@capacitor/filesystem";
import {
  BookclubArchiveError,
  decodeBookclubArchive,
} from "../../../shared/backups/bookclubArchive.ts";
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

export async function previewGroupBackup(file: File) {
  if (file.size > MAX_ARCHIVE_UPLOAD_BYTES) {
    return { ok: false, error: BookclubArchiveError.TooLarge } as const;
  }
  return decodeBookclubArchive(new Uint8Array(await file.arrayBuffer()));
}
