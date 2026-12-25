/*
 * Memory benchmark: bytes allocated per operation, median ms, and the Yjs
 * structs / update bytes an operation leaves behind. Uses only the public
 * entry points so the same file runs against any revision of ../src.
 *
 * Run: node --expose-gc --max-semi-space-size=128 \
 *   -r ts-node/register/transpile-only bench/memory.ts
 *
 * Allocation = heap growth around one operation plus whatever collections
 * reclaimed during it (v8.GCProfiler), so a scavenge cannot hide garbage.
 * ArrayBuffer backing stores live outside the heap and are not counted.
 */
/*
 * The fixtures are free-form store states and Yjs trees built from loop
 * indices; typing them would add nothing to what is measured. The top-level
 * await rule is off for the same CommonJS reason as in bench/index.ts.
 */
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
/* eslint-disable @typescript-eslint/restrict-template-expressions, unicorn/prefer-top-level-await */
import { performance } from "node:perf_hooks";
import { GCProfiler } from "node:v8";
import * as yjs from "yjs";
import { createStore, type StoreApi } from "zustand/vanilla";
import yjsMiddleware, { getYjsStoreHandle } from "../src";
import { makeRandom, randomText } from "./harness";

type State = Record<string, any>;
type Options = Parameters<typeof yjsMiddleware>[3];

interface Fixture {
  /** The measured operation. */
  run: () => unknown;
  /** Docs whose new structs and update bytes are reported. */
  doc?: yjs.Doc;
}

const collect: () => void = (() => {
  const { gc } = globalThis as { gc?: () => void };

  if (gc === undefined) {
    throw new Error("bench/memory.ts needs node --expose-gc");
  }

  return gc;
})();

const range = <T>(length: number, make: (index: number) => T): T[] =>
  { return Array.from({ length }, (unused, index) => make(index)) };

const record = (index: number): State => {
  return {
    id: `id-${index}`,
    title: `Title of record ${index}`,
    count: index,
    done: index % 2 === 0,
    tags: ["alpha", `t${index % 17}`],
    meta: { rank: index % 100, owner: `user-${index % 13}` },
  };
};

const records = (length: number): Record<string, State> =>
  { return Object.fromEntries(range(length, (index) => [`r${index}`, record(index)])) };

const countStructs = (doc: yjs.Doc): number =>
  { return [...doc.store.clients.values()].reduce((sum, structs) => sum + structs.length, 0) };

const median = (values: number[]): number =>
  { return values.toSorted((left, right) => left - right)[Math.floor(values.length / 2)] };

interface StoreSpec {
  doc: yjs.Doc;
  initial: State;
  options?: Options;
}

const makeStore = (
  { doc, initial, options = {} }: StoreSpec
): StoreApi<State> => {
  return createStore<State>(
    yjsMiddleware<State>(doc, "s", () => initial, { disableYText: true, ...options })
  );
};

/** A doc already holding `initial`, and a store hydrated from it. */
type SeedSpec = Omit<StoreSpec, "doc">;

const seeded = ({ initial, options = {} }: SeedSpec) => {
  const doc = new yjs.Doc();
  const writer = makeStore({ doc, initial: {}, options });

  writer.setState(initial);
  getYjsStoreHandle(writer).flush();

  const update = yjs.encodeStateAsUpdate(doc);
  const load = () => {
    const loaded = new yjs.Doc();

    yjs.applyUpdate(loaded, update);

    return { doc: loaded, store: makeStore({ doc: loaded, initial, options }) };
  };

  return { update, load };
};

/** The update a remote peer sends after running `edit` on a copy of the doc. */
const remoteUpdate = (base: Uint8Array, edit: (root: yjs.Map<any>) => void): Uint8Array => {
  const peer = new yjs.Doc();

  yjs.applyUpdate(peer, base);
  const vector = yjs.encodeStateVector(peer);

  peer.transact(() => {
    edit(peer.getMap("s"));
  });

  return yjs.encodeStateAsUpdate(peer, vector);
};

/** Store-side set() followed by the synchronous flush of the batch. */
const write = (store: StoreApi<State>, next: (state: State) => State) => { return (): void => {
  store.setState(next(store.getState()));
  getYjsStoreHandle(store).flush();
} };

