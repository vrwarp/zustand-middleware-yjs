import * as yjs from "yjs";

/**
 * Options for mapping values to Yjs types.
 */
export interface MappingOptions {
  /** Keys that should be stored as primitive strings instead of Y.Text. */
  atomicKeys?: string[];
  /** If true, all strings are stored as primitive strings. */
  disableYText?: boolean;
  /** Keys that should be stored as Y.Text even if disableYText is true. */
  yTextKeys?: string[];
  /**
   * Keys whose arrays store their object and array elements as plain JSON
   * values (toJsonElement) instead of nested Y.Maps / Y.Arrays.
   */
  jsonElementKeys?: string[];
}

const isObject = (value: unknown): value is Record<string, unknown> => {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof yjs.AbstractType) &&
    !(value instanceof yjs.Doc)
  );
};

const isUnsafeKey = (key: string): boolean => {
  return key === "__proto__" || key === "constructor" || key === "prototype";
};

/** Lists up to this length are always scanned: a Set would not be faster. */
const SHORT_KEY_LIST = 8;

/** Scans of a longer list before a Set pays for itself. */
const SCANS_BEFORE_SET = 16;

/**
 * Membership in one option list. It lives for a single public call, so it can
 * never go stale if a caller mutates its option arrays between calls, and it
 * builds a Set only once a tree has asked often enough to pay for one (most
 * calls convert one small record).
 */
interface KeyLookup {
  list: string[];
  scans: number;
  set: Set<string> | null;
}

const createKeyLookup = (list: string[] | undefined): KeyLookup => {
  return { "list": list ?? [], "scans": 0, "set": null };
};

const hasKey = (lookup: KeyLookup, key: string): boolean => {
  if (lookup.set !== null) {
    return lookup.set.has(key);
  }
  if (lookup.list.length > SHORT_KEY_LIST) {
    if (lookup.scans >= SCANS_BEFORE_SET) {
      lookup.set = new Set(lookup.list);

      return lookup.set.has(key);
    }
    lookup.scans = lookup.scans + 1;
  }

  return lookup.list.includes(key);
};

/** The normalized options, shared by every container of one converted tree. */
interface TreeOptions {
  disableYText: boolean;
  /** The keys that decide Y.Text: yTextKeys or atomicKeys, by disableYText. */
  textKeys: KeyLookup;
  jsonElementKeys: KeyLookup;
}

const createTreeOptions = ({
  atomicKeys,
  disableYText = false,
  yTextKeys,
  jsonElementKeys,
}: MappingOptions): TreeOptions => {
  return {
    disableYText,
    "textKeys": createKeyLookup(disableYText ? yTextKeys : atomicKeys),
    "jsonElementKeys": createKeyLookup(jsonElementKeys),
  };
};

/**
 * Converts a string to a Y.Text object.
 *
 * @param value - The string to convert.
 * @returns A Y.Text object representing the string.
 */
export const stringToYText = (value: string): yjs.Text => new yjs.Text(value);

/**
 * The elements of an array as its Y.Array stores them: function elements are
 * dropped and `undefined` (including a hole in a sparse array) becomes `null`,
 * as in JSON — Y.Array.insert throws on `undefined`. The differ diffs against
 * this form, so change indices address it. Returns `array` itself when it
 * holds neither (the common case).
 *
 * @param array - The array to normalize.
 * @returns The elements as stored in a Y.Array.
 */
export const toYArrayElements = (array: unknown[]): unknown[] => {
  /*
   * An indexed loop: unlike some/filter it also visits holes (as undefined),
   * and it allocates nothing for a JSON-clean array (the differ calls this
   * for every array it diffs).
   */
  for (let index = 0; index < array.length; index = index + 1) {
    const value = array[index];

    if (value === undefined || typeof value === "function") {
      return Array.from(array, (element) => element ?? null)
        .filter((element) => typeof element !== "function");
    }
  }

  return array;
};

/**
 * The plain JSON form of a `jsonElementKeys` array element: exactly what
 * objectToYMap (or arrayToYArray) followed by toJSON() would read back, but
 * built without shared types. Own enumerable entries only; function values
 * and the keys "__proto__", "constructor" and "prototype" are skipped;
 * nested arrays are normalized like toYArrayElements; class instances (Date,
 * Uint8Array, ...) become records of their own entries; every other value is
 * kept as is, including undefined, NaN, Infinity and -0 (lib0 encodes all of
 * them).
 *
 * Storing exactly this form keeps an element diff-equal to the state it came
 * from (so an unchanged element is never rewritten), lets it round-trip
 * lib0's encoding unchanged (so the local doc holds what peers decode), and
 * shares no object with store state (so mutating state never mutates the
 * doc's content behind Yjs' back).
 *
 * @param value - The element to convert.
 * @returns A fresh plain JSON copy (or the primitive itself).
 */
