import * as yjs from "yjs";
import type {
  StateCreator,
  StoreMutatorIdentifier,
} from "zustand";
import { isDeepEqualForDiff } from "./diff";
import { isDevEnvironment } from "./env";
import {
  createUnappliedTargets,
  getInboundEvents,
  getScopeEvents,
  type InboundEvent,
  recordUnappliedEvent,
  type UnappliedTargets,
} from "./inbound-events";
import { toJsonElement } from "./mapping";
import {
  assertScopedDiffConvergence,
  computeInboundState,
  computeInboundStateForPaths,
  hasScopedChanges,
  type InboundPath,
  patchSharedType,
  patchSharedTypeScoped,
  patchStore,
  readInboundJson,
  truncateAtArrayIndex,
  UNCOUNTED_ARRAY_INDEX,
} from "./patching";

/**
 * DEV-only sampling control for the scopedDiff divergence tripwire: after a
 * scoped flush, with this probability a full state-vs-map diff runs and
 * asserts convergence, failing LOUDLY on mutate-in-place divergence. Exported
 * so tests can pin it to 1 (always) or 0 (deterministic perf assertions).
 * No-op in production builds.
 */
// eslint-disable-next-line @typescript-eslint/naming-convention -- public test/diagnostic hook; the double-underscore marks it internal-but-exported
export const __scopedDiffDevSampling = { rate: 0.02 };

type Yjs = <
  T,
  Mps extends [StoreMutatorIdentifier, unknown][] = [],
  Mcs extends [StoreMutatorIdentifier, unknown][] = []
>(
  doc: yjs.Doc,
  name: string,
  f: StateCreator<T, Mps, Mcs>,
  options?: YjsOptions
) => StateCreator<T, Mps, Mcs>;

/**
 * Options for the Yjs middleware.
 */
export interface YjsOptions {
  /**
   * Specific keys that should be treated as atomic strings.
   *
   * By default, strings in the Zustand store are converted to Y.Text objects
   * in Yjs to support collaborative text editing. However, for some strings
   * like UUIDs, Enums, or base64 data, this behavior is not desirable.
   *
   * Keys listed here will be stored as primitive strings in the Yjs map,
   * bypassing the Y.Text conversion.
   */
  atomicKeys?: string[];

  /**
   * Disables the default behavior of converting strings to Y.Text objects.
   * If true, all strings will be stored as primitive strings in the Yjs map.
   */
  disableYText?: boolean;

  /**
   * Specific keys that should be treated as Y.Text objects when disableYText is true.
   *
   * When disableYText is enabled, this provides a way to opt-in specific keys to
   * be stored as Y.Text.
   */
  yTextKeys?: string[];

  /**
   * Keys whose arrays hold immutable records (log entries, reading
   * sessions). The object and array ELEMENTS of an array stored under one of
   * these keys, at any depth, are stored as plain JSON values instead of
   * nested Y.Maps / Y.Arrays.
   *
   * The array itself stays a Y.Array, so appends, removals and splices still
   * merge per element, and a changed element is replaced whole (delete +
   * insert). A record then costs one Yjs struct instead of one plus one per
   * field, which shrinks the doc and its sync payloads, the decode at every
   * load, and the toJSON walk of hydration and inbound patches.
   *
   * Use it only for records that are not edited once written:
   * - Concurrent changes to one element do not merge per field: each client
   * replaces the whole element, so both replacements survive as separate
   * elements (replicas still converge). Concurrent appends merge as usual.
   * - Strings inside an element are plain strings (never Y.Text);
   * atomicKeys / yTextKeys do not apply inside it.
   * - Every client should list the same keys. Mixed clients converge, but a
   * client without the option writes the elements it changes as Y.Maps.
   * - Elements written as Y.Maps before the option keep working and are
   * converted when they change; the others only go away as they are
   * removed (migrate with schemaVersion / onObsolete to rewrite a doc).
   */
  jsonElementKeys?: string[];

  /**
   * A callback that is called when the store is first loaded from the Yjs document.
   */
  onLoaded?: () => void;

  /**
   * The schema version this client supports. When the Yjs document holds a
   * higher `__schemaVersion` (already at store creation, or written later by
   * a remote peer), the middleware permanently halts synchronization to
   * prevent legacy clients from corrupting upgraded data structures. A store
   * that is obsolete at creation is not hydrated and keeps its defaults.
   */
  schemaVersion?: number;

  /**
   * Called once when the middleware detects a `__schemaVersion` in the Yjs
   * document that exceeds the local `schemaVersion`. After this fires, all
   * inbound and outbound sync is permanently disabled. When the document is
   * already newer at store creation, the call is deferred to a microtask.
   *
   * @param incomingVersion - The schema version found in the Yjs document.
   */
  onObsolete?: (incomingVersion: number) => void;

  /**
   * Top-level keys replicated to the Y.Map. `undefined` (the default) = legacy
   * behavior: every non-function top-level key syncs.
   *
   * When provided, the replication universe for this store is exactly this key
   * set, BOTH directions (top level only; nesting below a synced key
   * replicates fully):
   *
   * - Outbound: a non-listed key can never be inserted, updated, or deleted in
   * the Y.Map by this client.
   * - Inbound: a foreign map key is never inserted into store state, and a
   * non-listed local key is never touched by remote updates.
   * - Resurrection guard: a key removed from `syncedKeys` whose value still
   * exists in old docs is ignored both directions.
   *
   * `__schemaVersion` is implicitly a synced key whenever `schemaVersion` is
   * set (the poison-pill read and the migration dual-write depend on it);
   * stores need not list it.
   *
   * Dev-mode misconfiguration is a loud error at store creation: every entry
   * must exist in the initial state and must not be a function.
   */
  syncedKeys?: readonly string[];

  /**
   * Inbound semantics for top-level state keys absent from the Y.Map. Default
   * `'replace'` = legacy replace-with-delete hydration (a field newly added to
   * a synced store's initial state is wiped on first hydration from an older
   * doc).
   *
   * `'merge-defaults'`: a TOP-LEVEL inbound DELETE is suppressed iff the key is
   * one of the store's declared defaults (the non-function keys of the initial
   * state as returned by the state creator, captured before any patching).
   * Everything else applies unchanged — inserts, updates, and ALL nested
   * deletes. Retention is top-level-key-presence based and shallow. A retained
   * default is not written back to the doc until something actually set()s it
   * (lazy backfill). Deliberate top-level key removal remains a migration
   * concern: remove the key from defaults/syncedKeys and bump the schema
   * version in the same release.
   */
  hydration?: "replace" | "merge-defaults";

