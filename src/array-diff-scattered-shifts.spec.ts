/*
 * Several block shifts of more than the lookahead's ten elements in ONE array
 * diff. Deep equality looks for a distant one only twice per diff, so from the
 * third on they are found by element identity alone: in the old array itself,
 * or in the previous state when the old array is a fresh toJSON() snapshot.
 * Without that, every element after the third block is written again.
 */
import { type GetChangesOptions, getChanges } from "./diff";
import { type Change, changeType } from "./types";

interface Item { id: number; title: string }

const makeItems = (count: number, start = 0): Item[] =>
  Array.from({ "length": count }, (_, i) => ({ "id": start + i, "title": `item ${start + i}` }));
const snapshot = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Applies a list of inserts, deletes and updates; anything nested is a failure here. */
const applyArrayChanges = (before: unknown[], changes: Change[]): unknown[] => {
  const result = [...before];

  for (const [type, index, value] of changes) {
    if (type === changeType.insert) {
      result.splice(index as number, 0, value);
    } else if (type === changeType.delete) {
      result.splice(index as number, 1);
    } else if (type === changeType.update) {
      result[index as number] = value;
    } else {
      throw new Error("an element nobody changed was described as changed");
    }
  }

  return result;
};

const count = (changes: Change[], type: Change[0]): number => changes.filter(([kind]) => kind === type).length;

/** Five runs of eight items with the given number of others in front of each. */
const interleave = (kept: Item[], blocks: Item[][]): Item[] =>
  blocks.flatMap((block, run) => [...block, ...kept.slice(run * 8, run * 8 + 8)]);

describe("several distant block shifts in one array", () => {
  const kept = makeItems(40);
  const sizes = [11, 12, 13, 11, 25];
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const blocks = sizes.map((size, run) => makeItems(size, 1_000 * (run + 1)));
  const long = interleave(kept, blocks);
  // A change at the end: without it the common suffix settles the diff.
  const last: Item = { "id": 9_999, "title": "new" };

  it.each<[string, (state: Item[]) => [Item[], GetChangesOptions]]>([
    ["the old array shares its elements with the new one", (state) => [state, {}]],
    ["the previous state does, the old array being a snapshot", (state) => [snapshot(state), { "previousA": state }]],
  ])("are taken as splices when %s", (_, toOld) => {
    const [longBefore, longOptions] = toOld(long);
    const trimmed = getChanges(longBefore, [...kept, last], longOptions);

    expect(count(trimmed, changeType.delete)).toBe(total);
    expect(trimmed).toHaveLength(total + 1);
    expect(applyArrayChanges(longBefore, trimmed)).toEqual([...kept, last]);

    const [shortBefore, shortOptions] = toOld(kept);
    const grown = getChanges(shortBefore, [...long, last], shortOptions);

    expect(count(grown, changeType.insert)).toBe(total + 1);
    expect(grown).toHaveLength(total + 1);
    expect(applyArrayChanges(shortBefore, grown)).toEqual([...long, last]);
  });

  it("does not trust the previous state where the document has moved on from it", () => {
    // A peer renamed every item: no old element equals its new counterpart.
    const renamed = snapshot(long).map((item) => ({ ...item, "title": `${item.title} (peer)` }));
    const changes = getChanges(renamed, [...kept, last], { "previousA": long });
    const pending = changes.filter(([type]) => type === changeType.pending);

    expect(changes.length - pending.length).toBe(long.length - kept.length - 1);
    expect(pending).toHaveLength(kept.length + 1);
  });

  it("takes the shorter of a deletion and an insertion that both line up", () => {
    const [first, second, third] = [makeItems(12, 100), makeItems(20, 200), makeItems(40, 300)];
    const before = [...first, ...third];
    const after = [...third, ...second, ...first];

    const changes = getChanges(before, after);

    expect(count(changes, changeType.delete)).toBe(first.length);
    expect(count(changes, changeType.insert)).toBe(second.length + first.length);
    expect(applyArrayChanges(before, changes)).toEqual(after);
    expect(count(getChanges(after, before), changeType.insert)).toBe(first.length);
  });

  it("deletes what is left at one place once the new array has ended", () => {
    const before = makeItems(30);
    const changes = getChanges(before, [...before.slice(0, 5), last]);

    expect(changes.filter(([type]) => type === changeType.delete)).toEqual(
      Array.from({ "length": 24 }, () => [changeType.delete, 6, undefined])
    );
  });
});
