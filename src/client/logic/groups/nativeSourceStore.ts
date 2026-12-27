import * as Schema from "effect/Schema";
import { Directory, Encoding, Filesystem } from "@capacitor/filesystem";
import { blobToBase64 } from "../files/blobData.ts";

// Native uses app-container storage plus metadata sidecars; WKWebView IndexedDB is evictable.
const DIR = Directory.Data;
const FOLDER = "books";

const blobPath = (sourceId: string): string => `${FOLDER}/${encodeURIComponent(sourceId)}`;
const metaPath = (sourceId: string): string => `${blobPath(sourceId)}.meta`;

const SourceMeta = Schema.fromJsonString(
  Schema.Struct({ name: Schema.String, type: Schema.String, size: Schema.Number }),
);

async function base64ToBlob(base64: string, type: string): Promise<Blob> {
  const res = await fetch(`data:${type || "application/octet-stream"};base64,${base64}`);
  return res.blob();
}

export async function putNativeSource(sourceId: string, file: File): Promise<void> {
  const data = await blobToBase64(file);
  const { name, type, size } = file;
  try {
    await Filesystem.writeFile({ path: blobPath(sourceId), data, directory: DIR, recursive: true });
    await Filesystem.writeFile({
      path: metaPath(sourceId),
      data: Schema.encodeSync(SourceMeta)({ name, type, size }),
      directory: DIR,
      encoding: Encoding.UTF8,
    });
  } catch (cause) {
    await Promise.allSettled(
      [blobPath(sourceId), metaPath(sourceId)].map((path) =>
        Filesystem.deleteFile({ path, directory: DIR }),
      ),
    );
    throw cause;
  }
}

/** Null unless the whole copy is there: the app can be killed between or during the two writes, and
 *  a book that counts as not cached is downloaded again. */
export async function getNativeSource(sourceId: string): Promise<File | null> {
  try {
    const [source, sidecar] = await Promise.all([
      Filesystem.readFile({ path: blobPath(sourceId), directory: DIR }),
      Filesystem.readFile({ path: metaPath(sourceId), directory: DIR, encoding: Encoding.UTF8 }),
    ]);
    // SAFETY: Capacitor returns string data on native, where this store is the only writer.
    const [base64, metaJson] = [source.data as string, sidecar.data as string];
    const meta = Schema.decodeSync(SourceMeta)(metaJson);
    const blob = await base64ToBlob(base64, meta.type);
    return blob.size === meta.size ? new File([blob], meta.name, { type: meta.type }) : null;
  } catch {
    return null;
  }
}
