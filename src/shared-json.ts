/* eslint-disable @typescript-eslint/no-use-before-define */
import * as yjs from "yjs";

/**
 * How values read for store state are made safe. Left out for an outbound
 * read, whose result is only diffed and holds exactly what toJSON() would.
 */
export interface InboundJsonRules {
  /** The `jsonElementKeys` mapping option. */
  readonly jsonElementKeys: readonly string[];
  /** Store-safe JSON of doc JSON stored under `key` (undefined for an array element). */
  readonly sanitize: (json: unknown, key: string | undefined) => unknown;
  /** Store-safe deep copy of doc JSON: for everything inside a listed array. */
  readonly copy: (json: unknown) => unknown;
}

/** Options for readSharedJson. */
export interface SharedJsonOptions {
  /** Set for a read that feeds store state: how fresh JSON is made safe. */
  rules?: InboundJsonRules;
  /** The key the value is stored under, if any. */
  key?: string;
}

const isDangerousKey = (key: string): boolean =>
  { return key === "__proto__" || key === "constructor" || key === "prototype" };

/** A record whose own keys are all there is to it: no class instance, no injected prototype. */
const isBareRecord = (value: unknown): value is Record<string, unknown> =>
  { return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype };

/**
 * Whether plain JSON stored in the doc and a state value are interchangeable.
 * Stricter than the differ on purpose (undefined is not null, 0 is not -0):
 * a reused reference must be what the doc holds, not only diff as equal. A
 * function, a class instance or a dangerous key never matches.
 */
const isSamePlainJson = (json: unknown, reference: unknown): boolean => {
  if (Array.isArray(json)) {
    return Array.isArray(reference) && json.length === reference.length &&
      json.every((item, index) => isSamePlainJson(item, reference[index]));
  }
  if (!isBareRecord(json)) {
    // null is the one primitive typeof calls an object; other objects never match here.
    return Object.is(json, reference) && (json === null || typeof json !== "object");
  }
  if (!isBareRecord(reference)) {
    return false;
  }

  const keys = Object.keys(json);

  return keys.length === Object.keys(reference).length && keys.every((key) => {
    return !isDangerousKey(key) && Object.hasOwn(reference, key) && isSamePlainJson(json[key], reference[key]);
  });
};

const toFreshJson = (
  json: unknown,
  rules: InboundJsonRules | undefined,
  key: string | undefined,
  isInListedArray: boolean
): unknown => {
  if (rules === undefined) {
    return json;
  }

  return isInListedArray ? rules.copy(json) : rules.sanitize(json, key);
};

/**
 * Same content, other identity. The array differ looks for shifted blocks by
 * object identity, so an element that shares its identity with the other
 * side AFTER the first difference could be paired up where toJSON() output
 * would not be, and yield another change list.
 */
const withOwnIdentity = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return [...value as unknown[]];
  }

  return isBareRecord(value) ? { ...value } : value;
};

const readArrayJson = (
  yarray: yjs.Array<unknown>,
  reference: readonly unknown[],
  rules: InboundJsonRules | undefined,
  isListed: boolean
): unknown[] => {
  let json: unknown[] | undefined;

  yarray.forEach((value, index) => {
    const other = reference[index];
    const read = readValueJson(value, other, rules, undefined, isListed);

    if (json !== undefined) {
      json.push(read === other ? withOwnIdentity(read) : read);
    } else if (index >= reference.length || !Object.is(read, other)) {
      json = reference.slice(0, index);
      json.push(read);
    }
  });

  if (json !== undefined) {
    return json;
  }

  return yarray.length === reference.length ? reference as unknown[] : reference.slice(0, yarray.length);
};

/** Whether every live, storable key of the map is one of `count` keys known to be in it. */
const hasOnlyKnownKeys = (ymap: yjs.Map<unknown>, count: number): boolean => {
  // _map also holds the tombstones of removed keys, so only an equal size is
  // conclusive; the public `size` allocates an iterator result per key.
  if (ymap._map.size === count) {
    return true;
  }

  let liveCount = 0;

  for (const [key, item] of ymap._map) {
    if (!item.deleted && !isDangerousKey(key)) {
      liveCount = liveCount + 1;
    }
  }

  return liveCount === count;
};

