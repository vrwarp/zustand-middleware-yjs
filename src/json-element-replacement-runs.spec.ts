/*
 * Perf regression: replaced array elements must be written as runs.
 *
 * A changed `jsonElementKeys` element reaches the Y.Array applier as a
 * `pending` change, and so does a string stored in the other mapping
 * (primitive vs Y.Text) or a plain JSON element that becomes a Y.Map. Each
 * used to be its own delete(i) + insert(i, [element]). Single-clock content
 * gets consecutive clocks in one transaction, so each insert's findMarker
 * walked left across the run written so far: k changed records cost ~k²/2
 * item visits (see yarray-insert-runs.spec.ts, which covers inserts and
 * updates).
 *
 * Pinned by Y.Array call counts and `Item#deleted` reads, never wall-clock,
 * plus a property requiring byte-identical doc state against an element-wise
 * reference.
 */
import * as fc from "fast-check";
import * as yjs from "yjs";
import { getChanges } from "./diff";
import { arrayToYArray, objectToYMap, toJsonElement } from "./mapping";
import { patchSharedType } from "./patching";
import { changeType } from "./types";

const options = { "disableYText": true, "jsonElementKeys": ["list"] };

interface Row {
  id: number;
  read: boolean;
}

const makeRows = (count: number): Row[] =>
  Array.from({ "length": count }, (unused, id) => ({ id, "read": false }));

const markRead = (rows: Row[]): Row[] => rows.map((row) => ({ ...row, "read": true }));

const makeDoc = (elements: unknown[]) => {
  const doc = new yjs.Doc();

  doc.clientID = 1;

  const map = doc.getMap("root");
  const list = new yjs.Array<unknown>();

  list.insert(0, elements);
  map.set("list", list);

  return { doc, list, map };
};

/** Counts reads of `Item#deleted`: one per item a Yjs list walk steps over. */
const countItemVisits = (run: () => void): number => {
  const proto = yjs.Item.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, "deleted");

  if (descriptor?.get === undefined) {
    throw new Error("yjs Item#deleted is no longer a prototype getter; update this probe");
  }

  const originalGet = descriptor.get;
  let visits = 0;

  Object.defineProperty(proto, "deleted", {
    ...descriptor,
    get(this: yjs.Item) {
      visits = visits + 1;

      return originalGet.call(this) as boolean;
    },
  });

  try {
    run();
  } finally {
    Object.defineProperty(proto, "deleted", descriptor);
  }

  return visits;
};

/** Patches `stored` to `next` in one transaction, recording the array calls. */
const measure = (stored: unknown[], next: unknown[], patchOptions: Parameters<typeof patchSharedType>[2] = options) => {
  const { doc, list, map } = makeDoc(stored);
  const insertSpy = jest.spyOn(list, "insert");
  const deleteSpy = jest.spyOn(list, "delete");
  const visits = countItemVisits(() => {
    doc.transact(() => { patchSharedType(map, { "list": next }, patchOptions); });
  });

  expect(list.toJSON()).toEqual(next);

  return {
    "deletes": deleteSpy.mock.calls.map(([index, length]) => [index, length]),
    "inserts": insertSpy.mock.calls.map(([index, values]) => [index, values.length]),
    list,
    visits,
  };
};

