import * as yjs from "yjs";
import { type StateCreator, createStore } from "zustand/vanilla";
import createYjsMiddleware, { getYjsStoreHandle, type YjsOptions } from "./index";

/*
 * Two writes the outbound flush got wrong: a scoped flush skipped every key
 * whose previous value was a function, also when the new one is data, and
 * flush() wrote over a doc that already held a newer schema.
 */

type State = Record<string, unknown>;

const makeStore = (doc: yjs.Doc, initial: State, options: YjsOptions) =>
  createStore<State>()(createYjsMiddleware(doc, "shared", (() => initial) as StateCreator<State>, options));

describe("a key that turns from a function into data", () => {
  it.each([["scopedDiff", true], ["full diff", false]])("is written by the flush that changes it (%s)", (unusedLabel, scopedDiff) => {
    const doc = new yjs.Doc();
    const store = makeStore(doc, { "nested": { "kept": 1, "lazy": () => 1 }, "lazy": () => 1 }, { scopedDiff });
    const handle = getYjsStoreHandle(store);

    handle.markHydrated();
    store.setState({ "nested": { "kept": 2, "lazy": () => 1 } });
    handle.flush();
    store.setState({ "lazy": { "loaded": true }, "nested": { "kept": 2, "lazy": "data" } });
    handle.flush();

    expect(doc.getMap("shared").toJSON()).toEqual({
      "lazy": { "loaded": true },
      "nested": { "kept": 2, "lazy": "data" },
    });
  });

  it("leaves the doc's value alone when the function is removed or replaced by another", () => {
    const doc = new yjs.Doc();
    const store = makeStore(doc, { "action": () => 1, "other": () => 1, "count": 0 }, { "scopedDiff": true });
    const handle = getYjsStoreHandle(store);

    handle.markHydrated();
    store.setState({ "count": 1 });
    handle.flush();
    doc.getMap("shared").set("action", "from a peer");
    handle.flush();
    store.setState({ "count": 2, "other": () => 2 }, true);
    handle.flush();

    expect(doc.getMap("shared").toJSON()).toEqual({ "action": "from a peer", "count": 2 });
  });
});

describe("flush() on a doc that holds a newer schema", () => {
  it.each([["scopedDiff", true], ["full diff", false]])("writes nothing before the store's listener has seen it (%s)", (unusedLabel, scopedDiff) => {
    const doc = new yjs.Doc();
    const store = makeStore(doc, { "count": 0 }, { scopedDiff, "schemaVersion": 1 });
    const handle = getYjsStoreHandle(store);

    handle.markHydrated();
    doc.transact(() => {
      doc.getMap("shared").set("__schemaVersion", 2);
      doc.getMap("shared").set("count", "migrated");
      store.setState({ "count": 5 });
      handle.flush();
    });

    expect(doc.getMap("shared").get("count")).toBe("migrated");
    expect(handle.isObsolete()).toBe(true);
  });
});
