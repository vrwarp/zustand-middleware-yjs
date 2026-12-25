/*
 * Regression: a scoped flush of an array must cost what the write changed.
 *
 * `scopedDiff` prunes record levels by identity, but an array leaf used to be
 * serialized (toJSON) and deep-diffed whole on every write, so appending one
 * entry to a long log was O(array) in garbage. When the doc array lines up
 * with the batch-start state, the elements both states share by identity are
 * now skipped at both ends and only the window between them is read.
 *
 * The guards count Y.Map.toJSON calls, never time or heap.
 */
import * as fc from "fast-check";
import * as Y from "yjs";
import { createStore } from "zustand/vanilla";
import yjs, { __scopedDiffDevSampling } from ".";
import { patchSharedType, patchSharedTypeScoped } from "./patching";

interface Item { id: number; tags: string[] }
interface ListState { list: unknown[] }

const OPTIONS = { "disableYText": true, } as const;

const item = (id: number): Item => ({ id, "tags": [`t${id}`] });

const items = (count: number): Item[] => Array.from({ "length": count, }, (_, index) => item(index));

const makeMap = (state: ListState): Y.Map<unknown> => {
  const map = new Y.Doc().getMap("store");

  patchSharedType(map, state, OPTIONS);

  return map;
};

/** Runs one scoped flush and returns how many Y.Maps it serialized. */
const countSerializedMaps = (map: Y.Map<unknown>, previous: ListState, next: ListState): number => {
  const spy = jest.spyOn(Y.Map.prototype, "toJSON");

  try {
    map.doc?.transact(() => {
      patchSharedTypeScoped(map, next, previous, OPTIONS);
    });

    return spy.mock.calls.length;
  } finally {
    spy.mockRestore();
  }
};

/** Elements of the doc array, as shared types (to check they were kept). */
const elementsOf = (map: Y.Map<unknown>): unknown[] => (map.get("list") as Y.Array<unknown>).toArray();

const settle = async (): Promise<void> => {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
};

// Keep the sampled DEV tripwire (a full diff) out of the picture.
let savedSamplingRate = 0;

beforeAll(() => {
  savedSamplingRate = __scopedDiffDevSampling.rate;
  __scopedDiffDevSampling.rate = 0;
});

afterAll(() => {
  __scopedDiffDevSampling.rate = savedSamplingRate;
});

describe("scoped flush of an array leaf", () => {
  it.each([50, 200])("serializes no element for an append, a prepend or a removal (%i)", (count) => {
    const list = items(count);
    const middle = count / 2;
    const targets: unknown[][] = [
      [...list, item(-1)],
      [item(-1), ...list],
      [...list.slice(0, middle), item(-1), ...list.slice(middle)],
      [...list.slice(0, middle), ...list.slice(middle + 20)],
      list.slice(30),
      [],
    ];

    for (const target of targets) {
      const map = makeMap({ list, });

      expect(countSerializedMaps(map, { list, }, { "list": target, })).toBe(0);
      expect(map.toJSON()).toEqual({ "list": target, });
    }
  });

  it.each([50, 200])("serializes only the edited element for a mid edit (%i)", (count) => {
    const list = items(count);
    const map = makeMap({ list, });
    const before = elementsOf(map);
    const next = list.map((element, index) => index === count / 2 ? { ...element, "id": -1, } : element);

    expect(countSerializedMaps(map, { list, }, { "list": next, })).toBe(1);
    expect(map.toJSON()).toEqual({ "list": next, });
    // Patched in place: no element was replaced.
    expect(elementsOf(map).every((element, index) => element === before[index])).toBe(true);
  });

  it("maps the window's pending edits to the right previous element", () => {
    // The delete guard reads previousState at the edited element: a removed
    // key must be deleted although the window starts at an offset and an
    // insert in it has shifted the element.
    const list: Record<string, unknown>[] = Array.from({ "length": 30, }, (_, index) => ({ "id": index, }));

    list[20] = { "id": 20, "extra": true, "deep": { "a": 1, "b": 2, }, };

    const map = makeMap({ list, });
    const next = [...list.slice(0, 19), { "id": 100, }, list[19], { "id": 20, "deep": { "a": 1, }, }, ...list.slice(21)];

    countSerializedMaps(map, { list, }, { "list": next, });
    expect(map.toJSON()).toEqual({ "list": next, });
  });

  it("never counts a repeated reference towards both ends", () => {
    const shared = item(1);

    for (const [from, to] of [[3, 2], [2, 3], [3, 0], [1, 5]]) {
      const list = Array.from({ "length": from, }, () => shared);
      const next = Array.from({ "length": to, }, () => shared);
      const map = makeMap({ list, });

      expect(countSerializedMaps(map, { list, }, { "list": next, })).toBe(0);
      expect(map.toJSON()).toEqual({ "list": next, });
    }
  });

  it("aligns through the stored form (functions dropped, undefined as null)", () => {
    const action = (): void => undefined;
    const list = [action, item(0), undefined, item(1), action, item(2)];
    const map = makeMap({ list, });

    expect(countSerializedMaps(map, { list, }, { "list": [...list, item(3)], })).toBe(0);
    expect(map.toJSON()).toEqual({ "list": [item(0), null, item(1), item(2), item(3)], });
  });

  it("still diffs the whole array when the doc is at another length", () => {
    const list = items(5);
    const map = makeMap({ "list": list.slice(0, 3), });
    const next = [...list, item(5)];

    countSerializedMaps(map, { list, }, { "list": next, });
    expect(map.toJSON()).toEqual({ "list": next, });
  });
});

