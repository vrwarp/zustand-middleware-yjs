/*
 * Converting a tree to Yjs types used to rebuild its options and scan the
 * option key lists for every container and field. These tests pin that the
 * structure written is unchanged (byte for byte, against a plain reference
 * converter) while the key lists are read a bounded number of times, and that
 * an array too long to spread into call arguments can be converted.
 */
import * as fc from "fast-check";
import * as Y from "yjs";
import {
  arrayToYArray,
  MappingOptions,
  objectToYMap,
  toJsonElement,
} from "./mapping";

type Json = Record<string, unknown>;

const UNSAFE = ["__proto__", "constructor", "prototype"];

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const referenceJson = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return Array.from(value, (element) => element ?? null)
      .filter((element) => typeof element !== "function")
      .map((element) => referenceJson(element));
  }
  if (!isRecord(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, field]) =>
        !UNSAFE.includes(key) && typeof field !== "function")
      .map(([key, field]) => [key, referenceJson(field)])
  );
};

const referenceValue = (
  value: unknown,
  options: MappingOptions,
  key?: string
): unknown => {
  const isListed = (list: string[] | undefined): boolean =>
    key !== undefined && (list ?? []).includes(key);

  if (typeof value === "string") {
    const isText = options.disableYText
      ? isListed(options.yTextKeys)
      : !isListed(options.atomicKeys);

    return isText ? new Y.Text(value) : value;
  }
  if (Array.isArray(value)) {
    const yarray = new Y.Array<unknown>();

    yarray.insert(0, Array.from(value, (element) => element ?? null)
      .filter((element) => typeof element !== "function")
      .map((element) =>
        isListed(options.jsonElementKeys) && typeof element === "object"
          ? referenceJson(element)
          : referenceValue(element, options)));

    return yarray;
  }
  if (isRecord(value)) {
    const ymap = new Y.Map<unknown>();

    Object.entries(value).forEach(([field, child]) => {
      if (!UNSAFE.includes(field) && typeof child !== "function") {
        ymap.set(field, referenceValue(child, options, field));
      }
    });

    return ymap;
  }

  return value;
};

const encode = (value: unknown): Uint8Array => {
  const doc = new Y.Doc();

  doc.clientID = 1;
  doc.getMap("store").set("root", value);

  return Y.encodeStateAsUpdate(doc);
};

const names = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"];
const keyArb = fc.constantFrom(...names, "constructor", "prototype");
const leafArb = fc.oneof(
  fc.string(),
  fc.integer(),
  fc.boolean(),
  fc.constantFrom(null, undefined, NaN, -0, () => 1)
);
const { record: recordArb, array: arrayArb } = fc.letrec<{
  record: Json;
  array: unknown[];
  value: unknown;
}>((tie) => ({
  "record": fc.dictionary(keyArb, tie("value"), { "maxKeys": 8 }),
  "array": fc.array(tie("value"), { "maxLength": 6 }),
  "value": fc.oneof(
    { "maxDepth": 4 },
    leafArb,
    tie("record"),
    tie("array")
  ),
}));
// Up to 12 names: both the scanned and the Set-backed lookup are exercised.
const listArb = fc.option(fc.subarray(names), { "nil": undefined });
const optionsArb: fc.Arbitrary<MappingOptions> = fc.record({
  "atomicKeys": listArb,
  "disableYText": fc.option(fc.boolean(), { "nil": undefined }),
  "yTextKeys": listArb,
  "jsonElementKeys": listArb,
});

/** Counts the element reads a scan (or a Set build) makes of a key list. */
const countReads = (list: string[]): { list: string[]; reads: () => number } => {
  let reads = 0;

  return {
    "list": new Proxy(list, {
      "get": (target, property, receiver): unknown => {
        if (typeof property === "string" && /^\d+$/u.test(property)) {
          reads = reads + 1;
        }

        return Reflect.get(target, property, receiver);
      },
    }),
    "reads": () => reads,
  };
};

const makeRows = (count: number): Json[] =>
  Array.from({ "length": count }, (_, id) => ({ id, "x": "x", "tags": [id] }));

describe("mapping a tree to Yjs types", () => {
  it("writes the same bytes as the reference converter", () => {
    fc.assert(fc.property(recordArb, optionsArb, (record, options) => {
      expect(encode(objectToYMap(record, options)))
        .toEqual(encode(referenceValue(record, options)));
    }));
    fc.assert(fc.property(
      arrayArb,
      optionsArb,
      fc.option(keyArb, { "nil": undefined }),
      (array, options, key) => {
        expect(encode(arrayToYArray(array, { ...options, key })))
          .toEqual(encode(referenceValue(array, options, key)));
      }
    ));
  });

  it("copies JSON elements like the reference, sharing nothing", () => {
    fc.assert(fc.property(arrayArb, (array) => {
      const json = toJsonElement(array);

      expect(json).toEqual(referenceJson(array));
      expect(json).not.toBe(array);
    }));
  });

  it("never writes into the array it converts", () => {
    const row = { "id": 1 };
    const array = Object.freeze([1, "text", row, [2]]) as unknown[];

    arrayToYArray(array);
    toJsonElement(array);
    expect(array).toEqual([1, "text", row, [2]]);
    expect(array[2]).toBe(row);
  });

  it.each([
    ["atomicKeys", false],
    ["yTextKeys", true],
    ["jsonElementKeys", false]
  ])("reads a long %s list a bounded number of times", (option, disableYText) => {
    const readsFor = (rows: number): number => {
      const counted = countReads(
        Array.from({ "length": 50 }, (_, index) => `key${index}`)
      );

      objectToYMap(
        { "rows": makeRows(rows) },
        { disableYText, [option]: counted.list }
      );

      return counted.reads();
    };

    expect(readsFor(100)).toBeGreaterThan(0);
    expect(readsFor(1000)).toBe(readsFor(100));
  });

  it("builds no entry tuples", () => {
    const entries = jest.spyOn(Object, "entries");

    try {
      objectToYMap(
        { "rows": makeRows(10), "json": makeRows(10) },
        { "jsonElementKeys": ["json"] }
      );
      expect(entries).not.toHaveBeenCalled();
    } finally {
      entries.mockRestore();
    }
  });

  it("converts an array too long to spread into call arguments", () => {
    const array = Array.from({ "length": 300000 }, (_, index) => index);
    const doc = new Y.Doc();

    doc.getMap("store").set("list", arrayToYArray(array));

    const list = doc.getMap("store").get("list") as Y.Array<number>;

    expect(list.length).toBe(array.length);
    expect(list.toArray().every((value, index) => value === index)).toBe(true);
    // The chunks are only a staging detail: one item holds the whole run.
    expect(doc.store.clients.get(doc.clientID)).toHaveLength(2);
  });
});
