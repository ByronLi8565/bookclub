import { Effect, Option, Schema, Stream } from "effect";
import { Command, Subscription, type Update } from "foldkit";
import type { Html, HtmlBuilder } from "foldkit/html";
import { m } from "foldkit/message";
import { groupUrlName } from "../../shared/groupUrls.ts";
import { sourceById } from "../../shared/sources.ts";
import type { GroupSummary } from "../../shared/types/groups.ts";
import { StoredReadingPosition } from "../../shared/types/readingPositions.ts";
import { getRenderSnapshot } from "../logic/reader/renderSnapshot.ts";
import { isNewer, localPositions, syncPositions } from "../logic/settings/readingPositions.ts";
import { buttonView } from "./button.ts";
import { OpenedInvite } from "./invite.ts";
import { tagGuard } from "./messageGuard.ts";
import { clubHref } from "./routes.ts";

const PagePicture = Schema.Struct({
  dataUrl: Schema.String,
  page: Schema.optionalKey(Schema.Number),
  background: Schema.optionalKey(Schema.String),
});

export const HomeModel = Schema.Struct({
  /** Whose places these are. */
  userId: Schema.NullOr(Schema.String),
  places: Schema.Array(StoredReadingPosition),
  /** The club whose page the reader turned to, until when it is the last one read. */
  turnedTo: Schema.NullOr(Schema.String),
  /** By book, and null for a book this device has no picture of. */
  pictures: Schema.Record(Schema.String, Schema.NullOr(PagePicture)),
  awaitedPicture: Schema.NullOr(Schema.String),
});
export type HomeModel = typeof HomeModel.Type;

export const closedHome: HomeModel = {
  userId: null,
  places: [],
  turnedTo: null,
  pictures: {},
  awaitedPicture: null,
};

export const LoadedPlaces = m("LoadedPlaces", {
  userId: Schema.String,
  places: Schema.Array(StoredReadingPosition),
});
export const TurnedToClub = m("TurnedToClub", { groupId: Schema.String });
export const LoadedPagePicture = m("LoadedPagePicture", {
  sourceId: Schema.String,
  picture: Schema.NullOr(PagePicture),
});

const HomeMessage = Schema.Union([LoadedPlaces, TurnedToClub, LoadedPagePicture]);
export type HomeMessage = typeof HomeMessage.Type;
export const isHomeMessage = tagGuard(HomeMessage);

const LoadPlaces = Command.define("LoadPlaces", {
  args: { userId: Schema.String },
  messages: [LoadedPlaces],
  execute: ({ userId }) =>
    syncPositions(userId).pipe(Effect.map((places) => LoadedPlaces({ userId, places }))),
});

const LoadPagePicture = Command.define("LoadPagePicture", {
  args: { sourceId: Schema.String },
  messages: [LoadedPagePicture],
  execute: ({ sourceId }) =>
    Effect.promise(() => getRenderSnapshot(sourceId)).pipe(
      // Safari can leave IndexedDB pending; the title page stands in.
      Effect.timeoutOrElse({ duration: "500 millis", orElse: () => Effect.succeed(null) }),
      Effect.map((picture) => LoadedPagePicture({ sourceId, picture })),
    ),
});

type Fold = Update.Return<HomeModel, HomeMessage>;

export const updateHome = (model: HomeModel, message: HomeMessage): Fold => {
  switch (message._tag) {
    case "LoadedPlaces":
      return [message.userId === model.userId ? { ...model, places: message.places } : model, []];
    case "TurnedToClub":
      return [{ ...model, turnedTo: message.groupId }, []];
    case "LoadedPagePicture": {
      const { sourceId, picture } = message;
      return sourceId === model.awaitedPicture
        ? [
            {
              ...model,
              awaitedPicture: null,
              pictures: { ...model.pictures, [sourceId]: picture },
            },
            [],
          ]
        : [model, []];
    }
  }
};

const later = <Dated extends { updatedAt: string }>(a: Dated | null, b: Dated | null) =>
  b !== null && isNewer(b, a) ? b : a;

/** A club as the contents list it: the book last read in it, and the place in that book. */
const entryOf = (group: GroupSummary, places: HomeModel["places"]) => {
  const place = places
    .filter(
      ({ groupId, sourceId }) => groupId === group.groupId && group.sources.includes(sourceId),
    )
    .reduce<StoredReadingPosition | null>(later, null);
  const sourceId = place?.sourceId ?? group.sources[0];
  return {
    group,
    place,
    book: sourceId === undefined ? null : sourceById(group, sourceId),
    author: sourceId === undefined ? null : (group.sourceMeta[sourceId]?.author ?? null),
  };
};
type Entry = ReturnType<typeof entryOf>;

