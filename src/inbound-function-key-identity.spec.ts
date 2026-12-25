/*
 * Perf regression: doc data under a key that holds a function in state is
 * ignored (functions are never replicated), but it stayed in the inbound
 * diff, so every foreign batch copied the records around it and notified
 * every subscriber, although nothing had changed for the store.
 *
 * Pinned with listener calls and object identity only.
 */
import * as fc from "fast-check";
import * as Y from "yjs";
import { createStore } from "zustand/vanilla";
import yjs, { type YjsOptions } from ".";
import { patchState } from "./patching";

interface Item {
  id: number;
  open: () => string;
}

interface State {
  count: number;
  act: () => string;
  nested: { fn: () => string; v: number; deep: { fn: () => string; w: number } };
  items: Item[];
}

const creator = (): State => ({
  count: 0,
  act: () => "act",
  nested: { fn: () => "fn", v: 1, deep: { fn: () => "deep", w: 1 } },
  items: [{ id: 1, open: () => "1" }, { id: 2, open: () => "2" }],
});

const REMOTE = "remote-peer";

/** Let every queued microtask (outbound flush, inbound batch) run. */
const drain = (): Promise<void> =>
  new Promise<void>((resolve) => { setTimeout(resolve, 0); });

const toYMap = (entries: Record<string, unknown>): Y.Map<unknown> =>
  new Y.Map(Object.entries(entries));

/** A doc written by a client in which every function key was a data field. */
const seedDoc = (doc: Y.Doc): Y.Map<unknown> => {
  const map = doc.getMap("store");

  doc.transact(() => {
    map.set("count", 0);
    map.set("act", 5);
    map.set("nested", toYMap({ fn: 5, v: 1, deep: toYMap({ fn: { x: 1 }, w: 1 }) }));
    map.set("items", Y.Array.from([toYMap({ id: 1, open: 5 }), toYMap({ id: 2, open: 5 })]));
  }, REMOTE);

  return map;
};

const modes: [string, YjsOptions][] = [
  ["default", {}],
  ["scopedDiff", { scopedDiff: true }],
  ["merge-defaults", { hydration: "merge-defaults" }],
  ["syncedKeys", { syncedKeys: ["count", "nested", "items"] }],
];

describe("doc data under a function's key does not churn state", () => {
  it.each(modes)("%s: a batch that changes nothing else keeps the state and stays silent", async (_, options) => {
    const doc = new Y.Doc();
    const map = seedDoc(doc);
    const store = createStore<State>()(yjs(doc, "store", creator, options));
    const listener = jest.fn();

    await drain();
    store.subscribe(listener);

    const before = store.getState();

    doc.transact(() => {
      map.set("act", 6);
      map.set("count", 0);
      (map.get("nested") as Y.Map<unknown>).set("fn", 6);
      ((map.get("nested") as Y.Map<unknown>).get("deep") as Y.Map<unknown>).set("fn", 6);
      (map.get("items") as Y.Array<Y.Map<unknown>>).get(0).set("open", 6);
    }, REMOTE);
    await drain();

    expect(listener).not.toHaveBeenCalled();
    expect(store.getState()).toBe(before);
  });

  it.each(modes)("%s: an unrelated change keeps the identity of the colliding records", async (_, options) => {
    const doc = new Y.Doc();
    const map = seedDoc(doc);
    const store = createStore<State>()(yjs(doc, "store", creator, options));

    await drain();

    const before = store.getState();

    doc.transact(() => {
      map.set("count", 1);
      (map.get("nested") as Y.Map<unknown>).set("v", 2);
      (map.get("items") as Y.Array<Y.Map<unknown>>).get(1).set("id", 3);
    }, REMOTE);
    await drain();

    const after = store.getState();

    expect(after.count).toBe(1);
    expect(after.nested.v).toBe(2);
    expect(after.nested.deep).toBe(before.nested.deep);
    expect(after.items[0]).toBe(before.items[0]);
    expect(after.items[1].id).toBe(3);
    expect(after.items[1].open()).toBe("2");
    expect([after.act(), after.nested.fn(), after.nested.deep.fn()]).toEqual(["act", "fn", "deep"]);
  });
});

describe("patchState with function-valued keys", () => {
  const key = fc.constantFrom("a", "b", "c");
  const { value: docValue } = fc.letrec<{ value: unknown }>((tie) => ({
    value: fc.oneof(
      { maxDepth: 4 },
      fc.constantFrom(0, 1, "x", null),
      fc.dictionary(key, tie("value"), { maxKeys: 3 }),
      fc.array(tie("value"), { maxLength: 4 })
    ),
  }));
  const action = (): void => {};
  const { value: stateValue } = fc.letrec<{ value: unknown; field: unknown }>((tie) => ({
    field: fc.oneof(tie("value"), fc.constant(action)),
    value: fc.oneof(
      { maxDepth: 4 },
      fc.constantFrom(0, 1, "x", null),
      fc.dictionary(key, tie("field"), { maxKeys: 3 }),
      fc.array(tie("value"), { maxLength: 4 })
    ),
  }));

  it("reaches a fixed point: patching toward the same doc JSON again returns the same object", () => {
    fc.assert(fc.property(
      fc.dictionary(key, stateValue),
      fc.dictionary(key, docValue),
      (state, json) => {
        const patched = patchState(state, json);

        expect(patchState(patched, json)).toBe(patched);
      }
    ), { numRuns: 500 });
  });
});
