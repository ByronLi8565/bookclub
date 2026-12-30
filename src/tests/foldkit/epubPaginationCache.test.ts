// @vitest-environment jsdom

import { expect, it } from "vitest";
import {
  getCachedEpubPagination,
  putCachedEpubPagination,
} from "../../client/logic/reader/epubPaginationCache.ts";

it("keeps the page counts of the twelve books counted last", () => {
  const counted = (total: number) => ({
    total,
    divisor: 2,
    offsetByIndex: new Map([
      [0, 0],
      [3, 12],
    ]),
  });
  for (let book = 1; book <= 13; book++) putCachedEpubPagination(`book-${book}`, counted(book));

  expect(getCachedEpubPagination("book-1")).toBeNull();
  expect(getCachedEpubPagination("book-2")).toEqual(counted(2));
  expect(getCachedEpubPagination("book-13")).toEqual(counted(13));
});
