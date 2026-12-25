/*
 * What the inbound observer does per event before anything is applied.
 *
 * Every store scoped into one root map observes every transaction on it.
 * Each used to walk the path of every event itself (several times over), to
 * read `event.changes` where `event.keys` was enough, to copy each event's
 * changed keys, and, in a caller's doc.transact, to deep-copy the state of
 * every key it had just flushed. All guards here are counts or identities.
 */
import * as fc from "fast-check";
import * as yjs from "yjs";
import { createStore } from "zustand/vanilla";
import yjsMiddleware, { getYjsStoreHandle } from ".";
import {
  createUnappliedTargets,
  getInboundEvents,
  getScopeEvents,
  recordUnappliedEvent,
} from "./inbound-events";
import * as mapping from "./mapping";
import * as patching from "./patching";

type Events = yjs.YEvent<yjs.AbstractType<unknown>>[];

interface State { items: Record<string, { label: string }>; revision: number }

const drain = (): Promise<void> => new Promise<void>((resolve) => { setTimeout(resolve, 0); });

const makeItems = (): State["items"] => ({ "a": { "label": "a" }, "b": { "label": "b" } });

/**
 * The deep events a root observer gets for one transaction. `event.path` is
 * only right inside the observer, so `inspect` runs there.
 */
const captureEvents = (
  doc: yjs.Doc,
  write: () => void,
  inspect?: (events: Events) => void
): Events => {
  const captured: Events[] = [];
  const observer = (events: Events) => {
    captured.push(events);
    inspect?.(events);
  };

  doc.getMap("root").observeDeep(observer);
  doc.transact(write);
  doc.getMap("root").unobserveDeep(observer);

  return captured[0] ?? [];
};

afterEach(() => { jest.restoreAllMocks(); });