  /**
   * Per-top-level-key scoped diffing. Default false = legacy full-tree diff
   * (`sharedType.toJSON()` of the entire map on every outbound flush;
   * `map.toJSON()` of the whole tree on every inbound batch). In both modes a
   * flush that runs while a remote change is still unapplied to state takes
   * the scoped route, so it cannot revert that change.
   *
   * When true:
   * - Outbound: only top-level keys whose value changed by `Object.is` between
   * the batch-start previousState and the current state are diffed, each
   * against its own subtree only. Sound for stores following zustand's
   * immutable-update convention; mutate-in-place writes are invisible to the
   * fast path — guarded by the DEV sampling tripwire (loud failure) and the
   * contract suite's fast-check equivalence property. Under the default
   * `'replace'` hydration, once the store has hydrated (from the doc, or via
   * `markHydrated()` for a synced but empty doc) top-level keys the map has
   * never held are also written, as the full diff does, so untouched
   * defaults survive a reload; a deleted key stays deleted. A flush before
   * that writes only what changed, so it cannot clobber a doc that has not
   * loaded yet; hydrating then writes the missing keys. Under
   * `'merge-defaults'` they stay lazy.
   * - Inbound: only the top-level keys named by the batch's Yjs events are
   * re-read and patched; untouched keys keep their object identity.
   */
  scopedDiff?: boolean;

  /**
   * Bind the store to a NESTED Y.Map at `doc.getMap(name).get(scope.key)`
   * instead of the top-level map (an unchanged flat state binds to, e.g.,
   * `preferences.<deviceId>` so zero consumer call sites change).
   *
   * Semantics:
   * - The nested map is created lazily on the first outbound flush; a store
   * whose scope key has no entry starts from its declared defaults.
   * - Inbound path filtering: only transactions touching the scope key reach
   * this store — sibling entries never patch it.
   * - The `__schemaVersion` poison pill still reads the TOP-LEVEL named map
   * (the obsolete check is unaffected by scoping).
   */
  scope?: { key: string };
}

/**
 * The per-store sync/hydration handle, attached to the store api as `api.yjs`
 * (modeled on `zustand/persist`'s `api.persist`).
 */
export interface YjsStoreHandle {
  /** True once the store has applied its first patch from the doc (or was marked). */
  hasHydrated: () => boolean;
  /**
   * Resolves after hydration; resolution strictly follows the hydrating
   * `setState`, so an awaiting caller always observes hydrated state.
   */
  whenHydrated: () => Promise<void>;
  /**
   * Call when the doc is synced and this store's map is legitimately empty
   * (the middleware alone cannot detect that — the knowledge belongs to the
   * persistence layer). Idempotent; safe after real hydration.
   */
  markHydrated: () => void;
  /** Synchronously drain the pending outbound microtask. */
  flush: () => void;
  /** True once the schema-version poison pill permanently halted sync. */
  isObsolete: () => boolean;
  /**
   * Disconnects the store from the doc so both can be garbage collected
   * independently. The doc otherwise references every store ever created on
   * it, so a store with a shorter life than its doc (one per component, route
   * or `scope` key) must be destroyed when its owner goes away: in the cleanup
   * of the React effect that owns it, or on a route change.
   *
   * A pending set() is written to the doc first. After that the store keeps
   * working locally: its set() calls no longer reach the doc, and remote
   * changes (including one received but not yet applied) no longer reach it.
   * The doc's data is left alone, and hasHydrated / whenHydrated keep their
   * values, so a promise still pending stays pending. Idempotent and
   * permanent: create a new store to sync again.
   *
   * @example
   * useEffect(() =\> () =\> getYjsStoreHandle(store).destroy(), [store]);
   */
  destroy: () => void;
}

/**
 * Typed accessor for the `api.yjs` handle the middleware attaches.
 * Throws if the store was not created with this middleware.
 *
 * @param store - The Zustand store (or its api) to read the handle from.
 * @returns The store's YjsStoreHandle.
 */
export const getYjsStoreHandle = (store: unknown): YjsStoreHandle => {
  const handle = (store as { yjs?: YjsStoreHandle }).yjs;

  if (handle === undefined) {
    throw new Error(
      "[zustand-middleware-yjs] store has no `yjs` handle — was it created " +
      "with the yjs middleware?"
    );
  }

  return handle;
};

type YjsImpl = <T>(
  doc: yjs.Doc,
  name: string,
  config: StateCreator<T>,
  options?: YjsOptions
) => StateCreator<T>;

/** What an outbound flush that threw was diffing, until the next batch. */
interface FailedFlush<S> {
  baseline: S;
  state: S;
}

/**
 * Whether a Y.Map holds no key. `Y.Map#size` builds an array of every entry
 * to count them; this stops at the first one.
 */
const isEmptyMap = (map: yjs.Map<unknown>): boolean =>
  map.keys().next().done === true;

/**
 * What a store's flush wrote, recorded in the meta of a transaction it shares
 * with a caller (see recordOwnFlush).
 */
interface OwnFlush {
  dataMap: yjs.Map<unknown>;
  state: Record<string, unknown>;
}

/**
 * This function is the middleware the sets up the Zustand store to mirror state
 * into a Yjs store for peer-to-peer synchronization.
 *
 * @param doc - The Yjs document to create the store in.
 * @param name - The name that the store should be listed under in the doc.
 * @param config - The initial state of the store we should be using.
 * @param options - The options for the middleware.
 * @returns A Zustand state creator.
 * @example <caption>Using yjs</caption>
 * const useState = create(
 *   yjs(
 *     new yjs.Doc(), // A yjs.Doc to back our store with.
 *     "shared",    // A name to give the yjs.Map our store is backed by.
 *     (set) =\>
 *     (\{
 *       "count": 1,
 *     \})
 *   )
 * );
 */