/** Applies a remote update and waits out the microtask that patches the store. */
const receive = (doc: yjs.Doc, update: Uint8Array) => { return async (): Promise<void> => {
  yjs.applyUpdate(doc, update);
  await Promise.resolve();
} };

interface Scenario {
  name: string;
  setup: () => Fixture;
  samples?: number;
}

const measure = async (
  { name, setup, samples = 5 }: Scenario
): Promise<string> => {
  const times: number[] = [];
  const bytes: number[] = [];
  const structs: number[] = [];
  const updates: number[] = [];

  // The first pass is warmup and is dropped.
  for (let sample = 0; sample <= samples; sample = sample + 1) {
    const { run, doc } = setup();
    let updateBytes = 0;
    // eslint-disable-next-line unicorn/consistent-function-scoping
    const onUpdate = (update: Uint8Array) => {
      updateBytes = updateBytes + update.length;
    };
    const structsBefore = doc ? countStructs(doc) : 0;

    doc?.on("update", onUpdate);
    collect();

    const profiler = new GCProfiler();

    profiler.start();
    const heapBefore = process.memoryUsage().heapUsed;
    const start = performance.now();

    await (run() as Promise<unknown> | undefined);

    const elapsed = performance.now() - start;
    const heapAfter = process.memoryUsage().heapUsed;
    const reclaimed = profiler.stop().statistics.reduce(
      (sum, { beforeGC, afterGC }) =>
        { return sum + beforeGC.heapStatistics.usedHeapSize - afterGC.heapStatistics.usedHeapSize },
      0
    );

    doc?.off("update", onUpdate);

    if (sample > 0) {
      times.push(elapsed);
      bytes.push(heapAfter - heapBefore + reclaimed);
      structs.push(doc ? countStructs(doc) - structsBefore : 0);
      updates.push(updateBytes);
    }
  }

  return `| ${name} | ${median(times).toFixed(2)} | ${(median(bytes) / 1024).toFixed(0)} | ` +
    `${median(structs)} | ${median(updates)} |`;
};

/** A scenario whose operation can repeat on one long-lived fixture. */
const reused = (make: () => Fixture): (() => Fixture) => {
  let fixture: Fixture | undefined;

  return () => {
    fixture = fixture ?? make();

    return fixture;
  };
};

