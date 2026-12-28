/* eslint-disable @typescript-eslint/no-use-before-define */
import { toYArrayElements } from "./mapping";
import { type Change,changeType } from "./types";

export type Diffable = string | unknown[] | Record<string, unknown>;

const isDiffable = (d: unknown): d is Diffable =>
  { return typeof d === "string" || (typeof d === "object" && d !== null) };

const isRecord = (d: unknown): d is Record<string, unknown> =>
  { return typeof d === "object" && d !== null && !Array.isArray(d) };

const isSameType = (a: unknown, b: unknown): boolean => {
  if (typeof a === "string" && typeof b === "string") {return true;}

  return (Array.isArray(a) && Array.isArray(b)) || (isRecord(a) && isRecord(b));
};

const isHighSurrogate = (code: number): boolean => code >= 0xD8_00 && code <= 0xDB_FF;

const isLowSurrogate = (code: number): boolean => code >= 0xDC_00 && code <= 0xDF_FF;

// eslint-disable-next-line @typescript-eslint/no-misused-spread -- code points, not graphemes: only a split surrogate pair corrupts a Y.Text
const toCodePoints = (text: string): string[] => [...text];

/**
 * SameValueZero: strict equality, except that NaN equals NaN. A NaN in state
 * round-trips through the doc as NaN, so with plain `!==` an unchanged NaN
 * would be re-written on every flush (clobbering concurrent remote edits) and
 * re-patched on every inbound batch. Unlike Object.is, 0 and -0 stay equal.
 */
const isSameValueZero = (a: unknown, b: unknown): boolean =>
  { return a === b || (Number.isNaN(a) && Number.isNaN(b)) };

/**
 * SameValueZero for an element of `a` and an element of `b`'s stored form
 * (toYArrayElements), where undefined is null: an undefined element of `a`
 * compares as null too. A Y.Array never holds undefined, but a plain JSON
 * value in the doc (ContentAny: a `jsonElementKeys` element, a foreign
 * writer's map value) keeps it inside its arrays, and compared as is it
 * would differ from every state, its own copy in state included.
 */
const isSameElement = (left: unknown, right: unknown): boolean =>
  { return isSameValueZero(left === undefined ? null : left, right) };

const hasCommonSubsequence = (a: string, b: string): boolean => {
  const alphabetOfB = new Set(b);

  for (const char of a) {
    if (alphabetOfB.has(char)) {
      return true;
    }
  }

  return false;
};

/**
 * How many diagonal steps one run of the O(NP) core may take. The cost is
 * quadratic in the edit distance, so a whole-text rewrite is unbounded
 * without it: a 4k-char one took ~0.5 s and ~600 MB of heap, only to
 * describe the new text as thousands of one-character edits, each a Yjs
 * item the doc keeps forever. Edits up to ~1,000 scattered characters stay
 * under it (about 10 ms and 12 MB at the limit).
 */
const MAX_TEXT_DIFF_STEPS = 1_000_000;

/**
 * Every pass of the differ also visits one diagonal per character the lengths
 * differ by, however small the edits are. This many passes over those do not
 * count against the budget: otherwise a few edited characters next to a large
 * paste would exhaust it, and the untouched text between them be rewritten.
 */
const FREE_LENGTH_PASSES = 16;

/**
 * Appends an insert to a text change list. In runs mode it extends the last
 * change when it continues that insert, as coalesceTextChanges would.
 */
const pushTextInsert = (changes: Change[], index: number, text: string, isRuns: boolean): void => {
  const last = isRuns ? changes.at(-1) : undefined;

  if (last?.[0] === changeType.insert && (last[1] as number) + (last[2] as string).length === index) {
    last[2] = (last[2] as string) + text;
  } else {
    changes.push([changeType.insert, index, text]);
  }
};

/**
 * Appends `count` deletes at one index to a text change list: one change that
 * carries the count in runs mode, else one change per UTF-16 unit.
 */
const pushTextDelete = (changes: Change[], index: number, count: number, isRuns: boolean): void => {
  if (!isRuns) {
    for (let unit = 0; unit < count; unit = unit + 1) {
      changes.push([changeType.delete, index, undefined]);
    }

    return;
  }

  const last = changes.at(-1);

  if (last?.[0] === changeType.delete && last[1] === index) {
    last[2] = (last[2] as number) + count;
  } else {
    changes.push([changeType.delete, index, count]);
  }
};

/**
 * An adaptation of Wu et al. O(NP) text diff over code points, or over any
 * coarser tokens. Emitted indices are UTF-16 offsets (what Y.Text and
 * String#slice index by), so a surrogate pair is inserted whole and deleted
 * as two single-unit deletes at one index — never split, which Y.Text would
 * turn into two U+FFFD.
 *
 * Returns undefined when it would take more than MAX_TEXT_DIFF_STEPS (plus
 * the FREE_LENGTH_PASSES).
 */
