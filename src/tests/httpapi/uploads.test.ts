import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { bookclubHttpFallback } from "../../server/http/live.ts";
import { REGISTRY_ID } from "../../server/state/registryId.ts";
import {
  MAX_ARCHIVE_UPLOAD_BYTES,
  MAX_BOOK_UPLOAD_BYTES,
  MAX_IMAGE_UPLOAD_BYTES,
  UPLOAD_FILE_FIELD,
} from "../../shared/http/uploads.ts";
import { reader, sendSigned, workerEnv } from "../fixtures/worker.ts";

const agents = vi.hoisted(() => new Map<string, object>());
// The `agents` SDK is imported directly by every handler; workerSeam.test.ts says why it is replaced.
// oxlint-disable-next-line anti-slop/no-module-mocking
vi.mock("agents", () => ({
  getAgentByName: (_namespace: DurableObjectNamespace, name: string) => agents.get(name),
}));

const groupId = "01J00000000000000000000000";

/** Every object the Worker wrote, by the size and sum of the bytes that reached the bucket. */
const stored: { size: number; sum: number }[] = [];
const sumOf = (bytes: Uint8Array): number => bytes.reduce((total, byte) => total + byte, 0);
const bucket = {
  head: () => Promise.resolve(null),
  list: () => Promise.resolve({ objects: [], truncated: false }),
  put: (_key: string, value: ArrayBuffer) => {
    stored.push({ size: value.byteLength, sum: sumOf(new Uint8Array(value)) });
    return Promise.resolve({});
  },
};
const env = Object.assign(workerEnv(), { IMAGES: bucket, BOOKS: bucket });
agents.set(reader.email, { setAvatarImageId: () => reader });
agents.set(REGISTRY_ID, { resolvePublicId: () => groupId });
agents.set(groupId, { dataAccess: () => ({ ok: true, role: "owner", summary: { groupId } }) });

afterEach(() => {
  stored.length = 0;
});
afterAll(bookclubHttpFallback.dispose);

const BOUNDARY = "----WebKitFormBoundaryABCDEFGHIJKLMNOP";
const NETWORK_CHUNK = 64 * 1024;

/** A browser's multipart body, handed over in chunks of `chunkSize` the way a network delivers it. */
const uploadBody = (
  fileSize: number,
  contentType: string,
  chunkSize: number,
  sentBytes = Infinity,
): ReadableStream<Uint8Array> => {
  const encoder = new TextEncoder();
  const head = encoder.encode(
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${UPLOAD_FILE_FIELD}"; filename="upload"\r\nContent-Type: ${contentType}\r\n\r\n`,
  );
  const tail = encoder.encode(`\r\n--${BOUNDARY}--\r\n`);
  const body = new Uint8Array(head.length + fileSize + tail.length).fill(7);
  body.set(head);
  body.set(tail, head.length + fileSize);
  const end = Math.min(body.length, sentBytes);
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= end) return controller.close();
      controller.enqueue(body.subarray(offset, Math.min(offset + chunkSize, end)));
      offset += chunkSize;
    },
  });
};

const upload = (method: string, path: string, body: ReadableStream): Promise<Response> =>
  sendSigned(env, path, {
    method,
    body,
    duplex: "half",
    headers: { "content-type": `multipart/form-data; boundary=${BOUNDARY}` },
  });

const expectTooLarge = async (response: Response): Promise<void> => {
  expect(response.status).toBe(413);
  await expect(response.json()).resolves.toEqual({ _tag: "TooLarge", error: "too_large" });
  expect(stored, "nothing of a refused file is kept").toEqual([]);
};

const imageRoutes = [
  ["an avatar", "PUT", "/me/avatar"],
  ["a club image", "POST", "/groups/club-abc123/images"],
] as const;

describe.each(imageRoutes)("uploading %s", (_, method, path) => {
  it.each([4 * 1024, NETWORK_CHUNK, Infinity])(
    "stores a file exactly at the limit whole, in chunks of %d bytes",
    async (chunkSize) => {
      const response = await upload(
        method,
        path,
        uploadBody(MAX_IMAGE_UPLOAD_BYTES, "image/png", chunkSize),
      );
      expect(response.status).toBe(201);
      await expect(response.json()).resolves.toMatchObject({ size: MAX_IMAGE_UPLOAD_BYTES });
      expect(stored).toEqual([{ size: MAX_IMAGE_UPLOAD_BYTES, sum: MAX_IMAGE_UPLOAD_BYTES * 7 }]);
    },
  );

  it.each([
    [1, NETWORK_CHUNK],
    [1, Infinity],
    [3 * MAX_IMAGE_UPLOAD_BYTES, 4 * 1024],
    [3 * MAX_IMAGE_UPLOAD_BYTES, NETWORK_CHUNK],
    [3 * MAX_IMAGE_UPLOAD_BYTES, Infinity],
  ])("refuses a file %d bytes over the limit in chunks of %d", async (excess, chunkSize) => {
    await expectTooLarge(
      await upload(
        method,
        path,
        uploadBody(MAX_IMAGE_UPLOAD_BYTES + excess, "image/png", chunkSize),
      ),
    );
  });
});

it("refuses an upload whose body stops short of its end", async () => {
  const response = await upload(
    "PUT",
    "/me/avatar",
    uploadBody(1_000_000, "image/png", NETWORK_CHUNK, 500_000),
  );
  expect(response.status).toBe(400);
  expect(stored).toEqual([]);
});

it.each([
  ["book", MAX_BOOK_UPLOAD_BYTES, "application/pdf"],
  ["backup", MAX_ARCHIVE_UPLOAD_BYTES, "application/zip"],
] as const)(
  "refuses a %s over its limit",
  async (route, limit, contentType) => {
    const body = uploadBody(limit + 1024 * 1024, contentType, 1024 * 1024);
    await expectTooLarge(await upload("PUT", `/groups/club-abc123/${route}`, body));
  },
  30_000,
);