describe("inbound event bookkeeping", () => {
  it.each([1, 20])("walks each event's path once for %i scoped stores", async (count) => {
    const source = new yjs.Doc();
    const scopeKeys = Array.from({ "length": count }, (unused, index) => `scope-${String(index)}`);

    for (const key of scopeKeys) {
      const store = createStore<State>()(yjsMiddleware(source, "root", () => ({
        "items": makeItems(), "revision": 0,
      }), { "disableYText": true, "scope": { key }, "scopedDiff": true }));

      getYjsStoreHandle(store).markHydrated();
      store.setState({ "revision": 1 });
      getYjsStoreHandle(store).flush();
    }

    const doc = new yjs.Doc();

    yjs.applyUpdate(doc, yjs.encodeStateAsUpdate(source));

    const stores = scopeKeys.map((key) => createStore<State>()(yjsMiddleware(doc, "root", () => ({
      "items": makeItems(), "revision": 0,
    }), { "disableYText": true, "scope": { key }, "scopedDiff": true })));

    await drain();

    const before = yjs.encodeStateVector(source);

    // One event per scope on the store root and one two levels below it.
    source.transact(() => {
      for (const key of scopeKeys) {
        const dataMap = source.getMap("root").get(key) as yjs.Map<unknown>;
        const items = dataMap.get("items") as yjs.Map<yjs.Map<unknown>>;

        dataMap.set("revision", 2);
        items.get("a")?.set("label", "remote");
      }
    });

    const walk = jest.spyOn(patching, "getEventPathWithoutIndices");
    const changes = jest.spyOn(yjs.YEvent.prototype, "changes", "get");

    yjs.applyUpdate(doc, yjs.encodeStateAsUpdate(source, before));
    await drain();

    expect(walk).toHaveBeenCalledTimes(2 * count);
    expect(changes).not.toHaveBeenCalled();
    for (const store of stores) {
      expect(store.getState()).toMatchObject({
        "items": { "a": { "label": "remote" }, "b": { "label": "b" } }, "revision": 2,
      });
    }
  });

  it("gives each scope exactly the events a scan of all of them would", () => {
    const keyArbitrary = fc.constantFrom("a", "b", "c", "1");

    fc.assert(fc.property(
      fc.array(fc.tuple(keyArbitrary, fc.constantFrom("set", "drop", "list", "nested"))),
      (writes) => {
        const doc = new yjs.Doc();
        const root = doc.getMap<yjs.Map<unknown>>("root");

        for (const key of ["a", "b", "1"]) {
          root.set(key, new yjs.Map<unknown>([
            ["list", yjs.Array.from([new yjs.Map<unknown>()])], ["nested", new yjs.Map()],
          ]));
        }

        captureEvents(doc, () => {
          for (const [key, kind] of writes) {
            const child = root.get(key);

            if (kind === "drop") {
              root.delete(key);
            } else if (child === undefined) {
              root.set(key, new yjs.Map());
            } else if (kind === "list") {
              (child.get("list") as yjs.Array<yjs.Map<unknown>> | undefined)?.get(0).set("x", 1);
            } else if (kind === "nested") {
              (child.get("nested") as yjs.Map<unknown> | undefined)?.set("y", 1);
            } else {
              child.set("z", 1);
            }
          }
        }, (events) => {
          expect(getInboundEvents(events).map(({ event }) => event)).toEqual(events);
          for (const scopeKey of ["a", "b", "c", "1"]) {
            const expected = events.filter((event) =>
              { return event.path.length > 0
                ? String(event.path[0]) === scopeKey
                : event.changes.keys.has(scopeKey) });
            const actual = getScopeEvents(events, scopeKey).map(({ event }) => event);

            expect(actual).toHaveLength(expected.length);
            expect(actual.every((event, index) => event === expected[index])).toBe(true);
          }
        });
      }
    ));
  });

  it("refers to an event's own key set and copies only to add other keys", () => {
    const doc = new yjs.Doc();
    const root = doc.getMap("root");
    const changeKeys = (keys: string[]) => captureEvents(doc, () => {
      for (const key of keys) { root.set(key, 1); }
    })[0] as yjs.YMapEvent<unknown>;
    const targets = createUnappliedTargets();
    const record = (event: yjs.YMapEvent<unknown>) => {
      recordUnappliedEvent(targets, event as unknown as Events[number]);

      return targets.keysByTarget.get(root as yjs.AbstractType<unknown>);
    };
    const first = changeKeys(["a", "b"]);

    expect(record(first)).toBe(first.keysChanged);
    expect(record(changeKeys(["a"]))).toBe(first.keysChanged);

    const merged = record(changeKeys(["b", "c"]));

    expect(merged).toEqual(new Set(["a", "b", "c"]));
    expect(first.keysChanged).toEqual(new Set(["a", "b"]));
    // Later transactions add to that one copy.
    expect(record(changeKeys(["d"]))).toBe(merged);
    expect(merged).toEqual(new Set(["a", "b", "c", "d"]));
  });

  it("records no keys for a target that is not a map, sharing one empty set", () => {
    const doc = new yjs.Doc();
    const root = doc.getMap<yjs.Array<number>>("root");

    root.set("a", new yjs.Array());
    root.set("b", new yjs.Array());

    const targets = createUnappliedTargets();

    for (const event of captureEvents(doc, () => {
      root.get("a")?.push([1]);
      root.get("b")?.push([1]);
    })) {
      recordUnappliedEvent(targets, event);
    }

    const [a, b] = [...targets.keysByTarget.values()];

    expect(a.size).toBe(0);
    expect(a).toBe(b);
  });

  it("does not copy the state of a flushed key the caller left alone", async () => {
    const doc = new yjs.Doc();
    const store = createStore<State & { remote?: number }>()(yjsMiddleware(doc, "root", () => ({
      "items": makeItems(), "revision": 0,
    }), { "disableYText": true, "scopedDiff": true }));

    getYjsStoreHandle(store).markHydrated();
    store.setState({ "revision": 1 });
    getYjsStoreHandle(store).flush();
    await drain();

    const copy = jest.spyOn(mapping, "toJsonElement");
    const items = { ...makeItems(), "c": { "label": "c" } };

    doc.transact(() => {
      store.setState({ items });
      getYjsStoreHandle(store).flush();
      doc.getMap("root").set("remote", 7);
    });
    await drain();

    expect(copy).not.toHaveBeenCalled();
    expect(store.getState().items).toBe(items);
    expect(store.getState().remote).toBe(7);
  });

  it("still takes a flushed value the doc stores in another form for its own", async () => {
    const doc = new yjs.Doc();
    const store = createStore<{ entry: Record<string, unknown>; remote?: number }>()(
      yjsMiddleware(doc, "root", () => ({ "entry": {} }), { "disableYText": true, "scopedDiff": true })
    );
    // The doc holds no function, so comparing with state itself says "different".
    const entry = { "label": "x", "run": () => 1 };

    getYjsStoreHandle(store).markHydrated();
    doc.transact(() => {
      store.setState({ entry });
      getYjsStoreHandle(store).flush();
      doc.getMap("root").set("remote", 7);
    });
    await drain();

    expect(store.getState().entry).toBe(entry);
    expect(store.getState().remote).toBe(7);
  });
});