describe("replaced array elements are applied as runs", () => {
  it("rewrites k contiguous changed records with one delete and one insert", () => {
    const rows = makeRows(200);
    const { deletes, inserts } = measure(rows, markRead(rows));

    expect(deletes).toEqual([[0, 200]]);
    expect(inserts).toEqual([[0, 200]]);
  });

  it("visits a linear number of items", () => {
    const visitsFor = (count: number): number => {
      const rows = makeRows(count);

      return measure(rows, markRead(rows)).visits;
    };

    // 4x the records: ~16x when each is written on its own, <= ~4x as a run.
    expect(visitsFor(1_000) / visitsFor(250)).toBeLessThan(8);
  });

  it("does not rewrite an unchanged element inside a changed block", () => {
    const rows = makeRows(7);
    const next: unknown[] = markRead(rows);

    // Pending only because of a function the doc never stores.
    next[3] = { ...rows[3], "action": () => undefined };

    const { doc, list, map } = makeDoc(rows);
    const kept = list.get(3);
    const insertSpy = jest.spyOn(list, "insert");
    const deleteSpy = jest.spyOn(list, "delete");

    doc.transact(() => { patchSharedType(map, { "list": next }, options); });

    expect(deleteSpy.mock.calls).toEqual([[0, 3], [4, 3]]);
    // Short of the tail the new run goes in behind the old one, at the tail in its place.
    expect(insertSpy.mock.calls.map(([index, values]) => [index, values.length])).toEqual([[3, 3], [4, 3]]);
    expect(list.get(3)).toBe(kept);
    expect(list.toJSON()).toEqual(next.map(toJsonElement));
  });

  it("batches the string -> Y.Text mapping repair", () => {
    const { deletes, inserts, list } = measure(["a", "b", "c"], ["ax", "bx", "cx"], {});

    expect(deletes).toEqual([[0, 3]]);
    expect(inserts).toEqual([[0, 3]]);
    expect(list.toArray().every((element) => element instanceof yjs.Text)).toBe(true);
  });

  it("batches plain JSON elements that become Y.Maps", () => {
    const rows = makeRows(3);
    const { deletes, inserts, list } = measure(rows, markRead(rows), { "disableYText": true });

    expect(deletes).toEqual([[0, 3]]);
    expect(inserts).toEqual([[0, 3]]);
    expect(list.toArray().every((element) => element instanceof yjs.Map)).toBe(true);
  });

  /** One Yjs call per change, in list order: the applier before runs. */
  const applyElementWise = (list: yjs.Array<unknown>, next: unknown[], isJson: boolean): void => {
    const toStored = (value: unknown): unknown => {
      if (typeof value !== "object" || value === null) {
        return value;
      }
      if (isJson) {
        return toJsonElement(value);
      }

      return Array.isArray(value)
        ? arrayToYArray(value, options)
        : objectToYMap(value as Record<string, unknown>, options);
    };

    for (const [type, property, value] of getChanges(list.toJSON() as unknown[], next)) {
      const index = property as number;

      if (type === changeType.insert) {
        list.insert(index, [toStored(value)]);
      } else if (type === changeType.update) {
        list.delete(index);
        list.insert(index, [toStored(value)]);
      } else if (type === changeType.delete) {
        list.delete(Math.min(index, list.length - 1));
      } else if (type === changeType.pending) {
        const existing = list.get(index);

        if (!isJson && existing instanceof yjs.AbstractType) {
          patchSharedType(existing as yjs.Map<unknown>, next[index], options);
        } else {
          list.delete(index);
          list.insert(index, [toStored(next[index])]);
        }
      }
    }
  };

  // Plain prototypes only: Yjs refuses null-prototype objects as content.
  const record = fc.record(
    { "id": fc.integer({ "min": 0, "max": 4 }), "n": fc.integer({ "min": 0, "max": 2 }) },
    { "noNullPrototype": true }
  );
  const element = fc.oneof(
    { "arbitrary": record, "weight": 4 },
    fc.integer({ "min": 0, "max": 3 }),
    fc.constantFrom("a", "b"),
    fc.array(fc.integer({ "min": 0, "max": 2 }), { "maxLength": 2 })
  );
  // `true` stores the element as a shared type (written before the option).
  const stored = fc.array(fc.tuple(element, fc.boolean()), { "maxLength": 15 });
  const states = fc.array(fc.array(element, { "maxLength": 15 }), { "minLength": 1, "maxLength": 5 });

  it.each([["JSON elements", true], ["mapped elements", false]])(
    "%s: writes what element-wise application writes (property)",
    (unusedLabel, isJson) => {
      const patchOptions = isJson ? options : { "disableYText": true };

      fc.assert(fc.property(stored, states, (initial, sequence) => {
        const makeInitial = () => makeDoc(initial.map(([value, isShared]) => {
          if (!isShared || typeof value !== "object") {
            return value;
          }

          return Array.isArray(value) ? arrayToYArray(value, patchOptions) : objectToYMap(value, patchOptions);
        }));
        const runs = makeInitial();
        const reference = makeInitial();

        for (const next of sequence) {
          runs.doc.transact(() => { patchSharedType(runs.map, { "list": next }, patchOptions); });
          reference.doc.transact(() => { applyElementWise(reference.list, next, isJson); });

          expect(runs.list.toJSON()).toEqual(next);
          if (isJson) {
            /*
             * Rewritten primitives of a jsonElementKeys array are inserted
             * before the old ones are deleted, so their tombstones merge (see
             * json-element-tombstones.spec.ts). That order differs from the
             * reference's, and so do the bytes; the amount written may not.
             */
            expect(yjs.getState(runs.doc.store, runs.doc.clientID))
              .toBe(yjs.getState(reference.doc.store, reference.doc.clientID));
          } else {
            expect(yjs.encodeStateAsUpdate(runs.doc)).toEqual(yjs.encodeStateAsUpdate(reference.doc));
          }
        }
      }), { "numRuns": 300 });
    }
  );
});