const diffTextInternal = (
  a: string[],
  b: string[],
  isReversed: boolean,
  isRuns: boolean
): Change[] | undefined => {
  const m = a.length;
  const n = b.length;
  // One slot of padding on each side: the outermost diagonals read a
  // neighbour that no step has reached.
  const offset = m + 1;
  const delta = n - m;
  const size = m + n + 3;
  const maxPoints = MAX_TEXT_DIFF_STEPS + FREE_LENGTH_PASSES * delta;

  const frontierPoints = new Int32Array(size).fill(-1);
  const path = new Int32Array(size).fill(-1);

  /*
   * One [x, y, previous point] triple per step, flat in a typed array: an
   * object per step was the bulk of the differ's memory (~5x this).
   */
  let points = new Int32Array(3 * 256);
  let pointCount = 0;

  const snake = (snakeK: number, snakeP: number, snakeQ: number): number => {
    let innerY = Math.max(snakeP, snakeQ);
    let innerX = innerY - snakeK;

    while (innerX < m && innerY < n && a[innerX] === b[innerY]) {
      innerX = innerX + 1;
      innerY = innerY + 1;
    }

    const base = pointCount * 3;

    if (base === points.length) {
      // Sized from what is used, not from the last size: a growth check that
      // fires on every step (mutation testing makes two such) then fails at
      // once instead of doubling until the machine is out of memory.
      const grown = new Int32Array(base * 2);

      grown.set(points);
      points = grown;
    }

    points[base] = innerX;
    points[base + 1] = innerY;
    points[base + 2] = snakeP > snakeQ ? path[snakeK + offset - 1] : path[snakeK + offset + 1];
    path[snakeK + offset] = pointCount;
    pointCount = pointCount + 1;

    return innerY;
  };

  let loopP = -1;

  do {
    if (pointCount > maxPoints) {
      return undefined;
    }

    loopP = loopP + 1;
    for (let k = -loopP; k < delta; k = k + 1) {
      frontierPoints[k + offset] = snake(
        k,
        frontierPoints[k + offset - 1] + 1,
        frontierPoints[k + offset + 1]
      );
    }
    for (let k = delta + loopP; k > delta; k = k - 1) {
      frontierPoints[k + offset] = snake(
        k,
        frontierPoints[k + offset - 1] + 1,
        frontierPoints[k + offset + 1]
      );
    }
    frontierPoints[delta + offset] = snake(
      delta,
      frontierPoints[delta + offset - 1] + 1,
      frontierPoints[delta + offset + 1]
    );
  } while (frontierPoints[delta + offset] !== n);

  // The points on the edit path, last one first.
  const editPath: number[] = [];

  for (let point = path[delta + offset]; point !== -1; point = points[point * 3 + 2]) {
    editPath.push(point);
  }

  const changeList: Change[] = [];
  let curX = 0;
  let curY = 0;
  let curIndex = 0;

  const insertChar = (char: string): void => {
    pushTextInsert(changeList, curIndex, char, isRuns);
    curIndex = curIndex + char.length;
  };

  const deleteChar = (char: string): void => {
    pushTextDelete(changeList, curIndex, char.length, isRuns);
  };

  for (let i = editPath.length - 1; i >= 0; i = i - 1) {
    const pointX = points[editPath[i] * 3];
    const pointY = points[editPath[i] * 3 + 1];

    while (curX <= pointX || curY <= pointY) {
      if (pointY - pointX > curY - curX) {
        if (isReversed) {
          deleteChar(b[curY - 1]);
        } else {
          insertChar(b[curY - 1]);
        }
        curY = curY + 1;
      } else if (pointY - pointX < curY - curX) {
        if (isReversed) {
          insertChar(a[curX - 1]);
        } else {
          deleteChar(a[curX - 1]);
        }
        curX = curX + 1;
      } else {
        // The first step leaves the virtual start (0, 0) and matches nothing.
        if (curX > 0) {
          curIndex = curIndex + a[curX - 1].length;
        }
        curX = curX + 1;
        curY = curY + 1;
      }
    }
  }

  return changeList;
};

/** The change list that deletes all of `a`, then inserts all of `b`. */
const replaceText = (a: string, b: string, isRuns: boolean): Change[] => {
  const changes: Change[] = [];

  if (a !== "") {
    pushTextDelete(changes, 0, a.length, isRuns);
  }
  if (b === "") {
    return changes;
  }
  if (isRuns) {
    changes.push([changeType.insert, 0, b]);

    return changes;
  }

  let index = 0;

  for (const char of b) {
    changes.push([changeType.insert, index, char]);
    index = index + char.length;
  }

  return changes;
};

/** Diffs two texts split into the given tokens (see diffTextInternal). */
const diffTokens = (aTokens: string[], bTokens: string[], isRuns: boolean): Change[] | undefined => {
  const isReverse = aTokens.length >= bTokens.length;

  return isReverse
    ? diffTextInternal(bTokens, aTokens, isReverse, isRuns)
    : diffTextInternal(aTokens, bTokens, isReverse, isRuns);
};

/** Words with the whitespace after them: concatenated, they are the text. */
const toWords = (text: string): string[] => text.match(/\S+\s*|\s+/gu) ?? [];

const getChangesTextInner = (a: string, b: string, isRuns: boolean): Change[] => {
  // A pure insertion or deletion needs neither the alphabet nor the core.
  if (a === "" || b === "" || !hasCommonSubsequence(a, b)) {
    return replaceText(a, b, isRuns);
  }

  /*
   * An edit too large to describe per character is described per word, which
   * still leaves untouched passages (and a peer's concurrent edits in them)
   * alone, and a rewrite too large even for that replaces the window.
   */
  return diffTokens(toCodePoints(a), toCodePoints(b), isRuns) ??
    diffTokens(toWords(a), toWords(b), isRuns) ??
    replaceText(a, b, isRuns);
};