const readMapJson = (
  ymap: yjs.Map<unknown>,
  reference: Record<string, unknown>,
  rules: InboundJsonRules | undefined,
  isInListedArray: boolean
): Record<string, unknown> => {
  /*
   * Compare first, by the state's keys, and build only on a difference: this
   * runs for every record of the state, so the equal case must not allocate
   * closures or partial results. What the comparison read is kept for the
   * build below, or each level would read its changed child twice.
   */
  const referenceKeys = Object.keys(reference);
  let matchedCount = 0;
  let mismatchedRead: unknown;

  for (const key of referenceKeys) {
    const item = ymap._map.get(key);

    if (item === undefined || item.deleted || isDangerousKey(key)) {
      break;
    }

    // Y.Map#get, minus the array it allocates per nested shared type.
    const { content } = item;
    const value: unknown = content instanceof yjs.ContentType
      ? content.type
      : content.getContent()[item.length - 1];
    const other = reference[key];

    // Most fields are primitives: compare those without a call.
    mismatchedRead = typeof value === "object" && value !== null
      ? readValueJson(value, other, rules, key, isInListedArray)
      : value;
    if (!Object.is(mismatchedRead, other)) {
      break;
    }
    matchedCount = matchedCount + 1;
  }

  if (matchedCount === referenceKeys.length && hasOnlyKnownKeys(ymap, matchedCount)) {
    return reference;
  }

  const matchedKeys = new Set(referenceKeys.slice(0, matchedCount));
  const mismatchedKey = referenceKeys.at(matchedCount);
  const json: Record<string, unknown> = {};

  // In the doc's key order, like toJSON().
  ymap.forEach((value, key) => {
    // Only an inbound read gets here with one (see readValueJson): dropped.
    if (isDangerousKey(key)) {
      return;
    }
    if (matchedKeys.has(key)) {
      json[key] = reference[key];
    } else if (key === mismatchedKey) {
      json[key] = mismatchedRead;
    } else {
      const other = Object.hasOwn(reference, key) ? reference[key] : undefined;

      json[key] = readValueJson(value, other, rules, key, isInListedArray);
    }
  });

  return json;
};

/** The recursion of readSharedJson: positional, so a visited node allocates no options. */
const readValueJson = (
  value: unknown,
  reference: unknown,
  rules: InboundJsonRules | undefined,
  key: string | undefined,
  isInListedArray: boolean
): unknown => {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (value instanceof yjs.Array && Array.isArray(reference)) {
    const isListed = isInListedArray || (key !== undefined && rules?.jsonElementKeys.includes(key) === true);

    return readArrayJson(value as yjs.Array<unknown>, reference, rules, isListed);
  }
  if (value instanceof yjs.Map && isBareRecord(reference)) {
    const ymap = value as yjs.Map<unknown>;

    /*
     * toJSON() assigns a "__proto__" entry to the PROTOTYPE of its result.
     * An outbound read keeps that treatment as it is, by using it.
     */
    if (rules !== undefined || !(ymap.has("__proto__") || ymap.has("constructor") || ymap.has("prototype"))) {
      return readMapJson(ymap, reference, rules, isInListedArray);
    }
  }
  if (value instanceof yjs.AbstractType) {
    return toFreshJson(value.toJSON(), rules, key, isInListedArray);
  }

  return isSamePlainJson(value, reference) ? reference : toFreshJson(value, rules, key, isInListedArray);
};

/**
 * The JSON of a doc value, read next to the plain state value that mirrors
 * it: every subtree that equals its counterpart comes back as `reference`'s
 * own object, and JSON is built only for what differs.
 *
 * Why: both directions diff the doc's JSON against state, and nearly all of
 * it is equal. A toJSON() call allocated a copy of the whole state per flush
 * and per inbound batch only for the differ to walk it. Read this way an unchanged
 * subtree allocates no copy, and the differ stops at its identity.
 *
 * The result is structurally what `toJSON()` (made store-safe by `rules`, if
 * given) returns, so the change lists are the same. Nothing is mutated.
 *
 * @param value - A shared type, or plain JSON stored in one.
 * @param reference - The state value at the same place.
 * @param options - See {@link SharedJsonOptions}.
 * @returns `reference` when it equals the doc value, else its JSON.
 */
export const readSharedJson = (
  value: unknown,
  reference: unknown,
  { rules, key }: SharedJsonOptions = {}
): unknown => { return readValueJson(value, reference, rules, key, false) };
