import { pipe, Schema } from "effect";
import { Route } from "foldkit";
import type { Url } from "foldkit/url";
import { groupUrlName } from "../../shared/groupUrls.ts";
import type { GroupSummary } from "../../shared/types/groups.ts";

export const Home = Route.r("Home");
export const Club = Route.r("Club", {
  groupRef: Schema.String,
  invite: Schema.optionalKey(Schema.String),
  book: Schema.optionalKey(Schema.String),
});

export const AppRoute = Schema.Union([Home, Club]);
export type AppRoute = typeof AppRoute.Type;

const homeRouter = pipe(Route.root, Route.mapTo(Home));

const clubRouter = pipe(
  Route.literal("clubs"),
  Route.slash(Route.string("groupRef")),
  Route.query(
    Schema.Struct({
      invite: Schema.optionalKey(Schema.String),
      book: Schema.optionalKey(Schema.String),
    }),
  ),
  Route.mapTo(Club),
);

export const routeOf: (url: Url) => AppRoute = Route.parseUrlWithFallback(
  Route.oneOf(homeRouter, clubRouter),
  { make: (_notFound: { path: string }) => Home() },
);

export const hrefFor = (route: AppRoute): string =>
  route._tag === "Home"
    ? homeRouter()
    : clubRouter(
        route.book === undefined
          ? { groupRef: route.groupRef }
          : { groupRef: route.groupRef, book: route.book },
      );

export const clubHref = (group: GroupSummary, book: string | null = null): string => {
  const groupRef = groupUrlName(group);
  return hrefFor(Club(book === null ? { groupRef } : { groupRef, book }));
};
