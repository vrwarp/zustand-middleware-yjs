import * as Y from "yjs";
import { createStore } from "zustand/vanilla";
import yjs, { getYjsStoreHandle, type YjsOptions } from ".";

/**
 * A doc must not hold on to stores that are done syncing. The deep observer on
 * the root map is the doc's only reference to a store, so the listener count
 * tells whether the store can be released.
 */

const drain = (): Promise<void> =>
  new Promise<void>((resolve) => setTimeout(resolve, 0));

const listenerCount = (doc: Y.Doc, name = "s"): number =>
  (doc.getMap(name) as unknown as { _dEH: { l: unknown[] } })._dEH.l.length;

interface State {
  count: number;
  other?: number;
}

const create = (doc: Y.Doc, options?: YjsOptions) =>
  createStore<State>(yjs(doc, "s", () => ({ count: 0 }), options));

describe("api.yjs.destroy", () => {
  it.each([
    ["the default diff", {}],
    ["scopedDiff", { scopedDiff: true }],
    ["scope", { scope: { key: "a" } }],
  ] as [string, YjsOptions][])("removes the doc listener with %s", async (_name, options) => {
    const doc = new Y.Doc();
    const kept = create(doc, options);

    for (let i = 0; i < 20; i = i + 1) {
      const store = create(doc, options);

      expect(listenerCount(doc)).toBe(2);
      getYjsStoreHandle(store).destroy();
      expect(listenerCount(doc)).toBe(1);
    }

    kept.setState({ count: 1 });
    await drain();
    expect(create(doc, options).getState().count).toBe(1);
  });

  it("writes a pending set() first, then keeps later writes local", async () => {
    const doc = new Y.Doc();
    const store = create(doc);

    store.setState({ count: 1 });
    getYjsStoreHandle(store).destroy();
    expect(doc.getMap("s").toJSON()).toEqual({ count: 1 });

    store.setState({ count: 2 });
    getYjsStoreHandle(store).flush();
    await drain();
    expect(store.getState().count).toBe(2);
    expect(doc.getMap("s").toJSON()).toEqual({ count: 1 });
  });

  it("stops remote changes, including one received but not applied", async () => {
    const doc = new Y.Doc();
    const store = create(doc);

    doc.getMap("s").set("count", 5);
    // The flush of this write must not undo the unapplied remote one.
    store.setState({ other: 1 });
    getYjsStoreHandle(store).destroy();
    await drain();
    doc.getMap("s").set("count", 6);
    await drain();

    expect(store.getState()).toEqual({ count: 0, other: 1 });
    expect(doc.getMap("s").toJSON()).toEqual({ count: 6, other: 1 });
  });

  it("is idempotent and keeps the hydration state", async () => {
    const doc = new Y.Doc();
    const errors = jest.spyOn(console, "error").mockImplementation(() => undefined);

    doc.getMap("s").set("count", 5);

    const hydrated = getYjsStoreHandle(create(doc));
    const waiting = getYjsStoreHandle(createStore<State>(yjs(doc, "empty", () => ({ count: 0 }))));

    for (const handle of [hydrated, waiting]) {
      handle.destroy();
      handle.destroy();
      expect(handle.isObsolete()).toBe(false);
    }
    // Yjs logs an error when a listener is removed twice.
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();

    expect(hydrated.hasHydrated()).toBe(true);
    await hydrated.whenHydrated();
    expect(waiting.hasHydrated()).toBe(false);
  });

  it("can be called from a subscriber, for a local and for a remote change", async () => {
    for (const isRemote of [false, true]) {
      const doc = new Y.Doc();
      const store = create(doc);

      store.subscribe(() => {
        getYjsStoreHandle(store).destroy();
      });

      if (isRemote) {
        doc.getMap("s").set("count", 1);
      } else {
        store.setState({ count: 1 });
      }
      await drain();

      expect(listenerCount(doc)).toBe(0);
      expect(store.getState().count).toBe(1);
      expect(doc.getMap("s").toJSON()).toEqual({ count: 1 });
    }
  });

  it("can be called while Yjs is calling the listeners", async () => {
    const doc = new Y.Doc();
    const onLateLoaded = jest.fn();
    const victims: { destroy: () => void }[] = [];
    const first = create(doc, {
      onLoaded: () => {
        for (const victim of victims) {
          victim.destroy();
        }
      },
    });
    const destroyed = create(doc, { onLoaded: onLateLoaded });
    const last = create(doc);

    victims.push(getYjsStoreHandle(first), getYjsStoreHandle(destroyed));
    doc.getMap("s").set("count", 1);
    await drain();

    expect(listenerCount(doc)).toBe(1);
    expect(onLateLoaded).not.toHaveBeenCalled();
    expect(first.getState().count).toBe(0);
    expect(destroyed.getState().count).toBe(0);
    expect(last.getState().count).toBe(1);
  });

  it("detaches even when the final flush throws", () => {
    const doc = new Y.Doc();
    const store = create(doc);

    doc.getMap("s").observe(() => {
      throw new Error("observer failure");
    });
    store.setState({ count: 1 });

    expect(() => {
      getYjsStoreHandle(store).destroy();
    }).toThrow("observer failure");
    expect(listenerCount(doc)).toBe(0);
  });
});

