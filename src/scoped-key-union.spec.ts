import * as fc from "fast-check";
import * as Y from "yjs";
import { patchSharedTypeScoped } from "./patching";

/**
 * A scoped flush visits the union of the previous and next keys at every
 * level it descends. It must do so without building a Set (or any copy) as
 * wide as the record, and in the order of the Set union it replaced, because
 * that order is the order of the doc writes.
 */

type Leaf = number | string | null;

const CLIENT_ID = 7;

const makeDoc = (items: Record<string, unknown>): Y.Doc => {
  const doc = new Y.Doc();

  doc.clientID = CLIENT_ID;
  doc.transact(() => {
    const map = new Y.Map<unknown>();

    doc.getMap("root").set("items", map);
    for (const [key, value] of Object.entries(items)) {
      map.set(key, value);
    }
  });

  return doc;
};

const flush = (doc: Y.Doc, prev: unknown, next: unknown): void => {
  doc.transact(() => {
    patchSharedTypeScoped(doc.getMap("root"), next, prev, { disableYText: true });
  });
};

/** Runs `action` and returns the most entries any one Set held or was given. */
const widestSetDuring = (action: () => void): number => {
  const OriginalSet = globalThis.Set;
  let widest = 0;

  class CountingSet<T> extends OriginalSet<T> {
    public override add(value: T): this {
      super.add(value);
      widest = Math.max(widest, this.size);

      return this;
    }
  }

  globalThis.Set = CountingSet as unknown as SetConstructor;
  try {
    action();
  } finally {
    globalThis.Set = OriginalSet;
  }

  return widest;
};

describe("scoped flush key union", () => {
  const wide: Record<string, number> = {};

  for (let index = 0; index < 1000; index = index + 1) {
    wide[`k${index}`] = index;
  }

  it("builds no Set proportional to the record's width", () => {
    const doc = makeDoc(wide);
    const next = { ...wide, "k500": -1, "added": 1 };

    expect(widestSetDuring(() => flush(doc, { "items": wide }, { "items": next }))).toBeLessThan(10);
    expect(doc.getMap("root").toJSON()).toEqual({ "items": next });

    // The same holds for the top-level keys.
    const topDoc = new Y.Doc();

    expect(widestSetDuring(() => flush(topDoc, wide, { ...wide, "k500": -1 }))).toBeLessThan(10);
    expect(topDoc.getMap("root").toJSON()).toEqual({ "k500": -1 });
  });

  it("reads each unchanged sibling once per side", () => {
    let presenceChecks = 0;
    const doc = makeDoc(wide);
    const next = { ...wide, "k500": -1 };
    const hasOwn = Object.hasOwn;
    const spy = jest.spyOn(Object, "hasOwn").mockImplementation((target, key) => {
      presenceChecks = presenceChecks + 1;

      return hasOwn(target, key);
    });

    try {
      flush(doc, { "items": wide }, { "items": next });
    } finally {
      spy.mockRestore();
    }

    expect(presenceChecks).toBeLessThan(1000 * 2 + 50);
  });

  it("still sees an own undefined value appear and disappear", () => {
    const doc = makeDoc({ "a": 1 });
    const map = doc.getMap("root").get("items") as Y.Map<unknown>;

    flush(doc, { "items": { "a": 1 } }, { "items": { "a": 1, "b": undefined } });
    expect(map.has("b")).toBe(true);
    flush(doc, { "items": { "a": 1, "b": undefined } }, { "items": { "a": 1 } });
    expect(map.has("b")).toBe(false);
  });

  it("writes the same bytes as a Set-union walk, for any key order", () => {
    const leaf: fc.Arbitrary<Leaf> = fc.oneof(fc.integer({ "min": 0, "max": 3 }), fc.constantFrom("x", "y"), fc.constant(null));
    const entries = fc.uniqueArray(
      fc.tuple(fc.constantFrom("a", "b", "c", "d", "e", "f", "10", "2", "toString"), leaf),
      { "selector": ([key]) => key }
    );

    fc.assert(fc.property(entries, entries, (prevEntries, nextEntries) => {
      const prev = Object.fromEntries(prevEntries);
      const next = Object.fromEntries(nextEntries);
      const actual = makeDoc(prev);
      const expected = makeDoc(prev);

      flush(actual, { "items": prev }, { "items": next });
      expected.transact(() => {
        const map = expected.getMap("root").get("items") as Y.Map<unknown>;

        for (const key of new Set([...Object.keys(prev), ...Object.keys(next)])) {
          if (!Object.hasOwn(next, key)) {
            map.delete(key);
          } else if (!Object.hasOwn(prev, key) || prev[key] !== next[key]) {
            map.set(key, next[key]);
          }
        }
      });

      expect(Y.encodeStateAsUpdate(actual)).toEqual(Y.encodeStateAsUpdate(expected));
    }));
  });
});