const main = async (): Promise<void> => {
  const rows: string[] = [];

  const add = async ({ name, setup, samples }: Scenario) => {
    rows.push(await measure({ name, setup, samples }));
    process.stderr.write(`${rows[rows.length - 1]}\n`);
  };
  let tick = 0;
  const next = () => {
    tick = tick + 1;

    return tick;
  };

  await add({ name: "1 default flush, one field of 3k records", setup: reused(() => {
    const { doc, store } = seeded({ initial: { items: records(3000) } }).load();

    return {
      doc,
      run: write(store, ({ items }) =>
        ({ items: { ...items, r1500: { ...items.r1500, count: -next() } } })),
    };
  }) });

  {
    const { update, load } = seeded({ initial: { items: records(3000) } });
    const remote = remoteUpdate(update, (root) => root.get("items").get("r1500").set("count", -1));

    await add({ name: "2 default inbound, one field of 3k records", setup: () => {
      const { doc } = load();

      return { doc, run: receive(doc, remote) };
    }, samples: 3 });
  }

  await add({ name: "3 scopedDiff flush, one field in 5k-entry record", setup: reused(() => {
    const { doc, store } = seeded({ initial: { items: records(5000) }, options: { scopedDiff: true } }).load();

    return {
      doc,
      run: write(store, ({ items }) =>
        ({ items: { ...items, r2500: { ...items.r2500, count: -next() } } })),
    };
  }) });

  await add({ name: "4 scopedDiff append to 10k-element array", setup: reused(() => {
    const { doc, store } = seeded({ initial: { list: range(10_000, record) }, options: { scopedDiff: true } }).load();

    return {
      doc,
      run: write(store, ({ list }) => ({ list: [...list, record(10_000 + next())] })),
    };
  }), samples: 3 });

  {
    const { load } = seeded({ initial: { list: range(1000, record) } });

    await add({ name: "5 default trim first 200 of 1000 records", setup: () => {
      const { doc, store } = load();

      return { doc, run: write(store, ({ list }) => ({ list: list.slice(200) })) };
    } });
  }

  const random = makeRandom(7);

  {
    const before = randomText(3000, random);
    const after = randomText(3000, random);
    const { load } = seeded({ initial: { text: before }, options: { disableYText: false } });

    await add({ name: "6 Y.Text rewrite, 3k chars", setup: () => {
      const { doc, store } = load();

      return { doc, run: write(store, () => ({ text: after })) };
    }, samples: 3 });
  }

  {
    const pasted = randomText(20_000, random);
    const { load } = seeded({ initial: { text: "hello world" }, options: { disableYText: false } });

    await add({ name: "7 Y.Text paste of 20k chars", setup: () => {
      const { doc, store } = load();

      return { doc, run: write(store, ({ text }) => ({ text: `${text}${pasted}` })) };
    }, samples: 3 });
  }

  {
    const { update, load } = seeded({ initial: { list: range(20_000, (n) => ({ id: `id-${n}`, n })) } });
    const remote = remoteUpdate(update, (root) => {
      root.get("list").insert(0, range(5000, (n) =>
        new yjs.Map<unknown>([["id", `new-${n}`], ["n", n]])));
    });

    await add({ name: "8 inbound insert 5k at head of 20k array", setup: () => {
      const { doc } = load();

      return { doc, run: receive(doc, remote) };
    }, samples: 3 });
  }

  await add({ name: "9 set() local-only key, 2k client IDs (per set)", setup: reused(() => {
    const doc = new yjs.Doc();

    for (let client = 0; client < 2000; client = client + 1) {
      const peer = new yjs.Doc();

      peer.getMap("other").set(`c${client}`, client);
      yjs.applyUpdate(doc, yjs.encodeStateAsUpdate(peer));
    }

    const store = makeStore({ doc, initial: { shared: 1, local: 0 }, options: { syncedKeys: ["shared"] } });

    write(store, () => ({ shared: 2 }))();

    return { doc, run: write(store, () => ({ local: next() })) };
  }) });

  {
    const nested = Object.fromEntries(range(10, (a) => { return [`a${a}`,
      Object.fromEntries(range(10, (b) => { return [`b${b}`,
        Object.fromEntries(range(10, (c) => { return [`c${c}`,
          { sessions: range(3, (n) => ({ start: n, end: n + 1, device: "d" })) }] }))] }))] }));
    const options: Options = { jsonElementKeys: ["sessions"] };
    const { update } = seeded({ initial: { library: nested }, options });

    await add({ name: "10 cold-start hydration, nested jsonElementKeys", setup: () => {
      const doc = new yjs.Doc();

      yjs.applyUpdate(doc, update);

      return { doc, run: () => makeStore({ doc, initial: { library: {} }, options }) };
    } });
  }

  {
    const doc = new yjs.Doc();

    for (let scope = 0; scope < 20; scope = scope + 1) {
      const store = makeStore({ doc, initial: {}, options: { scope: { key: `k${scope}` } } });

      store.setState({ items: records(200) });
      getYjsStoreHandle(store).flush();
    }

    const peer = new yjs.Doc();

    yjs.applyUpdate(peer, yjs.encodeStateAsUpdate(doc));

    await add({ name: "11 20 scoped stores, one remote change", setup: () => {
      const vector = yjs.encodeStateVector(doc);

      (peer.getMap("s").get("k3") as any).get("items").get("r7").set("count", -next());

      return { doc, run: receive(doc, yjs.encodeStateAsUpdate(peer, vector)) };
    } });
  }

  {
    const items = records(5000);

    await add({ name: "12 first flush, bulk import of 5k records", setup: () => {
      const doc = new yjs.Doc();
      const store = makeStore({ doc, initial: { items: {} } });

      return { doc, run: write(store, () => ({ items })) };
    }, samples: 3 });
  }

  // eslint-disable-next-line no-console
  console.log([
    "| scenario | median ms | allocated KB/op | structs added | update bytes |",
    "|---|---:|---:|---:|---:|",
    ...rows,
  ].join("\n"));
};

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