describe("poison pill", () => {
  it("removes the listener of the obsolete store only", async () => {
    const doc = new Y.Doc();
    const onObsolete = jest.fn();
    const legacy = create(doc, { schemaVersion: 1, onObsolete });
    const current = create(doc, { schemaVersion: 2 });

    legacy.setState({ count: 9 });
    doc.transact(() => {
      doc.getMap("s").set("__schemaVersion", 2);
      doc.getMap("s").set("count", 1);
    });
    expect(listenerCount(doc)).toBe(1);

    await drain();
    expect(onObsolete).toHaveBeenCalledTimes(1);
    expect(getYjsStoreHandle(legacy).isObsolete()).toBe(true);
    getYjsStoreHandle(legacy).destroy();
    expect(legacy.getState().count).toBe(9);
    expect(current.getState().count).toBe(1);
  });

  it("is not overwritten by a destroy() that runs before the listener", async () => {
    const doc = new Y.Doc();
    const victims: (() => void)[] = [];

    create(doc, {
      schemaVersion: 1,
      onObsolete: () => {
        for (const destroy of victims) {
          destroy();
        }
      },
    });

    const second = create(doc, { schemaVersion: 1 });

    victims.push(getYjsStoreHandle(second).destroy);
    second.setState({ count: 9 });
    doc.transact(() => {
      doc.getMap("s").set("__schemaVersion", 2);
      doc.getMap("s").set("count", 1);
    });
    await drain();

    expect(doc.getMap("s").get("count")).toBe(1);
    expect(listenerCount(doc)).toBe(0);
  });

  it("never listens when the doc is newer at creation", () => {
    const doc = new Y.Doc();

    doc.getMap("s").set("__schemaVersion", 2);

    const store = create(doc, { schemaVersion: 1 });

    expect(listenerCount(doc)).toBe(0);
    getYjsStoreHandle(store).destroy();
    expect(getYjsStoreHandle(store).isObsolete()).toBe(true);
  });
});

describe("creation on a populated doc", () => {
  it("does not enumerate every entry to test emptiness", () => {
    const doc = new Y.Doc();
    const map = doc.getMap("s");
    const size = jest.spyOn(Y.Map.prototype, "size", "get");

    for (let i = 0; i < 50; i = i + 1) {
      map.set(`k${i}`, i);
    }

    const store = create(doc);

    expect(size).not.toHaveBeenCalled();
    size.mockRestore();
    expect(Object.keys(store.getState())).toHaveLength(50);
  });

  it("treats a map holding only deleted keys as empty", () => {
    const doc = new Y.Doc();
    const onLoaded = jest.fn();

    doc.getMap("s").set("count", 1);
    doc.getMap("s").delete("count");

    const store = create(doc, { onLoaded });

    expect(onLoaded).not.toHaveBeenCalled();
    expect(getYjsStoreHandle(store).hasHydrated()).toBe(false);
    expect(store.getState().count).toBe(0);
  });
});
