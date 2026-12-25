import * as yjs from "yjs";
import { type StateCreator, createStore } from "zustand/vanilla";
import createYjsMiddleware from "./index";
import { objectToYMap } from "./mapping";

/*
 * A remote change made directly in a top-level value re-reads that whole key
 * under scopedDiff. What the doc and state agree on must not be serialized
 * for it, or appending one entry to a shared log costs O(log) garbage on
 * every other client.
 */

type State = Record<string, unknown>;

const ROWS = 200;
const options = { "atomicKeys": ["id", "title"], "scopedDiff": true };
const makeRow = (id: number): State => ({ "id": id, "title": `row ${id}`, "tags": { "seen": false } });
const flushMicrotasks = async (): Promise<void> => { await new Promise((resolve) => { setTimeout(resolve, 0); }); };

const connect = async () => {
  const remote = new yjs.Doc();
  const doc = new yjs.Doc();
  const rows = new yjs.Array<unknown>();

  remote.getMap("shared").set("rows", rows);
  remote.getMap("shared").set("title", "log");
  rows.insert(0, Array.from({ "length": ROWS }, (unusedValue, index) => objectToYMap(makeRow(index), options)));
  yjs.applyUpdate(doc, yjs.encodeStateAsUpdate(remote));

  const store = createStore<State>()(
    createYjsMiddleware(doc, "shared", (() => ({ "rows": [], "title": "" })) as StateCreator<State>, options)
  );

  await flushMicrotasks();

  return {
    rows,
    store,
    "sync": async () => {
      const toJSON = jest.spyOn(yjs.Map.prototype, "toJSON");

      try {
        yjs.applyUpdate(doc, yjs.encodeStateAsUpdate(remote, yjs.encodeStateVector(doc)));
        await flushMicrotasks();

        return toJSON.mock.calls.length;
      } finally {
        toJSON.mockRestore();
      }
    },
  };
};

describe("key-scoped inbound read", () => {
  it("serializes only the appended row and keeps the others by identity", async () => {
    const { rows, store, sync } = await connect();
    const before = store.getState().rows as State[];

    rows.push([objectToYMap(makeRow(ROWS), options)]);

    // The new row and its nested map, not the 200 rows state already holds.
    expect(await sync()).toBeLessThanOrEqual(2);

    const after = store.getState().rows as State[];

    expect(after).toHaveLength(ROWS + 1);
    expect(after[ROWS]).toEqual(makeRow(ROWS));
    expect(before.every((row, index) => Object.is(row, after[index]))).toBe(true);
  });

  it("drops dangerous keys a peer writes, at the top level and below", async () => {
    const { rows, store, sync } = await connect();
    const row = new yjs.Map<unknown>([["id", -1], ["constructor", "x"], ["prototype", { "polluted": true }]]);

    rows.insert(0, [row]);
    (rows.parent as yjs.Map<unknown>).set("constructor", "x");
    await sync();

    expect((store.getState().rows as State[])[0]).toEqual({ "id": -1 });
    expect(Object.hasOwn(store.getState(), "constructor")).toBe(false);
  });
});