export const toJsonElement = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    const elements = toYArrayElements(value);
    // A normalized array is already a fresh copy: convert it in place.
    const jsonArray = elements === value ? [...elements] : elements;

    for (let index = 0; index < jsonArray.length; index = index + 1) {
      jsonArray[index] = toJsonElement(jsonArray[index]);
    }

    return jsonArray;
  }
  if (!isObject(value)) {
    return value;
  }

  const json: Record<string, unknown> = {};

  for (const key of Object.keys(value)) {
    if (isUnsafeKey(key)) {
      continue;
    }

    const field = value[key];

    if (typeof field === "function") {
      continue;
    }
    json[key] = toJsonElement(field);
  }

  return json;
};

/**
 * Where a value is going to be stored.
 */
export interface ArrayPlacement {
  /** The Y.Map key it is stored under; none for an element of an array. */
  key?: string;
}

/**
 * Elements handed to one Y.Array.insert: on a type that is not in a doc yet,
 * yjs spreads them into call arguments, which overflows the stack for an
 * array of some 100k elements.
 */
const INSERT_CHUNK = 10000;

const writeArray = (
  array: unknown[],
  options: TreeOptions,
  isJsonElements: boolean
): yjs.Array<unknown> => {
  const yarray = new yjs.Array<unknown>();
  const elements = toYArrayElements(array);
  // insert copies what it is given, so primitives need no copy of their own.
  let mapped = elements;
  let index = 0;

  for (const value of elements) {
    let stored = value;

    if (typeof value === "string") {
      stored = options.disableYText ? value : stringToYText(value);
    } else if (typeof value === "object" && value !== null) {
      if (Array.isArray(value)) {
        stored = isJsonElements
          ? toJsonElement(value)
          : writeArray(value, options, false);
      } else if (isObject(value)) {
        stored = isJsonElements
          ? toJsonElement(value)
          // eslint-disable-next-line @typescript-eslint/no-use-before-define
          : writeMap(value, options);
      }
    }

    if (stored !== value) {
      // Never write into the caller's array: it is store state.
      if (mapped === array) {
        mapped = [...array];
      }
      mapped[index] = stored;
    }
    index = index + 1;
  }

  if (mapped.length <= INSERT_CHUNK) {
    yarray.insert(0, mapped);
  } else {
    for (let start = 0; start < mapped.length; start = start + INSERT_CHUNK) {
      yarray.insert(start, mapped.slice(start, start + INSERT_CHUNK));
    }
  }

  return yarray;
};

const writeMap = (
  object: Record<string, unknown>,
  options: TreeOptions
): yjs.Map<unknown> => {
  const ymap = new yjs.Map<unknown>();

  for (const key of Object.keys(object)) {
    if (isUnsafeKey(key)) {
      continue;
    }

    const value = object[key];

    if (typeof value === "function") {
      continue;
    }
    if (typeof value === "string") {
      const isListed = hasKey(options.textKeys, key);
      const isWantsYText = options.disableYText ? isListed : !isListed;

      ymap.set(key, isWantsYText ? stringToYText(value) : value);
    } else if (Array.isArray(value)) {
      ymap.set(
        key,
        writeArray(value, options, hasKey(options.jsonElementKeys, key))
      );
    } else if (isObject(value)) {
      ymap.set(key, writeMap(value, options));
    } else {
      ymap.set(key, value);
    }
  }

  return ymap;
};

/**
 * Converts an array to a Y.Array object.
 *
 * @param array - The array to convert.
 * @param mappingOptions - The mapping options, plus the key the array is
 * stored under: under a `jsonElementKeys` key, its object and array elements
 * are stored as plain JSON (toJsonElement) instead of nested shared types.
 * @returns A Y.Array object representing the array.
 */
export const arrayToYArray = (
  array: unknown[],
  {
    atomicKeys,
    disableYText,
    yTextKeys,
    jsonElementKeys,
    key,
  }: MappingOptions & ArrayPlacement = {}
): yjs.Array<unknown> => {
  const options = createTreeOptions({
    atomicKeys,
    disableYText,
    yTextKeys,
    jsonElementKeys,
  });

  return writeArray(
    array,
    options,
    key !== undefined && hasKey(options.jsonElementKeys, key)
  );
};

/**
 * Converts a YArray to a normal JavaScript array.
 *
 * @param yarray - The YArray to convert.
 * @returns A plain JavaScript array.
 */
export const yArrayToArray = (yarray: yjs.Array<unknown>): unknown[] => {
  return yarray.toJSON() as unknown[];
};

/**
 * Converts an object to a Y.Map object.
 *
 * @param object - The object to convert.
 * @param mappingOptions - The mapping options.
 * @returns A Y.Map object representing the object.
 */
export const objectToYMap = (
  object: Record<string, unknown>,
  {
    atomicKeys,
    disableYText,
    yTextKeys,
    jsonElementKeys,
  }: MappingOptions = {}
): yjs.Map<unknown> => {
  const options = createTreeOptions({
    atomicKeys,
    disableYText,
    yTextKeys,
    jsonElementKeys,
  });

  return writeMap(object, options);
};

/**
 * Converts a YMap to a normal JavaScript object.
 *
 * @param ymap - The YMap to convert.
 * @returns A plain JavaScript object.
 */
export const yMapToObject = (ymap: yjs.Map<unknown>): Record<string, unknown> => {
  return ymap.toJSON() as Record<string, unknown>;
};
