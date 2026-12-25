/*
 * Inbound doc-JSON sanitize walk: one visit per container.
 *
 * The walk used to check a whole subtree for anything unsafe and, on a hit,
 * rebuild that level and start over on each child, so a safe container was
 * re-walked once per ancestor of an unsafe one: O(depth x size). With
 * `jsonElementKeys` that is the normal case, not the hostile one, because a
 * listed array (its elements must be copied) makes every ancestor count as
 * unsafe on every read.
 *
 * Pinned here: visits per container do not depend on the nesting depth,
 * untouched subtrees keep their identity, and the result matches a direct
 * transcription of the check-then-rebuild algorithm.
 */
import * as fc from "fast-check";
import { computeInboundState } from "./patching";

type Json = Record<string, unknown>;

const LISTED = ["list"];

/** The sanitized form of `json`: an insert into empty state keeps it by reference. */
const sanitize = (json: unknown): unknown =>
  computeInboundState<Json>({}, { "root": json }, { "jsonElementKeys": LISTED }).root;

/** Object.keys calls that receive `target` while `run` executes. */
const countKeyReads = (target: object, run: () => void): number => {
  const spy = jest.spyOn(Object, "keys");

  try {
    run();

    return spy.mock.calls.filter(([value]) => value === target).length;
  } finally {
    spy.mockRestore();
  }
};

/** `depth` records around one holding a safe sibling, then a listed array. */
const nest = (depth: number): { json: Json; sibling: Json } => {
  const sibling: Json = { "a": 1, "b": "two" };
  let json: Json = { sibling, "list": [{ "id": 1 }] };

  for (let level = 0; level < depth; level = level + 1) {
    json = { "child": json };
  }

  return { json, sibling };
};

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isDangerous = (key: string): boolean => ["__proto__", "constructor", "prototype"].includes(key);
const isLeaf = (value: unknown): boolean =>
  typeof value !== "object" || value === null || value instanceof Uint8Array && Object.hasOwn(value, "0");

/** Reference: whether nothing at or below `json` needs a rebuild. */
const referenceIsSafe = (json: unknown): boolean => {
  if (isLeaf(json)) {
    return true;
  }
  if (Array.isArray(json)) {
    return json.every(referenceIsSafe);
  }

  return Object.getPrototypeOf(json) === Object.prototype && Object.entries(json as Json).every(([key, value]) =>
    !isDangerous(key) && !(LISTED.includes(key) && Array.isArray(value)) && referenceIsSafe(value));
};

/** Reference: check the subtree, then rebuild this level and recurse. */
const referenceSanitize = (json: unknown, isCopying = false): unknown => {
  if (isLeaf(json) || !isCopying && referenceIsSafe(json)) {
    return json;
  }
  if (Array.isArray(json)) {
    return json.map((item) => referenceSanitize(item, isCopying));
  }

  return Object.fromEntries(Object.entries(json as Json)
    .filter(([key]) => !isDangerous(key))
    .map(([key, value]) =>
      [key, referenceSanitize(value, isCopying || LISTED.includes(key) && Array.isArray(value))]));
};

/** Every node's path with whether it is the input's own object there, and its prototype. */
const describeNodes = (output: unknown, input: unknown, path = "$"): unknown[] => {
  if (isLeaf(output)) {
    return [[path, output, output === input]];
  }

  const container = output as Json;

  return [
    [path, Array.isArray(output), Object.getPrototypeOf(output) === Object.prototype, output === input],
    ...Object.keys(container).flatMap((key) =>
      describeNodes(container[key], (input as Json)[key], `${path}.${key}`)),
  ];
};

/** Builds a record as Y.Map#toJSON does: assigning "__proto__" sets the prototype. */
const assignEntries = (entries: readonly (readonly [string, unknown])[]): Json => {
  const record: Json = {};

  for (const [key, value] of entries) {
    record[key] = value;
  }

  return record;
};

const key = fc.constantFrom("a", "b", "c", "list", "__proto__", "constructor", "prototype");
const { json: anyJson } = fc.letrec<{ json: unknown }>((tie) => ({
  "json": fc.oneof(
    { "maxDepth": 5 },
    fc.oneof(fc.integer(), fc.string(), fc.boolean(), fc.constant(null), fc.constant(Number.NaN),
      fc.uint8Array({ "minLength": 1, "maxLength": 3 })),
    fc.array(tie("json"), { "maxLength": 4 }),
    fc.array(fc.tuple(key, tie("json")), { "maxLength": 5 }).map(assignEntries),
  ),
}));

describe("inbound sanitize walk is a single copy-on-write pass", () => {
  it("visits a safe sibling of a listed array once, however deep it is nested", () => {
    const visits = [0, 4, 16, 64].map((depth) => {
      const { json, sibling } = nest(depth);

      return countKeyReads(sibling, () => { sanitize(json); });
    });

    expect(visits).toEqual([1, 1, 1, 1]);
  });

  it("returns safe JSON, and safe siblings of a rebuilt branch, by identity", () => {
    const safe = { "items": [{ "id": 1 }], "deep": { "x": { "y": [1, [2]] } } };
    const { json, sibling } = nest(1);
    const mixed = { safe, "rows": [safe, json] };
    const result = sanitize(mixed) as { safe: unknown; rows: [unknown, { child: Json }] };

    expect(sanitize(safe)).toBe(safe);
    expect(result).toEqual(mixed);
    expect(result).not.toBe(mixed);
    expect(result.safe).toBe(safe);
    expect(result.rows[0]).toBe(safe);
    expect(result.rows[1].child.sibling).toBe(sibling);
  });

  it("copies every container inside a listed array and leaves the input unchanged", () => {
    const element = { "id": 1, "tags": ["x"] };
    const json = { "child": { "list": [element] } };
    const [copied] = (sanitize(json) as typeof json).child.list;

    expect(copied).toEqual(element);
    expect(copied).not.toBe(element);
    expect(copied.tags).not.toBe(element.tags);
    expect(json.child.list[0]).toBe(element);
  });

  it("matches check-then-rebuild on random JSON, dangerous keys and injected prototypes included", () => {
    fc.assert(fc.property(anyJson, (json) => {
      expect(describeNodes(sanitize(json), json)).toEqual(describeNodes(referenceSanitize(json), json));
    }), { "numRuns": 500 });
  });
});
