import * as yjs from "yjs";
import { createStore } from "zustand/vanilla";
import yjsMiddleware, { type YjsStoreHandle } from "./index";

type State = Record<string, unknown>;

const createSynced = (doc: yjs.Doc, initial: State, scopedDiff: boolean) => {
  const store = createStore<State>(yjsMiddleware(doc, "store", () => initial, { scopedDiff }));

  return { store, "handle": (store as unknown as { yjs: YjsStoreHandle }).yjs };
};

// Yjs has no content type for a symbol, so writing one throws.
const unstorable = Symbol("unstorable");

describe("a flush that throws keeps its baseline", () => {
  it.each([true, false])("writes the keys the failed flush never reached (scopedDiff %s)", (scopedDiff) => {
    const doc = new yjs.Doc();
    const { store, handle } = createSynced(doc, { "bad": 0, "later": 0 }, scopedDiff);

    store.setState({ "bad": 1 });
    handle.flush();
    store.setState({ "bad": unstorable, "later": 5 });
    expect(() => { handle.flush(); }).toThrow("Unexpected content type");

    store.setState({ "bad": 2 });
    handle.flush();
    expect(doc.getMap("store").toJSON()).toEqual({ "bad": 2, "later": 5 });
  });

  it("survives several failures in a row", () => {
    const doc = new yjs.Doc();
    const { store, handle } = createSynced(doc, { "bad": 0, "b": 0, "c": 0 }, true);

    store.setState({ "bad": 1 });
    handle.flush();
    store.setState({ "bad": unstorable, "b": 1 });
    expect(() => { handle.flush(); }).toThrow("Unexpected content type");
    store.setState({ "c": 1 });
    expect(() => { handle.flush(); }).toThrow("Unexpected content type");

    store.setState({ "bad": 2 });
    handle.flush();
    expect(doc.getMap("store").toJSON()).toEqual({ "bad": 2, "b": 1, "c": 1 });
  });

  it("does not write back over a remote change applied after the failure", async () => {
    const doc = new yjs.Doc();
    const { store, handle } = createSynced(doc, { "bad": 0, "later": 0, "remote": 0 }, true);

    store.setState({ "bad": 1, "remote": 1 });
    handle.flush();
    store.setState({ "bad": unstorable, "later": 5 });
    expect(() => { handle.flush(); }).toThrow("Unexpected content type");
    // Two remote writes: one applied to the store, one still unapplied.
    doc.getMap("store").set("remote", 2);
    await Promise.resolve();
    expect(store.getState().remote).toBe(2);
    doc.getMap("store").set("remote", 3);

    store.setState({ "bad": 2 });
    handle.flush();
    await Promise.resolve();
    expect(doc.getMap("store").toJSON()).toEqual({ "bad": 2, "later": 5, "remote": 3 });
    expect(store.getState().remote).toBe(3);
  });

  it("returns to the newest baseline once a flush succeeds", () => {
    const doc = new yjs.Doc();
    const { store, handle } = createSynced(doc, { "bad": 0, "later": 0 }, true);

    store.setState({ "bad": 1 });
    handle.flush();
    store.setState({ "bad": unstorable, "later": 5 });
    expect(() => { handle.flush(); }).toThrow("Unexpected content type");
    store.setState({ "bad": 2 });
    handle.flush();

    const map = doc.getMap("store");
    const writes = jest.spyOn(map, "set");

    store.setState({ "bad": 3 });
    handle.flush();
    expect(writes.mock.calls).toEqual([["bad", 3]]);
  });
});
