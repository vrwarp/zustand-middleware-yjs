import * as fc from "fast-check";
import * as yjs from "yjs";
import { getChanges, isDeepEqualForDiff } from "./diff";
import { computeInboundStateForPaths, patchState } from "./patching";

/*
 * The inbound state appliers run on the main thread for every remote change.
 * These tests pin that they rebuild an array or a record in one pass, that
 * an unequal pair stops at its first difference, and that a bulk batch does
 * not pay per key for its parent's path.
 */

const leaf = fc.constantFrom<unknown>(null, 0, 1, "a", "b", true);
const element = fc.oneof(leaf, fc.record({ "id": fc.integer({ "min": 0, "max": 3 }), "v": leaf }), fc.array(leaf, { "maxLength": 3 }));
const elements = fc.array(element, { "maxLength": 14 });

/** A deep copy in the form a Y.Array stores: functions dropped, holes and undefined as null. */
const toStored = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return Array.from(value, (item: unknown) => item ?? null)
      .filter((item) => typeof item !== "function")
      .map((item) => toStored(item));
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toStored(item)]));
  }

  return value;
};

/** Records every index an array is read at. */
const countReads = (source: unknown[]): { array: unknown[]; reads: () => number } => {
  let reads = 0;
  const array = new Proxy(source, {
    get: (target, property, receiver) => {
      if (typeof property === "string" && /^\d+$/u.test(property)) {
        reads = reads + 1;
      }

      return Reflect.get(target, property, receiver) as unknown;
    },
  });

  return { array, "reads": () => reads };
};

describe("inbound array applier", () => {
  it("patches any array into the target, keeping unchanged elements", () => {
    fc.assert(fc.property(elements, elements, (before, after) => {
      const snapshot = JSON.stringify(before);

      expect(patchState(before, toStored(after))).toEqual(after);
      expect(JSON.stringify(before)).toBe(snapshot);
    }), { "numRuns": 1_000 });
  });

  it("patches element edits that ride with inserts and deletes", () => {
    const before = [{ "id": 1, "v": "a" }, { "id": 2, "v": "b" }, { "id": 3, "v": "c" }, { "id": 4, "v": "d" }];
    const after = [{ "id": 0, "v": "new" }, { "id": 1, "v": "a" }, { "id": 3, "v": "c" }, { "id": 4, "v": "edited" }];
    const patched = patchState(before, after);

    expect(patched).toEqual(after);
    expect(patched[1]).toBe(before[0]);
    expect(patched[2]).toBe(before[2]);
  });

  it("moves each element once however many are inserted at the head", () => {
    const splice = jest.spyOn(Array.prototype, "splice");

    try {
      const before = Array.from({ "length": 2_000 }, (_, index) => index);
      const after = [...Array.from({ "length": 500 }, (_, index) => -1 - index), ...before];

      expect(patchState(before, after)).toEqual(after);
      expect(patchState(after, before)).toEqual(before);
      expect(splice).not.toHaveBeenCalled();
    } finally {
      splice.mockRestore();
    }
  });
});

describe("inbound record applier", () => {
  it("enumerates a wide record a fixed number of times for one removed key", () => {
    const before = Object.fromEntries(Array.from({ "length": 300 }, (_, index) => [`k${index}`, index]));
    const { "k7": _removed, ...after } = before;
    const entries = jest.spyOn(Object, "entries");
    const fromEntries = jest.spyOn(Object, "fromEntries");

    try {
      const patched = patchState<Record<string, unknown>>(before, after);

      expect(Object.keys(patched)).toEqual(Object.keys(after));
      expect(entries).not.toHaveBeenCalled();
      expect(fromEntries).not.toHaveBeenCalled();
    } finally {
      entries.mockRestore();
      fromEntries.mockRestore();
    }
  });
});

describe("early-exit equality", () => {
  it("agrees with an empty change list", () => {
    const sparse = fc.constantFrom<unknown[]>([undefined, 1], Array.from({ "length": 2 }), [() => 1, 1], [Number.NaN, -0]);
    const value = fc.oneof(elements, sparse, fc.dictionary(fc.constantFrom("a", "b", "toString"), element));

    fc.assert(fc.property(value, value, (left, right) => {
      fc.pre(left !== right);

      const isSameKind = Array.isArray(left) === Array.isArray(right);
      const stored = toStored(left) as unknown[];

      expect(isDeepEqualForDiff(left, right)).toBe(isSameKind && getChanges(left, right).length === 0);
      expect(isDeepEqualForDiff(left, stored)).toBe(getChanges(left, stored).length === 0);
      expect(isDeepEqualForDiff(stored, left)).toBe(true);
    }), { "numRuns": 1_000 });
  });

  it("stops at the first difference", () => {
    const left = countReads(Array.from({ "length": 1_000 }, (_, index) => index));
    const right = Array.from({ "length": 1_000 }, (_, index) => index === 3 ? -1 : index);

    expect(isDeepEqualForDiff(left.array, right)).toBe(false);
    expect(left.reads()).toBeLessThanOrEqual(5);
  });
});

describe("bulk inbound key paths", () => {
  it("names the shared parent once, not once per changed key", () => {
    const doc = new yjs.Doc();
    const map = doc.getMap("map");
    const books = new yjs.Map<unknown>();
    const keys = Array.from({ "length": 200 }, (_, index) => `book${index}`);

    map.set("books", books);
    for (const key of keys) {
      books.set(key, 1);
    }

    const stringify = jest.spyOn(JSON, "stringify");

    try {
      const next = computeInboundStateForPaths({ "books": {} }, map, [], {
        "keyPaths": keys.map((key) => ["books", key]),
      });

      expect(next).toEqual({ "books": books.toJSON() });
      expect(stringify).toHaveBeenCalledTimes(1);
    } finally {
      stringify.mockRestore();
    }
  });
});