const openEntry = (entries: readonly Entry[], turnedTo: string | null): Entry | null =>
  entries.find(({ group }) => group.groupId === turnedTo) ??
  entries.reduce<Entry | null>((last, entry) => {
    if (last === null) return entry;
    if (entry.place === null) return last.book === null && entry.book !== null ? entry : last;
    return isNewer(entry.place, last.place) ? entry : last;
  }, null);

/** Runs after every update on home, so each visit asks for the places once and
 *  the page turned to is the only one whose picture is read. */
export const settleHome = (
  model: HomeModel,
  userId: string,
  groups: readonly GroupSummary[],
): Fold => {
  if (model.userId !== userId)
    return [{ ...closedHome, userId, places: localPositions(userId) }, [LoadPlaces({ userId })]];
  const place = openEntry(
    groups.map((group) => entryOf(group, model.places)),
    model.turnedTo,
  )?.place;
  return place?.kind !== "pdf" ||
    place.sourceId in model.pictures ||
    place.sourceId === model.awaitedPicture
    ? [model, []]
    : [
        { ...model, awaitedPicture: place.sourceId },
        [LoadPagePicture({ sourceId: place.sourceId })],
      ];
};

const clubUnder = (event: Event): HTMLElement | null =>
  event.target instanceof Element ? event.target.closest<HTMLElement>("[data-club]") : null;

const turnOn = <EventType extends Event>(
  type: string,
  turns: (event: EventType, club: HTMLElement) => boolean,
) =>
  Subscription.fromEventFilterMap<EventType, HomeMessage>({
    target: () => globalThis.document,
    type,
    options: { capture: true },
    toMessage: (event) => {
      const club = clubUnder(event);
      const groupId = club?.dataset.club;
      return club && groupId && turns(event, club)
        ? Option.some(TurnedToClub({ groupId }))
        : Option.none();
    },
  });

const isOpen = (club: HTMLElement): boolean => club.classList.contains("is-open");

const pageTurns = Stream.mergeAll(
  [
    turnOn<PointerEvent>(
      "pointerover",
      ({ pointerType }, club) => pointerType === "mouse" && !isOpen(club),
    ),
    turnOn<FocusEvent>(
      "focusin",
      ({ target }, club) =>
        target instanceof Element && target.matches(":focus-visible") && !isOpen(club),
    ),
    // Without a pointer that hovers, the first tap turns the page and the next follows the link.
    turnOn<MouseEvent>("click", (event, club) => {
      const turns =
        globalThis.matchMedia("(hover: none)").matches &&
        !isOpen(club) &&
        event.target instanceof Element &&
        event.target.closest("a") !== null;
      if (turns) event.preventDefault();
      return turns;
    }),
  ],
  { concurrency: "unbounded" },
);

export const makeHomeSubscriptions = <Model>(selectHome: (model: Model) => HomeModel) =>
  Subscription.make<Model, HomeMessage>()((entry) => ({
    pageTurns: entry(
      { open: Schema.Boolean },
      {
        modelToDependencies: (model) => ({ open: selectHome(model).userId !== null }),
        dependenciesToStream: ({ open }) => (open ? pageTurns : Stream.empty),
      },
    ),
  }));

/** Every page outside a book is a spread of the same open one. */
export const spreadView = <Message>(
  h: HtmlBuilder<Message>,
  topButtons: Html,
  left: readonly (Html | null)[],
  right: Html | null,
): Html =>
  h.div(
    [h.Class("home")],
    [
      topButtons,
      h.div(
        [h.Class("home-card")],
        [h.section([h.Class("home-leaf")], left), h.section([h.Class("home-page")], [right])],
      ),
    ],
  );

const placeLabel = (place: StoredReadingPosition): string =>
  place.kind === "pdf" ? `p. ${place.page}` : `${Math.round(place.percentage * 100)}%`;

const DAY_MS = 86_400_000;