const getChangesText = (a: string, b: string, isRuns: boolean): Change[] => {
  if (a === b) {
    return [];
  }

  /*
   * Trim the common prefix and suffix before diffing so the O(NP) algorithm
   * (and its O(m + n) frontier allocations) run only on the edited window.
   * A small edit inside a large string costs O(edit) instead of O(m + n).
   * The prefix is untouched by every emitted change, so shifting the change
   * indices by the prefix length reproduces whole-string coordinates exactly.
   */
  const maxPrefix = Math.min(a.length, b.length);
  let prefix = 0;

  while (prefix < maxPrefix && a.charCodeAt(prefix) === b.charCodeAt(prefix)) {
    prefix = prefix + 1;
  }

  // Trimming compares UTF-16 code units, so keep both window edges off the
  // middle of a surrogate pair (emoji sharing a high surrogate, e.g. 😀/😁).
  if (prefix > 0 && isHighSurrogate(a.charCodeAt(prefix - 1))) {
    prefix = prefix - 1;
  }

  const maxSuffix = maxPrefix - prefix;
  let suffix = 0;

  while (
    suffix < maxSuffix &&
    a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)
  ) {
    suffix = suffix + 1;
  }

  if (suffix > 0 && isLowSurrogate(a.charCodeAt(a.length - suffix))) {
    suffix = suffix - 1;
  }

  const changes = getChangesTextInner(
    a.slice(prefix, a.length - suffix),
    b.slice(prefix, b.length - suffix),
    isRuns
  );

  if (prefix === 0) {
    return changes;
  }

  for (const change of changes) {
    change[1] = (change[1] as number) + prefix;
  }

  return changes;
};

/** Equality of two values held by a pair of records or arrays being compared. */
const isEqualValueForDiff = (left: unknown, right: unknown): boolean =>
  { return isSameValueZero(left, right) ||
    (isDiffable(left) && isDiffable(right) && isSameType(left, right) && isDeepEqualForDiff(left, right)) };

/**
 * Array half of isDeepEqualForDiff: `a` against the stored form of `b`
 * (toYArrayElements), computed on the fly instead of converting `b`. A
 * function element of `b` is dropped, and an undefined one, a hole included,
 * is null. An undefined element of `a` compares as null too (see
 * isSameElement).
 */
const isArrayEqualForDiff = (a: unknown[], b: unknown[]): boolean => {
  // The stored form is never longer than `b`.
  if (a.length > b.length) {
    return false;
  }

  let aIndex = 0;

  /*
   * An indexed loop, as getArrayChanges walks `a`: every() skips the holes
   * of a sparse `a` (inbound, `a` is the store's state and `b` the doc), so
   * a remote write into a slot the state holds as a hole compared equal and
   * was dropped. entries() would allocate a tuple per element.
   */
  // eslint-disable-next-line unicorn/no-for-loop -- holes must be visited (see above)
  for (let index = 0; index < b.length; index = index + 1) {
    const right = b[index];

    if (typeof right === "function") {
      continue;
    }
    if (aIndex >= a.length || !isEqualValueForDiff(a[aIndex] ?? null, right ?? null)) {
      return false;
    }
    aIndex = aIndex + 1;
  }

  return aIndex === a.length;
};

/**
 * Record half of isDeepEqualForDiff. Values are compared before the key sets
 * are fully matched, so an unequal pair (most of what the array lookahead
 * compares) stops at its first difference. Membership of a's keys needs a
 * pass of its own only when the counts differ: with equally many, all of b's
 * keys being in `a` means there are no others.
 */
const isRecordEqualForDiff = (a: Record<string, unknown>, b: Record<string, unknown>): boolean => {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);

  if (
    aKeys.length !== bKeys.length &&
    !aKeys.every((property) => Object.hasOwn(b, property) || a[property] instanceof Function)
  ) {
    return false;
  }

  return bKeys.every((property) => {
    return Object.hasOwn(a, property) && isEqualValueForDiff(a[property], b[property]);
  });
};

/**
 *
 * Early-exit deep equality with the exact semantics of
 * `getChanges(a, b).length === 0` for same-type diffable pairs, without
 * building change lists. Mirrors getChanges' quirks on purpose: a
 * function-valued key missing from `b` does not count as a difference,
 * `b`'s array elements compare in their stored form (toYArrayElements) and
 * an undefined array element of `a` as null (isSameElement), and
 * non-diffable values compare by isSameValueZero (so an unchanged NaN is
 * equal, and 0 equals -0).
 *
 * Hot path: this runs for every element of every diffed array and every key
 * of every diffed record. Primitives (most fields) are settled before any
 * type classification, and nothing is allocated but the two key arrays.
 */
export const isDeepEqualForDiff = (a: unknown, b: unknown): boolean => {
  if (isSameValueZero(a, b)) {
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return isArrayEqualForDiff(a, b);
  }

  return isRecord(a) && isRecord(b) && isRecordEqualForDiff(a, b);
};

/**
 * Length of the run of consecutive matching elements (strict or deep
 * equality, as in the array lookahead) starting at a[aStart] and b[bStart],
 * capped at `limit`.
 */