const yjsImpl: YjsImpl = <S>(
  doc: yjs.Doc,
  name: string,
  config: StateCreator<S>,
  {
    atomicKeys,
    disableYText,
    yTextKeys,
    jsonElementKeys,
    onLoaded,
    onObsolete,
    schemaVersion,
    syncedKeys,
    hydration,
    scopedDiff,
    scope,
  }: YjsOptions = {}
): StateCreator<S> => {
  // The top-level named Y.Map. Without `scope` this IS the store's data map;
  // with `scope` the data lives in a nested Y.Map under scope.key and the
  // named map remains the observation root and the poison-pill surface.
  const rootMap: yjs.Map<unknown> = doc.getMap(name);

  const scopeKey: string | undefined = scope?.key;

  /**
   * The store's data map, or undefined while the scoped child doesn't exist.
   */
  const getDataMap = (): yjs.Map<unknown> | undefined => {
    if (scopeKey === undefined) {
      return rootMap;
    }

    const child = rootMap.get(scopeKey);

    return child instanceof yjs.Map ? child : undefined;
  };

  /**
   * The store's data map, lazily creating the scoped child.
   */
  const ensureDataMap = (): yjs.Map<unknown> => {
    const existing = getDataMap();

    if (existing !== undefined) {
      return existing;
    }

    const created = new yjs.Map();

    rootMap.set(scopeKey as string, created);

    return created;
  };

  /*
   * The effective replication whitelist (undefined = legacy "all non-function
   * keys"). `__schemaVersion` is implicitly synced whenever the poison pill is
   * configured — the per-map version check and the migration dual-write depend
   * on it reaching both the doc and store state.
   */
  const syncedKeySet: ReadonlySet<string> | undefined = syncedKeys
    ? new Set<string>(
      schemaVersion === undefined
        ? syncedKeys
        : [...syncedKeys, "__schemaVersion"]
    )
    : undefined;

  /**
   * The JSON of every key this store replicates in a whole-map read. With
   * syncedKeys only those keys are serialized: a foreign key's tree would be
   * discarded by the inbound whitelist anyway. Subtrees equal to `state`'s
   * come back as its own objects, already safe for state (`isSanitized`).
   */
  const readReplicatedJson = (dataMap: yjs.Map<unknown>, state: unknown): Record<string, unknown> =>
    { return readInboundJson(dataMap, state, { "syncedKeys": syncedKeySet, jsonElementKeys }) };

  // Permanent kill switch: once set, no further inbound or outbound sync occurs.
  let isObsolete = false;

  /**
   * Poison Pill Check (always on the TOP-LEVEL named map — the obsolete check
   * is unaffected by scoping). Returns the doc's `__schemaVersion` when it
   * exceeds the local `schemaVersion`, otherwise undefined.
   */
  const getNewerSchemaVersion = (): number | undefined => {
    if (schemaVersion === undefined) {
      return undefined;
    }

    const incomingVersion = (rootMap.get("__schemaVersion") as number | undefined) || 0;

    return incomingVersion > schemaVersion ? incomingVersion : undefined;
  };

  /**
   * Augment the store.
   */
  return (set, get, api) => {
    /*
     * The doc may already hold a newer schema at creation (a persistence
     * provider loaded it before the store was constructed). The observer only
     * sees later transactions, so check here as well: skip onLoaded and the
     * creation hydration, keeping the declared defaults. onObsolete is
     * deferred so it never runs while the store is still being created.
     */
    const creationSchemaVersion = getNewerSchemaVersion();

    if (creationSchemaVersion !== undefined) {
      isObsolete = true;
      queueMicrotask(() => {
        onObsolete?.(creationSchemaVersion);
      });
    }

    // True once sync is off for good: the poison pill fired, or destroy().
    let isDetached = isObsolete;
    /** Read through a call where a user callback may just have changed it. */
    const hasDetached = (): boolean => isDetached;
    /** Replaced once the doc listener it removes exists, at the end of setup. */
    let detach: () => void = () => undefined;

    // Initialize the loading state.
    let isLoaded = false;
    const loadedDataMap = isObsolete ? undefined : getDataMap();

    if (loadedDataMap !== undefined && !isEmptyMap(loadedDataMap)) {
      isLoaded = true;
      onLoaded?.();
    }

    /*
     * Hydration state for the api.yjs handle. `isHydrated` flips at the end of
     * whichever happens first:
     * (a) the synchronous initial patch when the data map is pre-populated at
     * store creation;
     * (b) the first applied inbound processBatch;
     * (c) api.yjs.markHydrated() (provider: doc synced + map empty).
     * The resolve call always happens AFTER the corresponding setState returns
     * (a batch that changed nothing skips setState but still resolves), so an
     * awaiting caller observes hydrated state.
     */
    let isHydrated = false;
    // A scoped flush before hydration withholds the absent-key backfill (see
    // flushOutbound); markHydrated, below, schedules the flush that runs it.
    let isBackfillDeferred = false;
    let resolveHydrated!: () => void;
    const hydratedPromise = new Promise<void>((resolve) => {
      resolveHydrated = resolve;
    });

    /*
     * Outbound Microtask Batching: multiple Zustand set() / setState() calls
     * within the same event-loop tick are coalesced into a single Yjs
     * transaction. This reduces complexity from O(T×N) to O(1×N) per tick.
     */
    let isOutboundPending = false;
    // The Zustand state captured BEFORE the first set() / setState() of each batch.
    // Subsequent calls in the same tick do not overwrite this; only the first-call
    // "user's view" baseline is needed for the three-way merge guard.
    let batchPreviousState: S | undefined;

    // Inbound counterpart (processBatch, below): at most one inbound sync per
    // tick, and true while a foreign transaction is in the doc but not yet
    // applied to state.
    let isUpdatePending = false;
    // The shared types those unapplied transactions changed (their event
    // targets), each with the keys they changed in it when it is a Y.Map,
    // for the same-tick flush's three-way array merge.
    let unappliedInboundTargets: UnappliedTargets | undefined;

    /*
     * The doc state an inbound patch is applying right now. A middleware
     * nested inside yjs (immer, devtools) forwards it to the `set` below,
     * which must not schedule it back out to the doc. Matching this exact
     * object rather than raising a flag keeps the sets that subscribers make
     * in reaction to the patch syncing.
     */
    let inboundState: unknown;

    /**
     *
     * Inside a caller's doc.transact, Yjs reuses the outer transaction and
     * drops our origin, so the observer cannot tell this store's write from
     * the caller's by origin alone. Record what was flushed on the
     * transaction itself (keyed by the store api) so it still can.
     */
    const recordOwnFlush = (
      transaction: yjs.Transaction,
      dataMap: yjs.Map<unknown>,
      state: S
    ) => {
      if (transaction.origin === api) {
        return;
      }

      const ownFlush: OwnFlush = {
        dataMap,
        state: state as Record<string, unknown>,
      };

      transaction.meta.set(api, ownFlush);
    };

    /**
     * The shared types under this store's data map that a caller's
     * doc.transact, still open around this flush, already changed (undefined:
     * none). Yjs runs the observer only when that transaction ends, so those
     * writes are in the doc but not yet in state, like an unapplied inbound
     * batch. Each comes with the keys changed in it when it is a Y.Map, as
     * the observer records an inbound event target (see
     * unappliedInboundTargets).
     */
    const getOpenTransactionTargets = (): Map<unknown, Set<string>> | undefined => {
      const transaction = doc._transaction;

      // The observer drops what is written under this store's origin as a
      // local echo, so it is not inbound.
      if (transaction === null || transaction.origin === api) {
        return undefined;
      }

      const dataMap = getDataMap();
      let targets: Map<unknown, Set<string>> | undefined;

      for (const [changedType, keys] of transaction.changed) {
        let type: unknown = changedType;
        // Yjs records no changes inside a type created in this transaction:
        // a scoped child placed, replaced or removed in it shows up only as
        // a change of the root map's scope key.
        let isUnderDataMap = scopeKey !== undefined && type === rootMap && keys.has(scopeKey);

        while (!isUnderDataMap && type instanceof yjs.AbstractType) {
          isUnderDataMap = type === dataMap;
          type = type.parent;
        }

        if (isUnderDataMap) {
          const changedKeys = new Set<string>();

          targets = targets ?? new Map();
          targets.set(changedType, changedKeys);

          // A Y.Map's changed keys are what its event's keysChanged would be.
          if (changedType instanceof yjs.Map) {
            for (const key of keys) {
              if (key !== null) {
                changedKeys.add(key);
              }
            }
          }
        }
      }

      return targets;
    };

    const flushOutbound = () => {
      isOutboundPending = false;
      const previousState = batchPreviousState;

      batchPreviousState = undefined;

      // The poison pill may have fired after this flush was queued (a remote
      // schema bump in the same tick), or the newer schema may be in the doc
      // before this store's listener has seen it (flush() or destroy() from
      // another store's onObsolete): never write legacy state over it.
      if (isDetached || getNewerSchemaVersion() !== undefined) {
        return;
      }

      const sharedOptions = {
        atomicKeys,
        disableYText,
        yTextKeys,
        jsonElementKeys,
        syncedKeys: syncedKeySet,
      };

      /*
       * A foreign transaction whose inbound batch has not run yet is already
       * in the doc but not in state, as is a write made earlier in a
       * caller's doc.transact that this flush runs inside. A doc-vs-state
       * diff would write the stale local values back over it. Write only
       * what changed since the batch-start previousState instead (the scoped
       * diff is that three-way merge), whatever the diff mode.
       */
      const openTransactionTargets = getOpenTransactionTargets();
      const hasUnappliedInbound = isUpdatePending || openTransactionTargets !== undefined;
      let unappliedTargets: ReadonlyMap<unknown, ReadonlySet<string>> | undefined =
        unappliedInboundTargets?.keysByTarget;

      if (unappliedTargets === undefined) {
        unappliedTargets = openTransactionTargets;
      } else if (openTransactionTargets !== undefined) {
        const mergedTargets = new Map<unknown, ReadonlySet<string>>(unappliedTargets);

        for (const [type, keys] of openTransactionTargets) {
          const inboundKeys = mergedTargets.get(type);

          mergedTargets.set(type, inboundKeys === undefined ? keys : new Set([...inboundKeys, ...keys]));
        }
        unappliedTargets = mergedTargets;
      }

      if ((scopedDiff || hasUnappliedInbound) && previousState !== undefined) {
        // Scoped path: diff only the Object.is-changed top-level keys, each
        // against its own subtree.
        const state = api.getState();

        // Under 'replace' a never-set default the doc lacks would be deleted
        // by every full inbound patch (reloads, peers), so write it now as
        // the full diff does; merge-defaults retains it and backfills lazily.
        // Not while an inbound batch is unapplied: a key the doc lacks may
        // then be a remote delete state has not seen yet, and the next flush
        // backfills any key that is still absent. Nor before hydration: a
        // doc that has not loaded yet lacks every key, and a default written
        // into it is a concurrent write that can beat the persisted value
        // when the doc loads, so hydrating runs the backfill instead.
        const isReplaceHydration = hydration !== "merge-defaults";

        if (scopedDiff && isReplaceHydration && !isHydrated) {
          isBackfillDeferred = true;
        }

        const shouldBackfillAbsentKeys = isReplaceHydration && isHydrated && !hasUnappliedInbound;
        const existingDataMap = getDataMap();

        // Even an empty transaction copies the doc's state vector twice (one
        // entry per client the doc has ever seen) and runs every doc-level
        // transaction listener, so do not open one with nothing to write.
        // Inside a caller's transaction there is none to save, and what the
        // flush leaves on it (recordOwnFlush) must stay. A missing scoped
        // child is still created by the first flush.
        if (
          doc._transaction !== null ||
          existingDataMap === undefined ||
          hasScopedChanges(existingDataMap, state, previousState, {
            syncedKeys: syncedKeySet,
            backfillAbsentKeys: shouldBackfillAbsentKeys,
          })
        ) {
          doc.transact((transaction) => {
            const dataMap = ensureDataMap();

            patchSharedTypeScoped(dataMap, state, previousState, {
              ...sharedOptions,
              backfillAbsentKeys: shouldBackfillAbsentKeys,
              unappliedInboundTargets: hasUnappliedInbound ? unappliedTargets : undefined,
            });
            recordOwnFlush(transaction, dataMap, state);
          }, api);
        }

        // Divergence tripwire: occasionally verify the scoped flush against a
        // full diff and fail loudly on drift (mutate-in-place writes). A doc
        // still ahead of state by an unapplied inbound batch is not drift.
        if (
          isDevEnvironment() &&
          !hasUnappliedInbound &&
          Math.random() < __scopedDiffDevSampling.rate
        ) {
          const dataMap = getDataMap();

          if (dataMap !== undefined) {
            assertScopedDiffConvergence(dataMap, api.getState(), { syncedKeys: syncedKeySet });
          }
        }
      } else {
        /*
         * Legacy full-tree diff. Also the defensive fallback for a first flush
         * without a captured previousState. Read the FINAL state after all
         * synchronous mutations this tick.
         */
        const state = api.getState();

        doc.transact((transaction) => {
          const dataMap = ensureDataMap();

          patchSharedType(dataMap, state, {
            ...sharedOptions,
            previousState,
          });
          recordOwnFlush(transaction, dataMap, state);
        }, api);
      }
    };

    /*
     * The baseline and state of a flush that threw (say, on a value Yjs cannot
     * store). yjs keeps what was written before the throw, so the keys after
     * the failing one never reached the doc, and a scoped diff from a newer
     * baseline would see them as unchanged and never write them.
     */
    let failedFlush: FailedFlush<S> | undefined;

    const flushKeepingBaseline = () => {
      const baseline = batchPreviousState;

      try {
        flushOutbound();
      } catch (error) {
        failedFlush = baseline === undefined ? undefined : { baseline, "state": api.getState() };
        throw error;
      }
    };

    /**
     * The baseline for the batch after a failed flush: keys that have not
     * moved since the failure go back to the failed baseline, so they are
     * diffed again. A key that has moved was written by an inbound batch, and
     * keeps the captured value, or it would be written over the remote change.
     */
    const takeBatchBaseline = (captured: S): S => {
      if (failedFlush === undefined) {
        return captured;
      }

      const baseline = failedFlush.baseline as Record<string, unknown>;
      const state = failedFlush.state as Record<string, unknown>;
      const current = captured as Record<string, unknown>;
      const merged = new Map(Object.entries(current));

      failedFlush = undefined;

      for (const key of new Set([...Object.keys(baseline), ...Object.keys(state)])) {
        const isUnmoved =
          Object.hasOwn(current, key) === Object.hasOwn(state, key) &&
          Object.is(current[key], state[key]);

        if (isUnmoved && Object.hasOwn(baseline, key)) {
          merged.set(key, baseline[key]);
        } else if (isUnmoved) {
          merged.delete(key);
        }
      }

      return Object.fromEntries(merged) as S;
    };

    const scheduleOutbound = (capturedPreviousState: S) => {
      if (isDetached) {
        return;
      } // Prevent local state from polluting newer CRDT schemas

      if (!isOutboundPending) {
        isOutboundPending = true;
        // Record the pre-mutation state only for the FIRST set() of this batch.
        // Callers schedule BEFORE applying their write: zustand notifies
        // listeners synchronously inside set, so a set() made from a
        // subscriber must not claim the batch with a post-write baseline.
        batchPreviousState = takeBatchBaseline(capturedPreviousState);
        // The guard makes api.yjs.flush() (synchronous drain) safe: a manual
        // flush clears the flag and the stale microtask becomes a no-op.
        queueMicrotask(() => {
          if (isOutboundPending) {
            flushKeepingBaseline();
          }
        });
      }
    };

    /**
     * Flips the hydration state (see `isHydrated` above) and runs the
     * absent-key backfill that a flush before hydration withheld.
     */
    const markHydrated = (): void => {
      if (isHydrated) {
        return;
      }

      isHydrated = true;
      resolveHydrated();

      if (isBackfillDeferred) {
        isBackfillDeferred = false;
        scheduleOutbound(api.getState());
      }
    };

    /*
     * Capture the initial state so that we can initialize the Yjs store to the
     * same values as the initial values of the Zustand store.
     */
    let initialState = config(
      /**
       *
       * Create a new set function that applies local state immediately (for
       * optimistic UI / React responsiveness) then schedules a Yjs sync.
       */
      (partial, replace) => {
        // Doc state forwarded here by a nested middleware is never echoed.
        if (partial !== inboundState) {
          scheduleOutbound(get());
        }

        // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
        set(partial as any, replace as any);
      },
      get,
      api
    );

    /*
     * Merge-over-declared-defaults hydration: capture the declared defaults —
     * the non-function keys of the initial state as returned by the state
     * creator, BEFORE any patching. Inbound top-level DELETEs for these keys
     * are suppressed; nested deletes still propagate. Undefined (hydration
     * 'replace', the default) = legacy replace-with-delete behavior.
     */
    const declaredDefaultKeys: ReadonlySet<string> | undefined =
      hydration === "merge-defaults"
        ? new Set(
          Object.entries(initialState as Record<string, unknown>)
            .filter(([, value]) => !(value instanceof Function))
            .map(([key]) => key)
        )
        : undefined;

    /*
     * Loud dev-mode misconfiguration check: a syncedKeys entry that is absent
     * from the initial state would silently never sync (a typo), and a
     * function entry could never sync (functions are excluded from replication
     * by design).
     */
    if (syncedKeys && isDevEnvironment()) {
      const initialRecord = initialState as Record<string, unknown>;

      for (const key of syncedKeys) {
        if (!Object.hasOwn(initialRecord, key)) {
          throw new Error(
            `[zustand-middleware-yjs] syncedKeys entry "${key}" is not a key ` +
            `of the initial state of store "${name}". Synced keys must exist ` +
            `in the object returned by the state creator (likely a typo — ` +
            `the key would otherwise silently never sync).`
          );
        }
        if (initialRecord[key] instanceof Function) {
          throw new TypeError(
            `[zustand-middleware-yjs] syncedKeys entry "${key}" of store ` +
            `"${name}" is a function. Functions are never replicated; remove ` +
            `it from syncedKeys.`
          );
        }
      }
    }

    /*
     * Captured only now that config() has run: a middleware nested inside yjs
     * (immer, persist, devtools) installs its own api.setState while it runs,
     * and wrapping the one from before would silently bypass it.
     */
    const originalSetState = api.setState;

    /**
     * Applies doc state to the store through the full setState chain, so a
     * nested middleware still sees it (persist stores remote changes), without
     * scheduling an outbound echo.
     */
    const setInboundState: typeof api.setState = (state, replace) => {
      const previousState = api.getState();

      inboundState = state;

      try {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
        originalSetState(state as any, replace as any);
      } catch (error) {
        // A subscriber threw, but zustand sets the state before it notifies:
        // the store holds the doc's data, so do not leave whenHydrated()
        // pending until some later batch succeeds.
        if (!Object.is(api.getState(), previousState)) {
          markHydrated();
        }
        throw error;
      } finally {
        inboundState = undefined;
      }
    };

    const creationDataMap = getDataMap();

    if (!isObsolete && creationDataMap !== undefined && !isEmptyMap(creationDataMap)) {
      initialState = computeInboundState(
        initialState,
        readReplicatedJson(creationDataMap, initialState),
        {
          syncedKeys: syncedKeySet,
          suppressTopLevelDeleteKeys: declaredDefaultKeys,
          jsonElementKeys,
          isSanitized: true,
        }
      );
      setInboundState(initialState, true);
      markHydrated(); // hydration source (a): synchronous initial patch
    }

    api.setState = (partial, replace) => {
      scheduleOutbound(api.getState());
      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
      originalSetState(partial as any, replace as any);
    };

    /*
     * Attach the per-store handle (api.yjs — the zustand/persist-style
     * augmentation). Consumers reach it through getYjsStoreHandle(store).
     */
    const handle: YjsStoreHandle = {
      hasHydrated: () => isHydrated,
      whenHydrated: () => hydratedPromise,
      markHydrated,
      flush: () => {
        if (isOutboundPending) {
          flushKeepingBaseline();
        }
      },
      isObsolete: () => isObsolete,
      destroy: () => {
        // Detach even when the flush throws (a value Yjs cannot store), or
        // the store the caller is discarding would leak after all.
        try {
          if (isOutboundPending) {
            flushOutbound();
          }
        } finally {
          detach();
        }
      },
    };

    (api as unknown as { yjs: YjsStoreHandle }).yjs = handle;

    /*
     * We do not initialize the Yjs map with the initial state here.
     * Doing so would trigger a transaction that could overwrite remote state
     * in offline-first scenarios (e.g. "late join"), because the local write
     * might appear newer than the remote state.
     *
     * See "Does not reset state on second join" test in index.spec.ts.
     */

    /*
     * Whenever the Yjs store changes, we perform a set operation on the local
     * Zustand store. We avoid using the Yjs enabled set to prevent unnecessary
     * ping-pong of updates.
     *
     * Inbound Microtask Batching: multiple Yjs transactions arriving within the
     * same event-loop tick are coalesced into a single patchStore call.
     * This reduces complexity from O(T×N) to O(1×N) per tick, preventing
     * main-thread blocking during bulk remote updates.
     */

    // Under scopedDiff: the top-level keys named by the foreign Yjs events of
    // the current inbound batch, plus a full-patch escape hatch for "the
    // scoped child map itself was (re)placed" events.
    let pendingInboundKeys: Set<string> | undefined;
    let hasPendingInboundFull = false;

    /*
     * Full store-relative paths of the changed nodes in this batch that sit
     * at least two segments deep. Yjs already tells us exactly which branch
     * changed; keeping the whole path lets the patch reconcile that branch
     * instead of re-reading the entire top-level key. A Y.Map event also
     * names the keys it added, replaced or removed, and each becomes a key
     * path of its own (`pendingInboundKeyPaths`), so adding a book or an
     * annotation reads the added value rather than the map it went into.
     */
    let pendingInboundPaths: InboundPath[] | undefined;
    let pendingInboundKeyPaths: InboundPath[] | undefined;
    /*
     * The top-level keys this batch changed at the top level (added,
     * replaced or deleted, or an edit inside a top-level array) or wrote
     * alongside this store's own flush. Only these keys are re-read whole;
     * top-level keys reconcile independently, so the deep paths under every
     * other key keep the path-scoped route.
     */
    let pendingShallowKeys: Set<string> | undefined;

    /**
     * JSON of the given top-level keys as the doc holds them now, for a
     * key-scoped patch: only those keys are read, and only what differs from
     * `state` is serialized (see readReplicatedJson; pass `isSanitized`). A key
     * the map lacks is left out, so the patch deletes it from state (unless
     * merge-defaults retains it).
     */
    const readKeysJson = (
      dataMap: yjs.Map<unknown> | undefined,
      keys: ReadonlySet<string>,
      state: unknown
    ): Record<string, unknown> =>
      { return dataMap === undefined ? {} : readInboundJson(dataMap, state, { "syncedKeys": keys, jsonElementKeys }) };

    /** Applies the doc changes of the current inbound batch to state. */
    const applyInboundBatch = () => {
      isUpdatePending = false;
      unappliedInboundTargets = undefined;

      /*
       * Take this batch's deep-path accumulators up front so every exit below
       * leaves a clean slate: a leftover shallow key would keep forcing the
       * slow route on later batches that do not need it.
       */
      const deepPaths = pendingInboundPaths ?? [];
      const keyPaths = pendingInboundKeyPaths ?? [];
      const shallowKeys = pendingShallowKeys ?? new Set<string>();

      pendingInboundPaths = undefined;
      pendingInboundKeyPaths = undefined;
      pendingShallowKeys = undefined;

      // A later transaction in this batch may have fired the poison pill: the
      // doc now holds newer-schema data the legacy store must never absorb.
      // Or the store was destroyed while the batch was queued.
      if (isDetached) {
        pendingInboundKeys = undefined;
        hasPendingInboundFull = false;

        return;
      }

      const storeForPatch = {
        ...api,
        "setState": setInboundState,
      };

      const dataMap = getDataMap();

      if (scopedDiff && !hasPendingInboundFull) {
        // Scoped inbound: re-read ONLY the affected top-level keys; the patched
        // subset is applied over the full state, so untouched keys keep their
        // object identity (referential stability).
        const collected = pendingInboundKeys;

        pendingInboundKeys = undefined;

        if (collected === undefined || collected.size === 0) {
          return;
        }

        const affectedKeys: ReadonlySet<string> = syncedKeySet
          ? new Set([...collected].filter((key) => syncedKeySet.has(key)))
          : collected;

        if (affectedKeys.size === 0) {
          return;
        }

        /*
         * Deep-path fast route: a branch named at least two segments below
         * the store root, and a map key changed below a top-level key, are
         * reconciled on their own, and only the shallow keys are re-read
         * whole. Avoids serializing and diffing a whole top-level value that
         * only had a deep change, which is O(total state) per inbound batch
         * — also when a small top-level field was written in the same batch.
         */
        if (dataMap !== undefined) {
          const currentState = storeForPatch.getState() as Record<string, unknown>;
          /** A key re-read whole below already covers every branch under it. */
          const isUnderDeepKey = (path: InboundPath): boolean =>
            { return !shallowKeys.has(String(path[0])) };
          const branchPaths = deepPaths.filter(isUnderDeepKey);
          const branchState = computeInboundStateForPaths(currentState, dataMap, branchPaths, {
            keyPaths: keyPaths.filter(isUnderDeepKey),
            syncedKeys: affectedKeys,
            jsonElementKeys,
          });

          // `undefined` = a named branch is missing on one side, so the
          // change is only visible above these paths: fall through to the
          // key-scoped patch of every affected key rather than dropping it.
          if (branchState !== undefined) {
            const shallowAffectedKeys = new Set([...shallowKeys].filter((key) => affectedKeys.has(key)));
            // Patched on top of the branches, so the batch is one setState.
            const nextState = shallowAffectedKeys.size === 0
              ? branchState
              : computeInboundState(branchState, readKeysJson(dataMap, shallowAffectedKeys, branchState), {
                isSanitized: true,
                syncedKeys: shallowAffectedKeys,
                suppressTopLevelDeleteKeys: declaredDefaultKeys,
                jsonElementKeys,
              });

            if (!Object.is(nextState, currentState)) {
              setInboundState(nextState as never, true);
            }
            markHydrated(); // hydration source (b): first applied inbound batch

            return;
          }
        }

        patchStore(storeForPatch, readKeysJson(dataMap, affectedKeys, storeForPatch.getState()), {
          isSanitized: true,
          syncedKeys: affectedKeys,
          suppressTopLevelDeleteKeys: declaredDefaultKeys,
          jsonElementKeys,
        });
        markHydrated(); // hydration source (b): first applied inbound batch

        return;
      }

      pendingInboundKeys = undefined;
      hasPendingInboundFull = false;

      patchStore(
        storeForPatch,
        dataMap === undefined ? {} : readReplicatedJson(dataMap, storeForPatch.getState()),
        {
          syncedKeys: syncedKeySet,
          suppressTopLevelDeleteKeys: declaredDefaultKeys,
          jsonElementKeys,
          isSanitized: true,
        }
      );
      markHydrated(); // hydration source (b): first applied inbound batch
    };

    const processBatch = () => {
      /*
       * Flush a pending local write into the doc first, while this batch
       * still counts as unapplied (so the flush writes only the local
       * change): patching state from the doc below would otherwise roll the
       * write back, and the later flush would find nothing to send.
       *
       * The batch is applied even when the flush throws (an observer of the
       * flush transaction, a value Yjs cannot store), and the error surfaces
       * afterwards: a batch left pending would keep isUpdatePending set, and
       * the observer would never queue another one.
       */
      try {
        if (isOutboundPending) {
          flushKeepingBaseline();
        }
      } finally {
        applyInboundBatch();
      }
    };

    /**
     * The root-relative path of an event's target, shared by every store on
     * the root map (see getInboundEvents) instead of `event.path`, which Yjs
     * recomputes on every read at O(index) per array ancestor. Array
     * positions hold a placeholder, since every reader cuts the path at its
     * first array index anyway, except where a position is read as a key:
     * below this store's scope key, the store key. Only a degenerate doc has
     * an array there (a scope key holding a Y.Array), and it takes
     * `event.path` for the real index.
     */
    const getEventPath = ({ event, path }: InboundEvent): InboundPath =>
      { return scopeKey !== undefined && path[0] === scopeKey && path[1] === UNCOUNTED_ARRAY_INDEX
        ? event.path
        : path };

    /**
     *
     * Narrows a batch that also carries this store's own flush (made inside a
     * caller's doc.transact, so it shares the caller's origin) to the
     * top-level keys whose doc value differs from what the flush wrote: the
     * caller's own writes. Returns undefined when the batch cannot be
     * narrowed (the scoped child was replaced or removed after the flush).
     */
    const getForeignKeys = (
      events: readonly InboundEvent[],
      ownFlush: OwnFlush
    ): Set<string> | undefined => {
      const { dataMap, state } = ownFlush;

      if (getDataMap() !== dataMap) {
        return undefined;
      }

      const changedKeys = new Set<string>();

      for (const inbound of events) {
        const { event } = inbound;
        const path = getEventPath(inbound);

        if (scopeKey !== undefined && path.length === 0) {
          // The scoped child itself was placed in this transaction. Yjs raises
          // no events inside a type created in the same transaction, so every
          // key it has held is a candidate: `_map` also keeps a key set and
          // deleted again (say, the flush created it and the caller deleted
          // it), which keys() leaves out.
          if (event.keys.has(scopeKey)) {
            for (const key of dataMap._map.keys()) {
              changedKeys.add(key);
            }
          }
        } else if (scopeKey === undefined || String(path[0]) === scopeKey) {
          const storePath = scopeKey === undefined ? path : path.slice(1);

          if (storePath.length > 0) {
            changedKeys.add(String(storePath[0]));
          } else {
            // keysChanged, not keys: the latter leaves out a key that
            // did not exist before the transaction and was set and deleted
            // inside it, such as one the flush created and the caller deleted.
            for (const key of (event as yjs.YMapEvent<unknown>).keysChanged as Set<string>) {
              changedKeys.add(key);
            }
          }
        }
      }

      const foreignKeys = new Set<string>();

      /*
       * Compare the doc value with the form the flush stored state[key] in
       * (toJsonElement: an array's holes and undefined elements as null, no
       * functions), not with state[key] itself: a state array holding a
       * hole compares unequal to the null stored for it, which would take
       * the store's own write for the caller's. That form is a deep copy,
       * so compare with state[key] first: equal to it is also equal to its
       * stored form, and most keys here are the store's own unchanged write.
       */
      for (const key of changedKeys) {
        const value = dataMap.get(key);
        let isFlushed = !Object.hasOwn(state, key);

        if (dataMap.has(key)) {
          const json: unknown = !isFlushed && value instanceof yjs.AbstractType ? value.toJSON() : value;

          isFlushed = !isFlushed && (
            isDeepEqualForDiff(json, state[key]) ||
            isDeepEqualForDiff(json, toJsonElement(state[key]))
          );
        }

        if (!isFlushed) {
          foreignKeys.add(key);
        }
      }

      return foreignKeys;
    };

    const onRootEvents = (
      events: yjs.YEvent<yjs.AbstractType<unknown>>[],
      transaction: yjs.Transaction
    ): void => {
      // Yjs finishes the listener array it is iterating, so a store detached
      // by an earlier listener of this transaction is still called once.
      if (isDetached) {
        return;
      }

      // 1. Poison Pill Check.
      const incomingVersion = getNewerSchemaVersion();

      if (incomingVersion !== undefined) {
        isObsolete = true;
        detach();
        onObsolete?.(incomingVersion);

        return;
      }

      // Scope relevance filter: without scoping every event is relevant; with
      // scoping only transactions touching scope.key reach the store. Sibling
      // entries never trigger inbound patches.
      const scopeEvents = scopeKey === undefined ? undefined : getScopeEvents(events, scopeKey);

      if (scopeEvents?.length === 0) {
        return;
      }

      // A flush made inside a caller's doc.transact shares the caller's
      // origin, so the origin checks below would take it for a remote write.
      // Narrow such a batch to the caller's writes; none means a local echo.
      const ownFlush = transaction.meta.get(api) as OwnFlush | undefined;
      const foreignKeys = ownFlush === undefined ? undefined : getForeignKeys(scopeEvents ?? getInboundEvents(events), ownFlush);

      if (foreignKeys?.size === 0) {
        return;
      }

      // 2. Initial Load Handling.
      if (!isLoaded && transaction.origin !== api) {
        isLoaded = true;
        onLoaded?.();

        // onLoaded may destroy the store: collect nothing for it.
        if (hasDetached()) {
          return;
        }
      }

      // 3. Local Echo Suppression.
      // If we originated this transaction, the Zustand store is already
      // up-to-date. Skip the round-trip entirely.
      if (transaction.origin === api) {
        return;
      }

      if (scopedDiff && foreignKeys !== undefined) {
        // Only the caller's writes are inbound: the store already holds what
        // it flushed itself. They are re-read whole.
        pendingInboundKeys = pendingInboundKeys ?? new Set<string>();
        pendingShallowKeys = pendingShallowKeys ?? new Set<string>();

        for (const key of foreignKeys) {
          pendingInboundKeys.add(key);
          pendingShallowKeys.add(key);
        }
      } else if (scopedDiff) {
        // Scoped inbound: collect the affected top-level keys across the
        // microtask batch. Key positions shift by one level under `scope`.
        pendingInboundKeys = pendingInboundKeys ?? new Set<string>();
        const keys = pendingInboundKeys;

        pendingInboundPaths = pendingInboundPaths ?? [];
        pendingInboundKeyPaths = pendingInboundKeyPaths ?? [];
        pendingShallowKeys = pendingShallowKeys ?? new Set<string>();

        const paths = pendingInboundPaths;
        const keyPaths = pendingInboundKeyPaths;
        const shallowKeys = pendingShallowKeys;

        /**
         * Records what an event below the store root changed. A Y.Map
         * event names the keys it added, replaced or removed
         * (`keysChanged`), so when no array index sits above them each key
         * is a stable key path and the patch reads only that key, not the
         * whole map (for a map directly under a top-level key, the whole
         * key). Any other event names the branch at its path, cut at the
         * first array index, which may be miscounted or stale by the time
         * the batch runs (see truncateAtArrayIndex); a branch under two
         * segments makes its top-level key shallow, re-read whole.
         */
        const collectBranchEvent = (
          event: yjs.YEvent<yjs.AbstractType<unknown>>,
          storePath: InboundPath
        ): void => {
          keys.add(String(storePath[0]));

          const path = truncateAtArrayIndex(storePath);

          if (event.target instanceof yjs.Map && path.length === storePath.length) {
            for (const key of (event as yjs.YMapEvent<unknown>).keysChanged as Set<string>) {
              keyPaths.push([...path, key]);
            }
          } else if (path.length >= 2) {
            paths.push([...path]);
          } else {
            shallowKeys.add(String(storePath[0]));
          }
        };

        /*
         * The event path is relative to the ROOT map, so under `scope` the
         * store-relative path is the tail after the scope segment. An event
         * on the store root itself (a top-level key added, replaced or
         * deleted) makes that key shallow: the key-scoped patch reconciles
         * that whole key and applies the merge-defaults delete suppression.
         */
        for (const inbound of scopeEvents ?? getInboundEvents(events)) {
          const { event } = inbound;
          const eventPath = getEventPath(inbound);

          if (scopeKey === undefined) {
            if (eventPath.length > 0) {
              collectBranchEvent(event, eventPath);
            } else {
              for (const key of event.keys.keys()) {
                keys.add(key);
                shallowKeys.add(key);
              }
            }
          } else if (eventPath.length === 0) {
            // The scoped child itself was inserted/replaced/deleted on the root
            // map: fall back to a full inbound patch for this batch.
            if (event.keys.has(scopeKey)) {
              hasPendingInboundFull = true;
            }
          } else if (String(eventPath[0]) === scopeKey) {
            if (eventPath.length === 1) {
              for (const key of event.keys.keys()) {
                keys.add(key);
                shallowKeys.add(key);
              }
            } else {
              collectBranchEvent(event, eventPath.slice(1));
            }
          }
        }
      }

      // Until processBatch applies this transaction, a flush must not undo
      // it: record what it changed (see patchSharedTypeScoped).
      unappliedInboundTargets = unappliedInboundTargets ?? createUnappliedTargets();

      if (scopeEvents === undefined) {
        for (const event of events) {
          recordUnappliedEvent(unappliedInboundTargets, event);
        }
      } else {
        for (const { event } of scopeEvents) {
          recordUnappliedEvent(unappliedInboundTargets, event);
        }
      }

      // 4. Microtask Coalescing.
      // Schedule at most one synchronisation per event-loop tick.
      if (!isUpdatePending) {
        isUpdatePending = true;
        queueMicrotask(processBatch);
      }
    };

    /**
     * Turns sync off for good and drops everything held only for it. The
     * doc's listener is what keeps the store (its state and subscribers)
     * reachable, and it costs every later transaction a call. The flush and
     * batch microtasks already queued find nothing pending.
     */
    detach = () => {
      if (isDetached) {
        return;
      }

      isDetached = true;
      rootMap.unobserveDeep(onRootEvents);

      isOutboundPending = false;
      isBackfillDeferred = false;
      batchPreviousState = undefined;
      unappliedInboundTargets = undefined;
      pendingInboundKeys = undefined;
      hasPendingInboundFull = false;
      pendingInboundPaths = undefined;
      pendingInboundKeyPaths = undefined;
      pendingShallowKeys = undefined;
    };

    // A store obsolete at creation never syncs, so it never listens.
    if (!isDetached) {
      rootMap.observeDeep(onRootEvents);
    }

    // Return the initial state to create or the next middleware.
    return initialState;
  };
};

export default yjsImpl as unknown as Yjs;
