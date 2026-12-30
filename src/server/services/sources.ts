import { sha256Hex } from "../../shared/crypto.ts";
import type { Env } from "../env.ts";

/** Keeps a book under the hash of its bytes, so every club that adds it shares one copy. */
export async function storeSource(env: Env, bytes: ArrayBuffer): Promise<string> {
  const id = await sha256Hex(bytes);
  if (!(await env.BOOKS.head(id))) await env.BOOKS.put(id, bytes);
  return id;
}