const getMatchingRunLength = (
  a: unknown[],
  b: unknown[],
  aStart: number,
  bStart: number,
  limit: number
): number => {
  let length = 0;

  while (length < limit && aStart + length < a.length && bStart + length < b.length) {
    const left = a[aStart + length];
    const right = b[bStart + length];

    if (
      !isSameElement(left, right) &&
      !(isDiffable(left) && isDiffable(right) && isSameType(left, right) && isDeepEqualForDiff(left, right))
    ) {
      break;
    }
    length = length + 1;
  }

  return length;
};

/**
 * Whether a block shift found for the mismatch at a[index] / b[bIndex] (the
 * elements in between inserted or deleted so that alignment resumes at
 * a[aStart] ~ b[bStart]) beats replacing a[index] in place, which resumes
 * alignment at a[index + 1] ~ b[bIndex + 1].
 *
 * A far match is only evidence of a shift. With duplicate values (null, 0,
 * equal objects) one is easy to find, and taking it deletes and re-inserts
 * elements nobody changed: their shared types are tombstoned and recreated,
 * so a concurrent remote edit to them is lost, and concurrent edits to
 * neighbouring slots merge into the wrong length. So when the next elements
 * already line up, the shift wins only if it lines up a longer run than the
 * replacement does, or an equally long run that also brings the remaining
 * lengths of `a` and `b` closer (as a head removal before a run of
 * duplicates does). Only called on a mismatch, at most 2 × `limit`
 * comparisons.
 */
const isShiftPreferredOverReplace = (
  a: unknown[],
  b: unknown[],
  index: number,
  bIndex: number,
  aStart: number,
  bStart: number,
  limit: number
): boolean => {
  const replaceRun = getMatchingRunLength(a, b, index + 1, bIndex + 1, limit);

  if (replaceRun === 0) {
    return true;
  }

  const shiftRun = getMatchingRunLength(a, b, aStart, bStart, limit);

  if (shiftRun !== replaceRun) {
    return shiftRun > replaceRun;
  }

  const replaceImbalance = Math.abs((a.length - index) - (b.length - bIndex));
  const shiftImbalance = Math.abs((a.length - aStart) - (b.length - bStart));

  return shiftImbalance < replaceImbalance;
};

/**
 * How record and array diffs describe an unequal pair of NESTED strings (a
 * top-level string pair is always diffed: that is the Y.Text diff
 * patchSharedType applies).
 *
 * - `"diff"` (default): a pending change carrying the character-level diff.
 * - `"defer"`: a pending change carrying deferredTextDiff, for the
 * outbound applier, which never reads a nested string's list: a primitive
 * string is written whole, and a Y.Text child is diffed by its own
 * patchSharedType call.
 * - `"update"`: an update change carrying the new string, for the inbound
 * state applier, where applying the diff only rebuilds that same string.
 *
 * Both skip the O(NP) text diff, which is quadratic in the edit distance:
 * replacing a 4k-char string cost ~0.5 s and ~600 MB of heap per diff.
 */
export type NestedStringMode = "diff" | "defer" | "update";

/**
 * Stands in for the text diff of a nested string pair under
 * `nestedStrings: "defer"`. A unique symbol rather than an empty list: it
 * must never be applied as changes, and iterating it throws instead of
 * silently applying nothing.
 */
export const deferredTextDiff = Symbol("deferredTextDiff");

/**
 * The change for an unequal pair of nested strings under a mode that does
 * not diff them (see NestedStringMode).
 */
const getNestedStringChange = (
  key: string | number,
  value: string,
  nestedStrings: Exclude<NestedStringMode, "diff">
): Change => {
  return nestedStrings === "defer"
    ? [changeType.pending, key, deferredTextDiff]
    : [changeType.update, key, value];
};

/**
 * Options for array diffing.
 */
interface ArrayDiffOptions {
  /** The caller's previous state for the same array (alignment hint). */
  previousA?: unknown[];
  /** How unequal string elements are described (see NestedStringMode). */
  nestedStrings?: NestedStringMode;
}

/** How far ahead on either side getArrayChanges looks for a deep-equal match. */
const LOOKAHEAD_WINDOW = 10;
/** The identity scan's budget floor, and its allowance per element of both arrays. */
const MIN_IDENTITY_SCAN_BUDGET = 1_000;
const IDENTITY_SCAN_BUDGET_PER_ELEMENT = 4;
/** Elements a block shift found by deep equality must line up. */
const MIN_BLOCK_SHIFT_RUN = 3;
/** Deep-equality scans past the lookahead window that one array diff may make. */
const MAX_DISTANT_SCANS = 2;

/**
 * Length of the common suffix of a[aStart...] and b[bStart...], by the same
 * equality as the array lookahead.
 */
const getMatchingSuffixLength = (
  a: unknown[],
  b: unknown[],
  aStart: number,
  bStart: number
): number => {
  const limit = Math.min(a.length - aStart, b.length - bStart);
  let length = 0;

  while (
    length < limit &&
    getMatchingRunLength(a, b, a.length - 1 - length, b.length - 1 - length, 1) === 1
  ) {
    length = length + 1;
  }

  return length;
};

/**
 * Whether resuming at a[aStart] ~ b[bStart] lines up a run rather than one
 * stray equal element, as a shuffled or rebuilt array would offer.
 */
const isBlockShift = (a: unknown[], b: unknown[], aStart: number, bStart: number): boolean => {
  const required = Math.min(MIN_BLOCK_SHIFT_RUN, a.length - aStart, b.length - bStart);

  return getMatchingRunLength(a, b, aStart, bStart, required) === required;
};

