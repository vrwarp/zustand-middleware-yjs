import fc from "fast-check";
import * as yjs from "yjs";
import { createStore } from "zustand/vanilla";
import { type Diffable, getChanges } from "./diff";
import yjsMiddleware from "./index";
import { objectToYMap } from "./mapping";
import { computeInboundState, patchSharedType, readInboundJson } from "./patching";
import { readSharedJson } from "./shared-json";

type JsonRecord = Record<string, unknown>;

const toDocMap = (json: JsonRecord): yjs.Map<unknown> => {
  const map = new yjs.Doc().getMap<unknown>("root");

  map.set("value", objectToYMap(json));

  return map.get("value") as yjs.Map<unknown>;
};

const leaf = fc.oneof(
  fc.constantFrom<unknown>(0, 1, "a", "b", "", null, Number.NaN, undefined, true)
);
const { json: jsonValue } = fc.letrec((tie) => {
  return {
    "json": fc.oneof(
      { "maxDepth": 4 },
      leaf,
      fc.array(tie("json"), { "maxLength": 14 }),
      fc.dictionary(fc.constantFrom("a", "b", "c", "d"), tie("json"))
    ),
  };
});
const jsonRecord = fc.dictionary(fc.constantFrom("a", "b", "c", "list"), jsonValue) as fc.Arbitrary<JsonRecord>;
/** Few distinct records, many repeats: provokes shifted matches in the array differ. */
const repetitiveList = fc.array(
  fc.constantFrom(1, 2, 3).map((id) => { return { id, "nested": { id } } }),
  { "maxLength": 40 }
);

describe("reading a shared type next to the state that mirrors it", () => {
  it("returns the state object itself when the doc equals it", () => {
    const state = { "list": [{ "a": 1 }, [Number.NaN, null]], "text": "hello", "nested": { "deep": { "x": 0 } } };

    expect(readSharedJson(toDocMap(state), state)).toBe(state);
  });

  it("builds JSON only along the path to a difference", () => {
    const doc = { "same": { "x": [1, 2] }, "changed": { "y": 1, "kept": { "z": 1 } }, "list": [{ "i": 0 }, { "i": 1 }] };
    const state = { ...doc, "changed": { "y": 2, "kept": { "z": 1 } }, "list": [{ "i": 0 }] };
    const read = readSharedJson(toDocMap(doc), state) as typeof doc;

    expect(read).toStrictEqual(doc);
    expect(read.same).toBe(state.same);
    expect(read.changed.kept).toBe(state.changed.kept);
    expect(read.list[0]).toBe(state.list[0]);
  });

  it("reuses plain JSON stored in the doc when it holds nulls", () => {
    const map = new yjs.Doc().getMap<unknown>("root");

    map.set("list", [{ "a": null, "b": [null] }]);

    const state = { "list": [{ "a": null, "b": [null] }] };

    expect(readSharedJson(map, state)).toBe(state);
    expect(readInboundJson(map, state, { "jsonElementKeys": ["list"] })).toBe(state);
  });

  it("does not reuse records with functions, class instances or dangerous keys", () => {
    const map = toDocMap({ "withFunction": { "a": 1 }, "instance": { "a": 1 }, "dangerous": { "a": 1 } });
    /** A state value that is no plain record. */
    class Instance { public a = 1 }
    const state = {
      "withFunction": { "a": 1, "action": () => { return 1 } },
      "instance": new Instance(),
      "dangerous": { "a": 1, "constructor": 1 },
    };
    const read = readSharedJson(map, state) as JsonRecord;

    for (const key of Object.keys(state)) {
      expect(read[key]).toStrictEqual({ "a": 1 });
    }
  });

  it("never lets a remote __proto__ entry or a doc-owned listed element into state", () => {
    const map = new yjs.Doc().getMap<unknown>("root");
    const element = { "id": 1 };
    const list = new yjs.Array<unknown>();
    const nested = new yjs.Map<unknown>();

    map.set("list", list);
    list.push([element, { "id": 2 }]);
    map.set("nested", nested);
    nested.set("ok", 1);
    nested.set("__proto__", { "isAdmin": true });

    const state = { "list": [{ "id": 1 }], "nested": { "ok": 1 } };
    const read = readInboundJson(map, state, { "jsonElementKeys": ["list"] }) as {
      list: unknown[];
      nested: JsonRecord;
    };

    expect(read.nested).toBe(state.nested);
    expect(read.nested.isAdmin).toBeUndefined();
    expect(read.list).toStrictEqual([{ "id": 1 }, { "id": 2 }]);
    expect(read.list[0]).toBe(state.list[0]);
    expect(read.list[1]).not.toBe(list.get(1));

    const fresh = readInboundJson(map, {}, { "jsonElementKeys": ["list"] }) as typeof read;

    expect(fresh.list[0]).not.toBe(list.get(0));
    expect(Object.getPrototypeOf(fresh.nested)).toBe(Object.prototype);
  });

  it("matches toJSON() and yields the same change lists in both directions", () => {
    const pair = fc.oneof(
      fc.tuple(jsonRecord, jsonRecord),
      fc.tuple(repetitiveList, repetitiveList).map(([a, b]) => { return [{ "list": a }, { "list": b }] as const })
    );

    fc.assert(fc.property(pair, ([docJson, state]) => {
      const map = toDocMap(docJson);
      const expected = map.toJSON() as Diffable;
      const outbound = readSharedJson(map, state) as Diffable;
      const inbound = readInboundJson(map, state);

      expect(outbound).toStrictEqual(expected);
      expect(inbound).toStrictEqual(expected);
      expect(getChanges(outbound, state)).toStrictEqual(getChanges(expected, state));
      expect(getChanges(state, inbound)).toStrictEqual(getChanges(state, expected));
      expect(computeInboundState(state, inbound, { "isSanitized": true }))
        .toStrictEqual(computeInboundState(state, expected));
    }), { "numRuns": 300 });
  });

  it("serializes no unchanged subtree on a flush or an inbound batch", async () => {
    const doc = new yjs.Doc();
    const peer = new yjs.Doc();
    const initial = { "items": Array.from({ "length": 20 }, (_, id) => { return { id, "tags": ["x"] } }), "count": 0 };
    const store = createStore<typeof initial>()(yjsMiddleware(doc, "shared", () => initial));

    store.setState({ "count": 1 });
    await Promise.resolve();
    yjs.applyUpdate(peer, yjs.encodeStateAsUpdate(doc));

    const mapSpy = jest.spyOn(yjs.Map.prototype, "toJSON");
    const arraySpy = jest.spyOn(yjs.Array.prototype, "toJSON");

    try {
      patchSharedType(doc.getMap("shared"), { ...store.getState(), "count": 2 });
      await Promise.resolve();
      expect(store.getState().count).toBe(2);

      const { items } = store.getState();

      peer.getMap("shared").set("count", 3);
      yjs.applyUpdate(doc, yjs.encodeStateAsUpdate(peer));
      await Promise.resolve();

      expect(store.getState().items).toBe(items);
      expect(mapSpy).not.toHaveBeenCalled();
      expect(arraySpy).not.toHaveBeenCalled();
    } finally {
      mapSpy.mockRestore();
      arraySpy.mockRestore();
    }
  });
});