const lastRead = ({ updatedAt }: StoredReadingPosition): string => {
  const midnight = (time: Date) => new Date(time).setHours(0, 0, 0, 0);
  const read = new Date(updatedAt);
  const days = Math.max(0, Math.round((midnight(new Date()) - midnight(read)) / DAY_MS));
  return days < 7
    ? new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(-days, "day")
    : read.toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

const entryHref = ({ group, place }: Entry): string => clubHref(group, place?.sourceId ?? null);

const bookTitle = ({ book }: Entry): string => book?.title || "Untitled book";

export const contentsView = <Message>(
  model: HomeModel,
  groups: readonly GroupSummary[],
  h: HtmlBuilder<Message | typeof OpenedInvite.Type>,
): Html => {
  const entries = groups.map((group) => entryOf(group, model.places));
  const open = openEntry(entries, model.turnedTo);
  return h.ul(
    [h.Class("home-contents")],
    entries.map((entry) => {
      const { group, place, book } = entry;
      return h.li(
        [
          h.Key(group.groupId),
          h.DataAttribute("club", group.groupId),
          ...(entry === open ? [h.Class("is-open")] : []),
        ],
        [
          h.a(
            [h.Href(entryHref(entry)), ...(entry === open ? [h.AriaCurrent("true")] : [])],
            [
              h.span([h.Class("home-contents-name truncate")], [group.displayName]),
              h.span([h.Class("home-contents-leader"), h.AriaHidden(true)], []),
              h.span([h.Class("home-contents-place")], [place === null ? "" : placeLabel(place)]),
              h.span(
                [h.Class("home-contents-book truncate")],
                [book === null ? "no book" : bookTitle(entry)],
              ),
            ],
          ),
          buttonView<Message | typeof OpenedInvite.Type>(
            h,
            {
              className: "login-link plain-button",
              ariaLabel: `Invite people to ${group.displayName}`,
              onClick: OpenedInvite({ groupRef: groupUrlName(group) }),
            },
            ["invite"],
          ),
        ],
      );
    }),
  );
};

const ribbonView = <Message>(place: StoredReadingPosition, h: HtmlBuilder<Message>): Html =>
  h.div(
    [h.Class("home-ribbon"), h.AriaHidden(true)],
    [
      h.svg(
        [h.ViewBox("0 0 42 116"), h.PreserveAspectRatio("none")],
        [
          h.path(
            [h.D("M1.5 1.5h39v112L21 98 1.5 113.5z"), h.VectorEffect("non-scaling-stroke")],
            [],
          ),
        ],
      ),
      place.kind === "pdf" ? h.span([], [String(place.page)]) : null,
    ],
  );

/** The page the reader stopped on in the club turned to. */
export const lastPageView = <Message>(
  model: HomeModel,
  groups: readonly GroupSummary[],
  background: string,
  h: HtmlBuilder<Message>,
): Html | null => {
  const entry = openEntry(
    groups.map((group) => entryOf(group, model.places)),
    model.turnedTo,
  );
  if (entry === null) return null;
  const { group, place, book, author } = entry;
  const title = bookTitle(entry);
  const kept = place?.kind === "pdf" ? model.pictures[place.sourceId] : null;
  // It is of the last page this device drew, by whoever was reading and in the theme of the time.
  const picture =
    kept && place?.kind === "pdf" && kept.page === place.page && kept.background === background
      ? kept
      : null;
  const page =
    kept === undefined || book === null
      ? h.div([h.Class("home-place-page")], [])
      : picture === null
        ? h.div(
            [h.Class("home-place-page title-page")],
            [
              author === null ? null : h.span([h.Class("title-page-author")], [author]),
              h.span(
                [h.Class("title-page-title"), h.Style({ "--letters": String(title.length) })],
                [title],
              ),
            ],
          )
        : h.img([h.Class("home-place-page"), h.Src(picture.dataUrl), h.Alt("")]);
  const [action, name] =
    book === null
      ? ["open", `Open ${group.displayName}`]
      : place === null
        ? ["start", `Start ${title}`]
        : ["continue", `Continue ${title}, ${placeLabel(place)}`];
  return h.a(
    [h.Key(group.groupId), h.Class("home-place"), h.Href(entryHref(entry)), h.AriaLabel(name)],
    [
      place === null ? null : ribbonView(place, h),
      page,
      h.div(
        [h.Class("page-foot")],
        [
          h.div(
            [h.Class("home-place-text")],
            [
              picture === null ? null : h.strong([h.Class("truncate")], [title]),
              place === null ? null : h.span([], [lastRead(place)]),
            ],
          ),
          h.span([h.Class("page-foot-action")], [`${action} \u2192`]),
        ],
      ),
    ],
  );
};