/** Whether one of the next elements is equal at its own position: an in-place edit. */
const isResumedInPlace = (a: unknown[], b: unknown[], index: number, bIndex: number): boolean => {
  for (let step = 1; step <= LOOKAHEAD_WINDOW; step = step + 1) {
    if (getMatchingRunLength(a, b, index + step, bIndex + step, 1) === 1) {
      return true;
    }
  }

  return false;
};

/**
 * Finds the nearest block shift past the lookahead window by deep equality:
 * how many elements of `a` to delete (positive) or of `b` to insert
 * (negative), or 0 when none is found within `maxDistance`. The run must be
 * complete: one stray match near an end would replace all but one element.
 */
const findDistantShift = (
  a: unknown[],
  b: unknown[],
  index: number,
  bIndex: number,
  maxDistance: number
): number => {
  for (let distance = LOOKAHEAD_WINDOW + 1; distance <= maxDistance; distance = distance + 1) {
    if (
      index + distance < a.length &&
      getMatchingRunLength(a, b, index + distance, bIndex, MIN_BLOCK_SHIFT_RUN) === MIN_BLOCK_SHIFT_RUN &&
      isShiftPreferredOverReplace(a, b, index, bIndex, index + distance, bIndex, LOOKAHEAD_WINDOW)
    ) {
      return distance;
    }
    if (
      bIndex + distance < b.length &&
      getMatchingRunLength(a, b, index, bIndex + distance, MIN_BLOCK_SHIFT_RUN) === MIN_BLOCK_SHIFT_RUN &&
      isShiftPreferredOverReplace(a, b, index, bIndex, index, bIndex + distance, LOOKAHEAD_WINDOW)
    ) {
      return -distance;
    }
  }

  return 0;
};

