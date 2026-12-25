/*
 * Replacing elements of a jsonElementKeys array must not grow the doc by one
 * unmergeable tombstone per rewrite. The applier used to delete the old
 * element and then insert the new one at the same index, which puts the new
 * item in front of the tombstone: successive tombstones of one slot then sit
 * in reverse clock order and Yjs cannot merge them, so a slot rewritten n
 * times left n items in the list, in every update and in every read's walk.
 *
 * Item counts are deterministic, so they are the guard. A property checks
 * that content and convergence are those of a plain rewrite.
 */
import * as fc from "fast-check";
import * as yjs from "yjs";
import { patchSharedType } from "./patching";

const options = { "disableYText": true, "jsonElementKeys": ["log"] };

const makeDoc = (log: unknown[]) => {
  const doc = new yjs.Doc();
  const map = doc.getMap("store");

  patchSharedType(map, { log }, options);

  const write = (next: unknown[]): void => {
    doc.transact(() => {
      patchSharedType(map, { "log": next }, options);
    });
  };

  return { doc, "log": () => map.get("log") as yjs.Array<unknown>, write };
};

/** Every item in the array's list, tombstones included. */
const countItems = (yarray: yjs.Array<unknown>): number => {
  let count = 0;
  let item = yarray._start;

  while (item !== null) {
    count = count + 1;
    item = item.right;
  }

  return count;
};

const rewriteSlot = (rewrites: number, index: number) => {
  const target = makeDoc([0, 1, 2, 3, 4]);

  for (let round = 0; round < rewrites; round = round + 1) {
    const next: unknown[] = [0, 1, 2, 3, 4];

    next[index] = 1_000 + round;
    target.write(next);
    expect(target.log().toJSON()).toEqual(next);
  }

  return target;
};

describe("jsonElementKeys element replacement tombstones", () => {
  it.each([
    ["first", 0],
    ["middle", 2],
  ])("rewriting the %s slot 200 times keeps as many items as 20 times", (unusedLabel, index) => {
    const few = rewriteSlot(20, index);
    const many = rewriteSlot(200, index);

    expect(countItems(many.log())).toBe(countItems(few.log()));
    // Head, the original element's tombstone, the merged one, the live value, tail.
    expect(countItems(many.log())).toBeLessThanOrEqual(5);
  });

  it.each([
    [1, 2],
    [2, 1],
  ])("a peer's append stays last when the tail is rewritten (clients %i, %i)", (editor, appender) => {
    const local = makeDoc(["a", "draft"]);
    const peer = new yjs.Doc();
    const peerMap = peer.getMap("store");

    local.doc.clientID = editor;
    peer.clientID = appender;
    yjs.applyUpdate(peer, yjs.encodeStateAsUpdate(local.doc));

    local.write(["a", "final"]);
    peer.transact(() => {
      patchSharedType(peerMap, { "log": ["a", "draft", "reply"] }, options);
    });
    yjs.applyUpdate(local.doc, yjs.encodeStateAsUpdate(peer));

    expect(local.log().toJSON()).toEqual(["a", "final", "reply"]);
  });

  it("rewriting a run of elements merges its tombstones too", () => {
    const { log, write } = makeDoc([0, 1, 2, 3, 4]);

    for (let round = 1; round <= 100; round = round + 1) {
      write([0, round * 10 + 1, round * 10 + 2, round * 10 + 3, 4]);
    }

    expect(log().toJSON()).toEqual([0, 1_001, 1_002, 1_003, 4]);
    expect(countItems(log())).toBeLessThanOrEqual(5);
  });

  it("rewriting one record merges its tombstones too", () => {
    const { log, write } = makeDoc([{ "id": 0 }, { "id": 1, "n": 0 }, { "id": 2 }]);

    for (let round = 1; round <= 200; round = round + 1) {
      write([{ "id": 0 }, { "id": 1, "n": round }, { "id": 2 }]);
    }

    expect(log().toJSON()).toEqual([{ "id": 0 }, { "id": 1, "n": 200 }, { "id": 2 }]);
    expect(countItems(log())).toBeLessThanOrEqual(5);
  });

  it("random rewrites reach the new state, and replicas converge (property)", () => {
    const element = fc.oneof(
      fc.integer({ "min": 0, "max": 5 }),
      fc.constant(null),
      fc.constantFrom("a", "b"),
      fc.record({ "id": fc.integer({ "min": 0, "max": 3 }) }),
      fc.array(fc.integer({ "min": 0, "max": 2 }), { "maxLength": 2 })
    );
    const list = fc.array(element, { "maxLength": 12 });

    fc.assert(
      fc.property(list, fc.array(fc.tuple(list, list), { "minLength": 1, "maxLength": 6 }), (initial, rounds) => {
        const local = makeDoc(initial);
        const peer = new yjs.Doc();
        const peerMap = peer.getMap("store");

        yjs.applyUpdate(peer, yjs.encodeStateAsUpdate(local.doc));

        for (const [next, peerNext] of rounds) {
          local.write(next);
          expect(local.log().toJSON()).toEqual(next);

          // Concurrent with the write above.
          peer.transact(() => {
            patchSharedType(peerMap, { "log": peerNext }, options);
          });

          yjs.applyUpdate(peer, yjs.encodeStateAsUpdate(local.doc));
          yjs.applyUpdate(local.doc, yjs.encodeStateAsUpdate(peer));
          expect(peerMap.toJSON()).toEqual({ "log": local.log().toJSON() });
        }
      }),
      { "numRuns": 100 }
    );
  });
});
