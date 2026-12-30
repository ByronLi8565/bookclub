import { Effect, Option } from "effect";
import { Url } from "foldkit";
import { vi } from "vitest";
import { init } from "../../client/foldkit/application.ts";
import type { GroupSummary } from "../../shared/types/groups.ts";

export const reader = { id: "reader-1", email: "reader@example.com", name: "Reader" };

export const initial = init();

/** A club holding one book of each named kind. */
export const clubWith = (
  sources: Record<string, "pdf" | "epub">,
  overrides: Partial<GroupSummary> = {},
): GroupSummary => ({
  groupId: "group-1",
  slug: "club",
  publicId: "alpha",
  displayName: "Club",
  ownerId: reader.id,
  sources: Object.keys(sources),
  bookTitles: {},
  sourceMeta: Object.fromEntries(
    Object.entries(sources).map(([sourceId, kind]) => [
      sourceId,
      {
        kind,
        contentType: kind === "pdf" ? "application/pdf" : "application/epub+zip",
        size: 1,
        addedBy: reader.id,
      },
    ]),
  ),
  memberCount: 1,
  ...overrides,
});

export const urlOf = (href: string): Url.Url => {
  const url = Url.fromString(`http://localhost${href}`);
  if (Option.isNone(url)) throw new Error(`unparseable: ${href}`);
  return url.value;
};

export const commandNames = (commands: readonly { readonly name: string }[]) =>
  commands.map(({ name }) => name);

export const run = <A, E>(command: { readonly effect: Effect.Effect<A, E> }) =>
  Effect.runPromise(command.effect);

/** The generated client resolves `fetch` once and holds it, so one stub that
 *  delegates to a swappable answer is what lets each test choose one. */
let respond: (path: string) => Promise<Response>;
vi.stubGlobal("fetch", (url: string | URL) => respond(new URL(url, "http://localhost").pathname));

export const respondWith = (answer: (path: string) => Promise<Response>): void => {
  respond = answer;
};

export const answers = (status: number, body: unknown): void =>
  respondWith(() =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    ),
  );

/** The server never answers: no response is produced at all, so nothing about
 *  it can be believed and the cache is all there is. */
export const unreachable = (): void =>
  respondWith(() => Promise.reject(new TypeError("Failed to fetch")));
unreachable();
