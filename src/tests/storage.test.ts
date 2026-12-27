// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  readLocal,
  readLocalText,
  readVersionedLocal,
  removeLocal,
  writeLocal,
  writeLocalText,
} from "../client/logic/storage.ts";

const quotaExceeded = () => {
  throw new DOMException("full", "QuotaExceededError");
};

describe("device storage that refuses writes", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  it("keeps the refused value for this visit, without losing what was stored", () => {
    writeLocal("place", { page: 1 });
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(quotaExceeded);

    expect(writeLocal("place", { page: 2 })).toBe(false);
    expect(readLocal("place")).toEqual({ page: 2 });
    expect(localStorage.getItem("place")).toBe(`{"page":1}`);

    setItem.mockRestore();
    expect(writeLocal("place", { page: 3 })).toBe(true);
    expect(readLocal("place")).toEqual({ page: 3 });
    expect(localStorage.getItem("place")).toBe(`{"page":3}`);
    removeLocal("place");
  });

  it("forgets a refused value when it is removed", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(quotaExceeded);
    writeLocalText("book", "source-1");
    expect(readLocalText("book")).toBe("source-1");
    removeLocal("book");
    expect(readLocalText("book")).toBeNull();
  });

  it("keeps the legacy copy until its replacement has been written", () => {
    localStorage.setItem("old", `{"page":7}`);
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(quotaExceeded);
    expect(readVersionedLocal("new", "old")).toEqual({ page: 7 });
    expect(localStorage.getItem("old")).toBe(`{"page":7}`);
    removeLocal("new");

    setItem.mockRestore();
    expect(readVersionedLocal("new", "old")).toEqual({ page: 7 });
    expect(localStorage.getItem("new")).toBe(`{"page":7}`);
    expect(localStorage.getItem("old")).toBeNull();
  });

  it("reads as empty when the browser blocks storage altogether", () => {
    const blocked = () => {
      throw new DOMException("blocked", "SecurityError");
    };
    vi.spyOn(globalThis, "localStorage", "get").mockImplementation(blocked);

    expect(readLocal("prefs")).toBeNull();
    expect(readVersionedLocal("prefs:v1", "prefs")).toBeNull();
    expect(() => removeLocal("prefs")).not.toThrow();
  });
});
