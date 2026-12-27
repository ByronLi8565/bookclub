import { Directory, Encoding, Filesystem } from "@capacitor/filesystem";
import { blobToBase64 } from "../files/blobData.ts";

// Native uses app-container storage plus metadata sidecars; WKWebView IndexedDB is evictable.
const DIR = Directory.Data;
const FOLDER = "books";

const blobPath = (sourceId: string): string => `${FOLDER}/${encodeURIComponent(sourceId)}`;
const metaPath = (sourceId: string): string => `${blobPath(sourceId)}.meta`;

interface SourceMeta {
  name: string;
  type: string;
  size: number;
}

async function base64ToBlob(base64: string, type: string): Promise<Blob> {
  const res = await fetch(`data:${type || "application/octet-stream"};base64,${base64}`);
  return res.blob();
}

export async function putNativeSource(sourceId: string, file: File): Promise<void> {
  const data = await blobToBase64(file);
  await Filesystem.writeFile({ path: blobPath(sourceId), data, directory: DIR, recursive: true });
  const meta: SourceMeta = { name: file.name, type: file.type, size: file.size };
  await Filesystem.writeFile({
    path: metaPath(sourceId),
    data: JSON.stringify(meta),
    directory: DIR,
    encoding: Encoding.UTF8,
  });
}

export async function getNativeSource(sourceId: string): Promise<File | null> {
  let base64: string;
  try {
    // SAFETY: Capacitor returns string data because no encoding is requested for this binary file.
    base64 = (await Filesystem.readFile({ path: blobPath(sourceId), directory: DIR }))
      .data as string;
  } catch {
    return null;
  }
  // SAFETY: metadata is always written with UTF-8 encoding by this store.
  const raw = (
    await Filesystem.readFile({ path: metaPath(sourceId), directory: DIR, encoding: Encoding.UTF8 })
  ).data as string;
  // SAFETY: only writeNativeSource creates this private metadata file using SourceMeta fields.
  const meta = JSON.parse(raw) as SourceMeta;
  const blob = await base64ToBlob(base64, meta.type);
  return new File([blob], meta.name, { type: meta.type });
}
