import type { GroupImage } from "../../shared/http/groups.ts";
import type { Env } from "../env.ts";
import { listObjects } from "./r2.ts";

type GroupImageObject = Omit<typeof GroupImage.Type, "uploaderName">;

export function imageKey(groupId: string, imageId: string): string {
  return `${groupId}/${imageId}`;
}

/** Avatars share the images bucket under a per-account scope instead of a Group's. */
export function avatarScope(userId: string): string {
  return `avatars/${userId}`;
}

export function getImage(env: Env, groupId: string, imageId: string): Promise<R2ObjectBody | null> {
  return env.IMAGES.get(imageKey(groupId, imageId));
}

export async function deleteImages(env: Env, groupId: string, imageIds: string[]): Promise<void> {
  const keys = imageIds.map((imageId) => imageKey(groupId, imageId));
  const batches = Array.from({ length: Math.ceil(keys.length / 1000) }, (_, index) =>
    keys.slice(index * 1000, (index + 1) * 1000),
  );
  await Promise.all(batches.map((batch) => env.IMAGES.delete(batch)));
}

export function putImage(
  env: Env,
  groupId: string,
  imageId: string,
  bytes: ArrayBuffer | Uint8Array,
  contentType: string,
  uploadedBy: string | null,
): Promise<R2Object> {
  const customMetadata = { groupId, size: String(bytes.byteLength) };
  if (uploadedBy) Object.assign(customMetadata, { uploadedBy });
  return env.IMAGES.put(imageKey(groupId, imageId), bytes, {
    httpMetadata: { contentType },
    customMetadata,
  });
}

export async function listImages(env: Env, groupId: string): Promise<GroupImageObject[]> {
  const prefix = `${groupId}/`;
  const objects = await listObjects(env.IMAGES, {
    prefix,
    include: ["httpMetadata", "customMetadata"],
  });
  const images = objects.map((object) => ({
    id: object.key.slice(prefix.length),
    size: object.size,
    contentType: object.httpMetadata?.contentType ?? "application/octet-stream",
    uploadedAt: object.uploaded.toISOString(),
    uploadedBy: object.customMetadata?.uploadedBy ?? null,
  }));
  return images.toSorted((a, b) => a.uploadedAt.localeCompare(b.uploadedAt));
}

export async function deleteImagesForScope(env: Env, scope: string): Promise<void> {
  const images = await listImages(env, scope);
  await deleteImages(
    env,
    scope,
    images.map((image) => image.id),
  );
}
