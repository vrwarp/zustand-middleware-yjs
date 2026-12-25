/*
 * Regression: a block splice of more than the array lookahead's ten elements
 * must stay a splice when the old side is a fresh toJSON() snapshot, which
 * shares no element identity with the new state (default-mode flushes, nested
 * arrays, inbound patches). It used to rewrite every element after the splice:
 * dropping the first 200 of 500 records created hundreds of Yjs items and
 * tombstones, and an inbound one replaced every surviving state element.
 */
import * as fc from "fast-check";
import * as Y from "yjs";
import { createStore } from "zustand/vanilla";
import yjs, { getYjsStoreHandle } from ".";
import { getChanges } from "./diff";
import { patchSharedType, patchState } from "./patching";
import { type Change, changeType } from "./types";

interface Item { id: number; tags: string[]; title: string }
interface ListState { items: Item[] }

const makeItem = (id: number): Item => ({ id, "tags": [`t${id}`], "title": `item ${id}` });
const makeItems = (count: number, start = 0): Item[] =>
  Array.from({ "length": count }, (_, i) => makeItem(start + i));
const snapshot = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const countTypes = (changes: Change[]): { deletes: number; inserts: number; others: number } => ({
  "deletes": changes.filter(([type]) => type === changeType.delete).length,
  "inserts": changes.filter(([type]) => type === changeType.insert).length,
  "others": changes.filter(([type]) => type !== changeType.delete && type !== changeType.insert).length
});

