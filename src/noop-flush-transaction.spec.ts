import * as fc from "fast-check";
import * as Y from "yjs";
import { createStore } from "zustand/vanilla";
import yjs, { YjsOptions, getYjsStoreHandle } from ".";
import { hasScopedChanges, patchSharedTypeScoped } from "./patching";

/**
 * A flush with nothing to write must not open a Yjs transaction: even an
 * empty one copies the doc's state vector twice and runs every doc-level
 * transaction listener (providers, UndoManager).
 */

interface State {
  count: number;
  items: Record<string, number>;
  local: number;
  act: () => void;
}

const SYNCED = ["count", "items"];

const setup = (options: Partial<YjsOptions> = {}, doc = new Y.Doc()) => {
  const store = createStore<State>()(
    yjs<State>(
      doc,
      "store",
      () => ({ "count": 0, "items": {}, "local": 0, "act": () => undefined }),
      { "scopedDiff": true, "syncedKeys": SYNCED, ...options }
    )
  );
  const handle = getYjsStoreHandle(store);
  const events = { "before": 0, "after": 0 };

  doc.on("beforeTransaction", () => {
    events.before = events.before + 1;
  });
  doc.on("afterTransaction", () => {
    events.after = events.after + 1;
  });

  return { doc, store, handle, events, "map": doc.getMap("store") };
};

describe("flushes that write nothing", () => {
  it("open no transaction for local-only, function and identical writes; real writes open one", () => {
    const { store, handle, events, map } = setup();

    store.setState({ "local": 1 });
    handle.flush();
    store.setState({ "act": () => undefined });
    handle.flush();
    store.setState({ "count": 0 });
    handle.flush();
    store.setState((state) => ({ "items": state.items }));
    handle.flush();
    expect(events).toEqual({ "before": 0, "after": 0 });

    store.setState({ "count": 1, "local": 2 });
    handle.flush();
    expect(events).toEqual({ "before": 1, "after": 1 });
    expect(map.toJSON()).toEqual({ "count": 1 });
  });

  it("still run the absent-key backfill once, after hydration", () => {
    const { store, handle, events, map } = setup();

    store.setState({ "local": 1 });
    handle.flush();
    expect(map.size).toBe(0);

    handle.markHydrated();
    handle.flush();
    expect(events.after).toBe(1);
    expect(map.toJSON()).toEqual({ "count": 0, "items": {} });

    store.setState({ "local": 2 });
    handle.flush();
    expect(events.after).toBe(1);
  });

  it("still create the scoped child map on the first flush, and only then", () => {
    const { store, handle, events, map } = setup({ "scope": { "key": "child" } });

    store.setState({ "local": 1 });
    handle.flush();
    expect(map.get("child")).toBeInstanceOf(Y.Map);
    expect(events.after).toBe(1);

    store.setState({ "local": 2 });
    handle.flush();
    expect(events.after).toBe(1);
  });

  it("open none while a remote change is unapplied, in full-diff mode too", async () => {
    for (const scopedDiff of [true, false]) {
      const remote = new Y.Doc();
      const { doc, store, handle, events } = setup({ scopedDiff });

      remote.getMap("store").set("count", 7);
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote));
      expect(events.after).toBe(1);

      store.setState({ "local": 1 });
      handle.flush();
      expect(events.after).toBe(1);

      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(store.getState()).toMatchObject({ "count": 7, "local": 1 });
      expect(doc.getMap("store").get("count")).toBe(7);
    }
  });

  it("converge when made inside a caller's transaction", async () => {
    const { doc, store, handle, events, map } = setup();

    // Hydrated up front, so no deferred backfill adds a transaction.
    handle.markHydrated();
    doc.transact(() => {
      map.set("count", 5);
      store.setState({ "local": 1 });
      handle.flush();
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(events.after).toBe(1);
    expect(store.getState()).toMatchObject({ "count": 5, "local": 1 });
    expect(map.get("count")).toBe(5);
  });

  it("give an undo manager no extra stack item", () => {
    const { store, handle, map } = setup();
    const undo = new Y.UndoManager(map, { "trackedOrigins": new Set([store]), "captureTimeout": 0 });

    // The store's writes carry its api as origin, which vanilla returns.
    store.setState({ "count": 1 });
    handle.flush();

    const depth = undo.undoStack.length;

    store.setState({ "local": 1 });
    handle.flush();
    expect(depth).toBe(1);
    expect(undo.undoStack).toHaveLength(depth);
    undo.destroy();
  });

  it("are exactly those the scoped patch would leave without a change (property)", () => {
    const key = fc.constantFrom("a", "b", "fn", "unsynced", "__proto__x");
    const value = fc.constantFrom<unknown>(0, 1, "x", Number.NaN, null);
    const record = fc.dictionary(key, value);

    fc.assert(
      fc.property(record, record, record, fc.boolean(), fc.boolean(), (written, prev, next, backfillAbsentKeys, isFiltered) => {
        const doc = new Y.Doc();
        const map = doc.getMap("m");
        const options = {
          backfillAbsentKeys,
          "syncedKeys": isFiltered ? new Set(["a", "b", "fn"]) : undefined,
        };
        const before = { ...prev, "fn": () => 1 };
        const after = { ...next, "fn": () => 2 };

        for (const [writtenKey, writtenValue] of Object.entries(written)) {
          map.set(writtenKey, writtenValue);
        }

        // Reference: a top-level key is due when its value or presence
        // differs, or when it is backfilled into a map that never held it.
        const expected = [...new Set([...Object.keys(prev), ...Object.keys(next)])].some((name) =>
          name !== "fn" &&
          (!isFiltered || name === "a" || name === "b") &&
          (!Object.is(prev[name], next[name]) ||
            (name in prev) !== (name in next) ||
            (backfillAbsentKeys && name in next && !(name in written))));

        expect(hasScopedChanges(map, after, before, options)).toBe(expected);

        if (!expected) {
          const json = map.toJSON();
          const clock = Y.getState(doc.store, doc.clientID);

          patchSharedTypeScoped(map, after, before, options);
          expect(map.toJSON()).toEqual(json);
          expect(Y.getState(doc.store, doc.clientID)).toBe(clock);
        }
      })
    );
  });
});