const getArrayChanges = (
  a: unknown[],
  b: unknown[],
  { previousA, nestedStrings = "diff" }: ArrayDiffOptions = {}
): Change[] => {
  const changeList: Change[] = [];
  let finalIndices = 0;
  let bOffset = 0;

  /*
   * Beyond the deep-equality window, block shifts are still detectable at
   * pointer-comparison cost: immutable-update splices (slice/filter/concat)
   * preserve the identity of the surviving elements, so a head/mid block
   * removal or insertion larger than the window shows up as the SAME object
   * reference further along the other side. Without this, e.g. trimming a
   * 500-element array to its last 300 (a 200-element head removal) degrades
   * into ~300 element-wise rewrites — hundreds of Yjs items and kilobytes of
   * update payload for what is really one range delete.
   *
   * Two scan modes, both identity-only (never deep equality — that would be
   * O(n²) in subtree size) and budgeted so arrays sharing no identities
   * (fully rebuilt every write) stop scanning and keep the legacy behavior:
   *
   * - Direct: `a` itself shares references with `b` (state-vs-state diffs).
   * - Hinted: `a` is a fresh `toJSON()` snapshot (shares nothing with `b`),
   *   but `previousA` — the caller's previous STATE for the same array —
   *   does. `previousA` mirrors `a` positionally whenever the doc reflects
   *   the last flush, so an identity hit in `previousA` proposes a shift
   *   that ONE deep-equality check against `a` then confirms (or rejects,
   *   falling back to the legacy element-wise path — concurrent remote
   *   edits make the confirm fail, never a wrong emit).
   */
  let identityScanBudget = Math.max(
    MIN_IDENTITY_SCAN_BUDGET,
    IDENTITY_SCAN_BUDGET_PER_ELEMENT * (a.length + b.length)
  );

  /*
   * Without shared identities (`a` is a fresh toJSON() snapshot and there is
   * no hint: every default-mode flush, nested array and inbound patch) a
   * block splice is found from the other end: once everything left on the
   * shorter side is common suffix, the length difference IS the splice. No
   * smaller change list exists, so it is taken before the lookahead can
   * settle for a duplicate. Measured once, at the first mismatch where the
   * remaining lengths differ (-1: not yet): one comparison when the last
   * elements differ, and what it does walk the main loop then skips.
   */
  let suffixLength = -1;

  /*
   * A splice at one end combined with a change at the other (a log trimmed in
   * bursts while it is appended to) has neither a common suffix nor the
   * length difference as its distance. Without identities only a
   * deep-equality scan finds it, so the diff can afford this many: a rebuilt
   * array would otherwise scan the rest at every element.
   */
  let distantScansLeft = MAX_DISTANT_SCANS;

  for (let index = 0; index < a.length; index = index + 1) {
    const value = a[index];
    const bIndex = index + bOffset;
    // Positive: `a` has that many elements too many. Negative: too few.
    const surplus = (a.length - index) - (b.length - bIndex);

    if (surplus === 0 && a.length - index <= suffixLength) {
      // Aligned, and the rest was compared already.
      finalIndices = b.length;
      break;
    }

    if (bIndex >= b.length) {
      /*
       * Trailing-block deletes. Once b is exhausted, no later element of `a`
       * can match (the lookahead needs b elements), so EVERY remaining element
       * of `a` is deleted — this branch is terminal. Emit the whole block at
       * this one fixed index: applying a delete at a fixed index repeatedly
       * removes consecutive elements (each removal shifts the next one into
       * place), which is exactly the trailing block, and the fixed index lets
       * the Y.Array applier coalesce the block into a single range delete
       * instead of N tombstone-walking single deletes.
       */
      for (let rest = index; rest < a.length; rest = rest + 1) {
        changeList.push([changeType.delete, bIndex, undefined]);
      }
      break;
    }

    let isMatchFound = false;
    // Set when the nearest shift loses to an in-place replacement (see
    // isShiftPreferredOverReplace); the replacement below then runs directly.
    let isReplacePreferred = false;
    // Set when only the common suffix is left on the shorter side.
    let isSplice = false;

    for (let k = 0; k <= LOOKAHEAD_WINDOW; k = k + 1) {
      if (bIndex + k < b.length) {
        const bValue = b[bIndex + k];
        const isStrictMatch = isSameElement(value, bValue);
        const isDeepMatch =
          !isStrictMatch &&
          isDiffable(value) &&
          isDiffable(bValue) &&
          isSameType(value, bValue)
            ? isDeepEqualForDiff(value, bValue)
            : false;

        if (isStrictMatch || isDeepMatch) {
          if (k > 0) {
            if (!isShiftPreferredOverReplace(a, b, index, bIndex, index, bIndex + k, LOOKAHEAD_WINDOW)) {
              isReplacePreferred = true;
              break;
            }
            for (let insertIdx = 0; insertIdx < k; insertIdx = insertIdx + 1) {
              changeList.push([changeType.insert, bIndex + insertIdx, b[bIndex + insertIdx]]);
            }
            finalIndices = finalIndices + k + 1;
            bOffset = bOffset + k;
          } else {
            finalIndices = finalIndices + 1;
          }
          isMatchFound = true;
          break;
        }
      }

      if (k === 0 && surplus !== 0) {
        if (suffixLength === -1) {
          suffixLength = getMatchingSuffixLength(a, b, index, bIndex);
        }
        if (Math.min(a.length - index, b.length - bIndex) <= suffixLength) {
          isSplice = true;
          break;
        }
      }

      if (k > 0 && index + k < a.length) {
        const nextA = a[index + k];
        const isStrictMatch = isSameElement(nextA, b[bIndex]);
        const isDeepMatch =
          !isStrictMatch &&
          isDiffable(nextA) &&
          isDiffable(b[bIndex]) &&
          isSameType(nextA, b[bIndex])
            ? isDeepEqualForDiff(nextA, b[bIndex])
            : false;

        if (isStrictMatch || isDeepMatch) {
          if (!isShiftPreferredOverReplace(a, b, index, bIndex, index + k, bIndex, LOOKAHEAD_WINDOW)) {
            isReplacePreferred = true;
            break;
          }
          for (let deleteIdx = 0; deleteIdx < k; deleteIdx = deleteIdx + 1) {
            changeList.push([changeType.delete, bIndex, undefined]);
          }
          index = index + (k - 1);
          bOffset = bOffset - k;
          isMatchFound = true;
          break;
        }
      }
    }

    if (isMatchFound) {
      continue;
    }

    if (isSplice) {
      // One fixed index for the deletes, as in the trailing-block branch.
      for (let rest = 0; rest < surplus; rest = rest + 1) {
        changeList.push([changeType.delete, bIndex, undefined]);
      }
      for (let rest = bIndex; rest < bIndex - surplus; rest = rest + 1) {
        changeList.push([changeType.insert, rest, b[rest]]);
      }
      finalIndices = b.length;
      break;
    }

    /*
     * A splice combined with in-place edits further on (one near the end
     * defeats the suffix check above) still resumes at the distance the
     * remaining lengths differ by, so that one distance is worth a
     * deep-equality probe. The scan below covers it only by identity.
     */
    if (!isReplacePreferred && Math.abs(surplus) > LOOKAHEAD_WINDOW) {
      const aStart = index + Math.max(surplus, 0);
      const bStart = bIndex + Math.max(-surplus, 0);

      if (
        isBlockShift(a, b, aStart, bStart) &&
        isShiftPreferredOverReplace(a, b, index, bIndex, aStart, bStart, LOOKAHEAD_WINDOW)
      ) {
        for (let deleteIdx = 0; deleteIdx < surplus; deleteIdx = deleteIdx + 1) {
          changeList.push([changeType.delete, bIndex, undefined]);
        }
        for (let insertIdx = bIndex; insertIdx < bStart; insertIdx = insertIdx + 1) {
          changeList.push([changeType.insert, insertIdx, b[insertIdx]]);
        }
        // Both sides resume at aStart ~ bStart, past the confirmed match.
        finalIndices = bStart + 1;
        bOffset = bStart - aStart;
        index = aStart;
        continue;
      }
    }

    // Extended identity scan (see identityScanBudget above): look past the
    // deep-equality window for a strict-identity alignment on either side,
    // and take the shorter shift when both exist. A shift it finds must
    // still beat an in-place replacement, like the in-window ones.
    if (!isReplacePreferred && identityScanBudget > 0) {
      const bTarget = b[bIndex];
      let deleteShift = -1;

      for (
        let j = index + LOOKAHEAD_WINDOW + 1;
        j < a.length && identityScanBudget > 0;
        j = j + 1
      ) {
        identityScanBudget = identityScanBudget - 1;
        if (a[j] === bTarget) {
          deleteShift = j - index;
          break;
        }
      }

      if (deleteShift === -1 && previousA !== undefined) {
        // Hinted mode: propose the shift from the previous state's
        // identities, then confirm the proposal against `a` itself.
        for (
          let j = index + LOOKAHEAD_WINDOW + 1;
          j < previousA.length && identityScanBudget > 0;
          j = j + 1
        ) {
          identityScanBudget = identityScanBudget - 1;
          if (previousA[j] === bTarget) {
            if (
              j < a.length &&
              isDiffable(a[j]) &&
              isDiffable(bTarget) &&
              isSameType(a[j], bTarget) &&
              isDeepEqualForDiff(a[j], bTarget)
            ) {
              deleteShift = j - index;
            }
            break;
          }
        }
      }

      let insertShift = -1;

      for (
        let j = bIndex + LOOKAHEAD_WINDOW + 1;
        j < b.length && identityScanBudget > 0;
        j = j + 1
      ) {
        identityScanBudget = identityScanBudget - 1;
        if (b[j] === value) {
          insertShift = j - bIndex;
          break;
        }
      }

      if (insertShift === -1 && previousA !== undefined && index < previousA.length) {
        // Hinted mode, insertion side: the current a-element's previous-state
        // twin found further along b proposes an insert block; one deep
        // equality against `a` confirms it.
        const prevTwin = previousA[index];

        if (prevTwin !== undefined || index in previousA) {
          for (
            let j = bIndex + LOOKAHEAD_WINDOW + 1;
            j < b.length && identityScanBudget > 0;
            j = j + 1
          ) {
            identityScanBudget = identityScanBudget - 1;
            if (b[j] === prevTwin) {
              if (
                isDiffable(value) &&
                isDiffable(b[j]) &&
                isSameType(value, b[j]) &&
                isDeepEqualForDiff(value, b[j])
              ) {
                insertShift = j - bIndex;
              }
              break;
            }
          }
        }
      }

      if (
        deleteShift !== -1 &&
        (insertShift === -1 || deleteShift <= insertShift) &&
        isShiftPreferredOverReplace(a, b, index, bIndex, index + deleteShift, bIndex, LOOKAHEAD_WINDOW)
      ) {
        // Mirror of the in-window delete branch with k = deleteShift.
        for (let deleteIdx = 0; deleteIdx < deleteShift; deleteIdx = deleteIdx + 1) {
          changeList.push([changeType.delete, bIndex, undefined]);
        }
        index = index + (deleteShift - 1);
        bOffset = bOffset - deleteShift;
        continue;
      }

      if (
        insertShift !== -1 &&
        isShiftPreferredOverReplace(a, b, index, bIndex, index, bIndex + insertShift, LOOKAHEAD_WINDOW)
      ) {
        // Mirror of the in-window insert branch with k = insertShift.
        for (let insertIdx = 0; insertIdx < insertShift; insertIdx = insertIdx + 1) {
          changeList.push([changeType.insert, bIndex + insertIdx, b[bIndex + insertIdx]]);
        }
        finalIndices = finalIndices + insertShift + 1;
        bOffset = bOffset + insertShift;
        continue;
      }
    }

    if (!isReplacePreferred && distantScansLeft > 0) {
      const maxDistance = Math.max(a.length - index, b.length - bIndex) - 1;

      if (maxDistance > LOOKAHEAD_WINDOW && !isResumedInPlace(a, b, index, bIndex)) {
        distantScansLeft = distantScansLeft - 1;

        const shift = findDistantShift(a, b, index, bIndex, maxDistance);

        if (shift !== 0) {
          const bStart = bIndex + Math.max(-shift, 0);

          for (let deleteIdx = 0; deleteIdx < shift; deleteIdx = deleteIdx + 1) {
            changeList.push([changeType.delete, bIndex, undefined]);
          }
          for (let insertIdx = bIndex; insertIdx < bStart; insertIdx = insertIdx + 1) {
            changeList.push([changeType.insert, insertIdx, b[insertIdx]]);
          }
          // Both sides resume past the confirmed match, as above.
          finalIndices = bStart + 1;
          index = index + Math.max(shift, 0);
          bOffset = bStart - index;
          continue;
        }
      }
    }

    if (isDiffable(value) && isDiffable(b[bIndex]) && isSameType(value, b[bIndex])) {
      if (typeof value === "string" && nestedStrings !== "diff") {
        // Unequal: the lookahead's k = 0 step already matched equal strings.
        changeList.push(getNestedStringChange(bIndex, b[bIndex] as string, nestedStrings));
      } else {
        const currentDiff = getChanges(value, b[bIndex], { nestedStrings });

        if (currentDiff.length > 0) {
          changeList.push([changeType.pending, bIndex, currentDiff]);
        }
      }
      finalIndices = finalIndices + 1;
    } else {
      changeList.push([changeType.update, bIndex, b[bIndex]]);
      finalIndices = finalIndices + 1;
    }
  }

  if (finalIndices < b.length) {
    const trailingStart = a.length + bOffset;

    for (let i = trailingStart; i < b.length; i = i + 1) {
      changeList.push([changeType.insert, finalIndices + i - trailingStart, b[i]]);
    }
  }

  return changeList;
};