type Op =
  | { kind: "insert" | "replace" | "edit" | "duplicate" | "swap"; at: number; value: number }
  | { kind: "remove"; at: number; value: number };

const applyOp = (list: unknown[], { kind, at, value }: Op): unknown[] => {
  const index = list.length === 0 ? 0 : at % list.length;
  const current = list[index];

  switch (kind) {
    case "insert":
      return [...list.slice(0, index), value % 2 === 0 ? value : item(value), ...list.slice(index)];
    case "remove":
      return [...list.slice(0, index), ...list.slice(index + value)];
    case "duplicate":
      return list.length === 0 ? list : [...list, current];
    case "swap":
      return [...list.slice(index), ...list.slice(0, index)];
    case "edit":
      return typeof current === "object"
        ? list.map((element, position) => position === index ? { ...(current as Item), "tags": [`e${value}`], } : element)
        : list;
    default:
      return list.map((element, position) => position === index ? `r${value}` : element);
  }
};

describe("scoped array flushes through a store", () => {
  it("match state, a legacy store and a synced peer for random immutable updates", async () => {
    const op: fc.Arbitrary<Op> = fc.record({
      "kind": fc.constantFrom("insert", "replace", "edit", "duplicate", "swap", "remove"),
      "at": fc.nat({ "max": 20, }),
      "value": fc.integer({ "min": 1, "max": 6, }),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.nat({ "max": 15, }),
        fc.array(fc.array(op, { "minLength": 1, "maxLength": 3, }), { "maxLength": 8, }),
        async (size, batches) => {
          const makeStore = (doc: Y.Doc, scopedDiff: boolean) => createStore<ListState>()(
            yjs<ListState>(doc, "s", () => ({ "list": [], }), { ...OPTIONS, scopedDiff, })
          );
          const scopedDoc = new Y.Doc();
          const legacyDoc = new Y.Doc();
          const peerDoc = new Y.Doc();
          const scoped = makeStore(scopedDoc, true);
          const legacy = makeStore(legacyDoc, false);

          scopedDoc.on("update", (update: Uint8Array) => {
            Y.applyUpdate(peerDoc, update);
          });

          let list: unknown[] = items(size);

          for (const batch of [[], ...batches]) {
            // Each op is its own set(): the flush spans the whole batch.
            for (const next of [undefined, ...batch]) {
              list = next === undefined ? list : applyOp(list, next);
              scoped.setState({ list, });
              legacy.setState({ list, });
            }
            await settle();

            expect(scoped.getState().list).toEqual(list);
            expect(scopedDoc.getMap("s").toJSON()).toEqual({ list, });
            expect(legacyDoc.getMap("s").toJSON()).toEqual({ list, });
            expect(peerDoc.getMap("s").toJSON()).toEqual({ list, });
          }
        }
      ),
      { "numRuns": 60, }
    );
  });

  it.each(["local first", "remote first"])("keeps a same-tick remote element edit (%s)", async (order) => {
    const doc = new Y.Doc();
    const remote = new Y.Doc();
    const store = createStore<ListState>()(
      yjs<ListState>(doc, "s", () => ({ "list": [], }), { ...OPTIONS, "scopedDiff": true, })
    );

    store.setState({ "list": items(10), });
    await settle();
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(doc));
    ((remote.getMap("s").get("list") as Y.Array<unknown>).get(4) as Y.Map<unknown>).set("id", 99);

    const editRemotely = (): void => {
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote));
    };

    if (order === "remote first") {
      editRemotely();
    }
    // Element 4 lies inside the window (2 to 6) and is untouched locally.
    store.setState(({ list }) => ({
      "list": [
        ...list.map((element, index) => index === 2 || index === 6 ? { ...(element as Item), "tags": ["x"], } : element),
        item(10),
      ],
    }));
    if (order === "local first") {
      editRemotely();
    }
    await settle();

    const expected = items(11).map((element, index) => index === 2 || index === 6 ? { ...element, "tags": ["x"], } : element);

    expected[4] = { ...expected[4], "id": 99, };
    expect(doc.getMap("s").toJSON()).toEqual({ "list": expected, });
    expect(store.getState().list).toEqual(expected);
  });
});
