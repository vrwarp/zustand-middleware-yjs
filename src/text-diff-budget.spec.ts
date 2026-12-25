import * as fc from "fast-check";
import * as yjs from "yjs";
import { getChanges } from "./diff";
import { patchSharedType } from "./patching";
import { type Change, changeType } from "./types";

/*
 * The text differ runs on every Y.Text flush. These tests pin what keeps it
 * cheap: runs instead of one tuple per character, and a step budget, so a
 * whole-text rewrite can neither exhaust the heap nor fragment the document.
 */

/** Applies a per-character or a run change list to a plain string. */
const applyTextChanges = (text: string, changes: Change[]): string => {
  let result = text;

  for (const [type, index, value] of changes) {
    const at = index as number;

    result = type === changeType.insert
      ? result.slice(0, at) + (value as string) + result.slice(at)
      : result.slice(0, at) + result.slice(at + ((value as number | undefined) ?? 1));
  }

  return result;
};

/** Merges a per-character list the way the Y.Text applier always has. */
const mergeRuns = (changes: Change[]): Change[] => {
  const runs: Change[] = [];

  for (const [type, index, value] of changes) {
    const last = runs.at(-1);

    if (type === changeType.insert && last?.[0] === changeType.insert &&
      (last[1] as number) + (last[2] as string).length === index) {
      last[2] = (last[2] as string) + (value as string);
    } else if (type === changeType.delete && last?.[0] === changeType.delete && last[1] === index) {
      last[2] = (last[2] as number) + 1;
    } else {
      runs.push([type, index, type === changeType.delete ? 1 : value]);
    }
  }

  return runs;
};

const makeWords = (count: number, seed: number): string => {
  let state = seed;
  const words: string[] = [];

  for (let index = 0; index < count; index = index + 1) {
    state = Math.imul(state ^ (state >>> 13), 1_540_483_477) + index;
    words.push((state >>> 0).toString(36));
  }

  return words.join(" ");
};

const countItems = (text: yjs.Text): number => {
  let count = 0;

  for (let item = text._start; item !== null; item = item.right) {
    count = count + 1;
  }

  return count;
};

const makeText = (content: string): yjs.Text => {
  const doc = new yjs.Doc();
  const text = doc.getText("text");

  text.insert(0, content);

  return text;
};

describe("text runs", () => {
  const smallText = fc.string({ "unit": fc.constantFrom("a", "b", "c", " ", "😀", "😁"), "maxLength": 24 });

  it("describes a text edit as the runs the per-character list merges into", () => {
    fc.assert(fc.property(smallText, smallText, (before, after) => {
      const characters = getChanges(before, after);
      const runs = getChanges(before, after, { "textRuns": true });

      expect(runs).toEqual(mergeRuns(characters));
      expect(applyTextChanges(before, characters)).toBe(after);
      expect(applyTextChanges(before, runs)).toBe(after);
    }), { "numRuns": 500 });
  });

  it("describes a paste and a clear as one change each", () => {
    const pasted = makeWords(5_000, 7);

    expect(getChanges("ab", `a${pasted}b`, { "textRuns": true })).toEqual([[changeType.insert, 1, pasted]]);
    expect(getChanges(`a${pasted}b`, "ab", { "textRuns": true })).toEqual([[changeType.delete, 1, pasted.length]]);
  });

  it("patches a Y.Text with one call per run", () => {
    const text = makeText("Hello world");
    const insert = jest.spyOn(text, "insert");
    const remove = jest.spyOn(text, "delete");

    patchSharedType(text, "Hello brave new world");

    expect(insert).toHaveBeenCalledTimes(1);
    expect(remove).not.toHaveBeenCalled();
    expect(text.toString()).toBe("Hello brave new world");
  });
});

describe("text diff budget", () => {
  it("rewrites a long text without fragmenting the document", () => {
    const before = makeWords(4_000, 1);
    const after = makeWords(4_000, 2);
    const text = makeText(before);

    patchSharedType(text, after);

    expect(text.toString()).toBe(after);
    // One item for the deleted text and one for the new one, plus at most a
    // few around words both happen to share; per character it was thousands.
    expect(countItems(text)).toBeLessThan(50);
  });

  it("keeps a large edit made of many small ones local to the edited words", () => {
    const words = makeWords(6_000, 3).split(" ");
    const edited = words.map((word, index) => index % 5 === 0 ? `${word}${word}x` : word);
    const changes = getChanges(words.join(" "), edited.join(" "), { "textRuns": true });
    const insertedLength = changes.reduce(
      (total, [type, , value]) => total + (type === changeType.insert ? (value as string).length : 0),
      0
    );

    expect(applyTextChanges(words.join(" "), changes)).toBe(edited.join(" "));
    // Only edited words are written again, not the text between them.
    expect(insertedLength).toBeLessThan(edited.join(" ").length / 2);
  });

  it("does not charge the length of a paste to the edits next to it", () => {
    // No whitespace, so there are no words to fall back to: over budget, the
    // untouched middle would be deleted and written again.
    const untouched = "0123456789".repeat(200);
    const text = makeText(`XXXXXX${untouched}`);
    const peer = new yjs.Doc();

    yjs.applyUpdate(peer, yjs.encodeStateAsUpdate(text.doc as yjs.Doc));
    peer.getText("text").insert(1_006, "[peer]");
    patchSharedType(text, `YYYYYY${untouched}${"z".repeat(170_000)}`);
    yjs.applyUpdate(text.doc as yjs.Doc, yjs.encodeStateAsUpdate(peer));

    expect(text.toString().indexOf("[peer]")).toBe(1_006);
    expect(text.toString()).toHaveLength(6 + 2_000 + 6 + 170_000);
  });

  it("keeps surrogate pairs whole when it falls back to words", () => {
    const before = makeWords(4_000, 4).replaceAll("a", "😀");
    const after = makeWords(4_000, 5).replaceAll("a", "😁");
    const text = makeText(before);

    patchSharedType(text, after);

    expect(text.toString()).toBe(after);
  });
});