/**
 * The result of a record diff that finds nothing, shared so that unchanged
 * subtrees allocate no change lists. Frozen: a push onto a returned list
 * throws instead of corrupting every later empty record diff.
 */
const noRecordChanges = Object.freeze<Change[]>([]) as Change[];

const getRecordChanges = (
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  nestedStrings: NestedStringMode
): Change[] => {
  /*
   * Single pass over records: each changed child is recursed into once, and
   * its pending change is kept only if its list is non-empty. Prefiltering
   * every child with isDeepEqualForDiff would fully walk each sibling before
   * the first difference and then walk it again in the recursion, once per
   * ancestor level, so a change's cost would grow with its key position and
   * depth. Unchanged subtrees stay allocation-free instead: Object.keys
   * rather than Object.entries (no tuples), and the change list is
   * allocated only for the first change.
   */
  let changeList: Change[] | undefined;

  /*
   * Membership is own-property only: `in` walks the prototype chain, so a
   * removed key named like an Object.prototype member ("toString",
   * "valueOf", ...) would still look present and its delete would be lost.
   */
  for (const property of Object.keys(a)) {
    if (!Object.hasOwn(b, property) && !(a[property] instanceof Function)) {
      changeList = changeList ?? [];
      changeList.push([changeType.delete, property, undefined]);
    }
  }

  for (const property of Object.keys(b)) {
    const value = b[property];

    if (!Object.hasOwn(a, property)) {
      changeList = changeList ?? [];
      changeList.push([changeType.insert, property, value]);
      continue;
    }

    const other = a[property];

    // Unchanged leaves stop here: equal strings never reach the text diff.
    if (isSameValueZero(other, value)) {
      continue;
    }

    if (isDiffable(other) && isDiffable(value) && isSameType(other, value)) {
      /*
       * Arrays keep the early-exit prefilter: getChanges would make an equal
       * array (the common case) pay a toYArrayElements scan and the
       * lookahead setup. Re-walking a changed array's leading elements stays
       * at this one level, as the records below recurse in a single pass.
       * isDeepEqualForDiff matches `getChanges(x, y).length === 0` exactly.
       */
      if (Array.isArray(value) && isDeepEqualForDiff(other, value)) {
        continue;
      }
      if (typeof value === "string" && nestedStrings !== "diff") {
        // Unequal (isSameValueZero above): described without being diffed.
        changeList = changeList ?? [];
        changeList.push(getNestedStringChange(property, value, nestedStrings));
        continue;
      }

      const childChanges = getChanges(other, value, { nestedStrings });

      if (childChanges.length > 0) {
        changeList = changeList ?? [];
        changeList.push([changeType.pending, property, childChanges]);
      }
    } else {
      changeList = changeList ?? [];
      changeList.push([changeType.update, property, value]);
    }
  }

  return changeList ?? noRecordChanges;
};