describe("array block splices without shared identities", () => {
  const items = makeItems(500);

  it.each<[string, Item[], { deletes: number; inserts: number; others: number }]>([
    ["head trim", items.slice(200), { "deletes": 200, "inserts": 0, "others": 0 }],
    ["middle removal", [...items.slice(0, 100), ...items.slice(300)], { "deletes": 200, "inserts": 0, "others": 0 }],
    ["head insertion", [...makeItems(50, 1_000), ...items], { "deletes": 0, "inserts": 50, "others": 0 }],
    [
      "middle insertion",
      [...items.slice(0, 250), ...makeItems(50, 1_000), ...items.slice(250)],
      { "deletes": 0, "inserts": 50, "others": 0 }
    ],
    [
      "head insertion with an edit near the end",
      [...makeItems(50, 1_000), ...items.map((item) => item.id === 498 ? { ...item, "title": "edited" } : item)],
      { "deletes": 0, "inserts": 50, "others": 1 }
    ],
    [
      "head trim with an edit near the end",
      items.slice(200).map((item) => item.id === 498 ? { ...item, "title": "edited" } : item),
      { "deletes": 200, "inserts": 0, "others": 1 }
    ],
    [
      "head trim with an append",
      [...items.slice(200), ...makeItems(3, 1_000)],
      { "deletes": 200, "inserts": 3, "others": 0 }
    ],
    [
      "head trim with an equally long append",
      [...items.slice(50), ...makeItems(50, 1_000)],
      { "deletes": 50, "inserts": 50, "others": 0 }
    ],
    [
      "head insertion with a tail trim",
      [...makeItems(50, 1_000), ...items.slice(0, 450)],
      { "deletes": 50, "inserts": 50, "others": 0 }
    ]
  ])("describes a %s as that splice only", (_name, after, expected) => {
    expect(countTypes(getChanges(snapshot(items), after))).toEqual(expected);
  });

  it("does not scan a rebuilt array again at every element", () => {
    let reads = 0;
    const counted = (id: number): Item => Object.defineProperty(makeItem(id), "id", {
      "enumerable": true,
      "get": () => {
        reads = reads + 1;

        return id;
      }
    });
    const readsFor = (count: number): number => {
      const before = snapshot(makeItems(count));
      const after = Array.from({ "length": count }, (_value, index) => counted(100_000 + index));

      reads = 0;
      getChanges(before, after);

      return reads;
    };

    // Linear in the length: a quadratic scan would read 16 times as much.
    expect(readsFor(800)).toBeLessThan(5 * readsFor(200));
  });

  it("still rewrites in place when only a stray element matches far away", () => {
    const after = makeItems(40, 1_000);

    after[0] = makeItem(20);

    const changes = getChanges(makeItems(40), after);

    expect(changes).toHaveLength(40);
    expect(changes.every(([type]) => type === changeType.pending)).toBe(true);
  });

  it.each([
    ["matches (the main loop skips what the suffix check compared)", makeItem(39)],
    ["differs (the suffix check stops at once)", makeItem(999)]
  ])("compares each survivor once when the last element %s", (_name, last) => {
    const before = makeItems(40);
    const survivor = before[20];
    const after = [...before.slice(1, 39), last];
    let reads = 0;

    Object.defineProperty(before, 20, {
      "configurable": true,
      "enumerable": true,
      "get": () => {
        reads = reads + 1;
        return survivor;
      }
    });
    getChanges(before, after);
    expect(reads).toBe(1);
  });

  it("flushes a head trim as one range delete without new Yjs items", () => {
    const doc = new Y.Doc();
    const store = createStore<ListState>()(
      yjs(doc, "store", (): ListState => ({ "items": [] }), { "disableYText": true })
    );

    store.setState({ items });
    getYjsStoreHandle(store).flush();

    const array = doc.getMap("store").get("items") as Y.Array<Y.Map<unknown>>;
    const survivor = array.get(200);
    const clockBefore = Y.getState(doc.store, doc.clientID);
    const deltas: unknown[] = [];

    array.observe((event) => {
      deltas.push(event.delta);
    });
    store.setState((state) => ({ "items": state.items.slice(200) }));
    getYjsStoreHandle(store).flush();

    expect(Y.getState(doc.store, doc.clientID)).toBe(clockBefore);
    expect(deltas).toEqual([[{ "delete": 200 }]]);
    expect(array.get(0)).toBe(survivor);
    expect(array.toJSON()).toEqual(items.slice(200));
  });

  it("keeps the identity of every survivor of an inbound trim", () => {
    const before: ListState = { items };
    const patched = patchState(before, snapshot({ "items": items.slice(200) }));

    expect(patched.items).toHaveLength(300);
    expect(patched.items.every((item, i) => item === items[200 + i])).toBe(true);
  });

  it("turns a into b on both appliers for high-collision arrays", () => {
    const element = fc.oneof(
      fc.integer({ "min": 0, "max": 1 }),
      fc.constant(null),
      fc.record({ "id": fc.integer({ "min": 0, "max": 2 }) }),
      fc.array(fc.integer({ "min": 0, "max": 1 }), { "maxLength": 2 })
    );
    const block = fc.array(element, { "maxLength": 30 });
    // Shared blocks around differing ones, so long splices really occur.
    const pair = fc.tuple(block, block, block, block, block, block).map(
      ([head, left, right, shared, tailA, tailB]) => ({
        "after": [...head, ...right, ...shared, ...tailB],
        "before": [...head, ...left, ...shared, ...tailA]
      })
    );

    fc.assert(
      fc.property(pair, ({ before, after }) => {
        expect(patchState({ "list": before }, { "list": snapshot(after) })).toEqual({ "list": after });

        const doc = new Y.Doc();
        const map = doc.getMap("store");

        patchSharedType(map, { "list": before }, { "disableYText": true });
        patchSharedType(map, { "list": after }, { "disableYText": true });
        expect(map.toJSON()).toEqual({ "list": after });
      }),
      { "numRuns": 300 }
    );
  });

  it("needs exactly the length difference when the shorter array is prefix plus suffix", () => {
    const element = fc.integer({ "min": 0, "max": 2 }).map((id) => ({ id }));
    const block = fc.array(element, { "maxLength": 25 });

    fc.assert(
      fc.property(block, block, block, (head, middle, tail) => {
        const long = [...head, ...middle, ...tail];
        const short = [...head, ...tail];

        expect(countTypes(getChanges(long, snapshot(short))))
          .toEqual({ "deletes": middle.length, "inserts": 0, "others": 0 });
        expect(countTypes(getChanges(short, snapshot(long))))
          .toEqual({ "deletes": 0, "inserts": middle.length, "others": 0 });
      }),
      { "numRuns": 300 }
    );
  });
});