/**
 * Options for computing changes between two diffable values.
 */
export interface GetChangesOptions {
  /**
   * Optional alignment hint for ARRAY diffs only: the caller's previous
   * STATE for the same array. When `a` is a fresh `toJSON()` snapshot it
   * shares no references with `b`, but `previousA` does — letting block
   * splices larger than the deep-equality lookahead window be detected at
   * pointer cost and confirmed with one deep equality against `a` (see
   * getArrayChanges). Ignored for strings and records.
   *
   * Top-level only: nested diffs never take it, and must not. The outbound
   * applier applies a nested change list instead of re-diffing that child
   * (isDiffedFromDoc in patching.ts), so every nested list must be exactly
   * what a direct getChanges call on the same pair (with the same
   * `nestedStrings` mode) returns. A deferred string pair is no list, so
   * the applier re-diffs that child (a Y.Text) itself.
   */
  previousA?: unknown;

  /**
   * Internal: how unequal NESTED string pairs are described, at every depth
   * (see NestedStringMode). Defaults to `"diff"`.
   */
  nestedStrings?: NestedStringMode;

  /**
   * Internal: describe a TOP-LEVEL string pair as runs, `[insert, i, "abc"]`
   * and `[delete, i, count]`, instead of one change per character. Pasting
   * or clearing a long text otherwise allocates a tuple per character that
   * the Y.Text applier merges back into the same runs. Default false.
   */
  textRuns?: boolean;
}

/**
 * Calculates the changes between two diffable values.
 *
 * @param a - The value to change from (for shared types: their JSON).
 * @param b - The value to change to (the new state).
 * @param options - Diff options; see {@link GetChangesOptions} for the
 * array alignment hint and the nested string mode.
 */
export const getChanges = (
  a: Diffable,
  b: Diffable,
  { previousA, nestedStrings = "diff", textRuns = false }: GetChangesOptions = {}
): Change[] => {
  if (typeof a === "string" && typeof b === "string") {
    return getChangesText(a, b, textRuns);
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    /*
     * Diff toward the elements a Y.Array can actually hold (undefined -> null,
     * functions dropped) so that an already-normalized doc yields no changes
     * and the emitted indices match the elements the applier inserts.
     * `previousA` is a previous `b`, so it is normalized the same way.
     */
    return getArrayChanges(
      a,
      toYArrayElements(b),
      Array.isArray(previousA) ? { nestedStrings, "previousA": toYArrayElements(previousA) } : { nestedStrings }
    );
  }
  if (isRecord(a) && isRecord(b)) {
    return getRecordChanges(a, b, nestedStrings);
  }

  return [];
};