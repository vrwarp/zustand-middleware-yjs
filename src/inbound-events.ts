import * as yjs from "yjs";
import {
  getEventPathWithoutIndices,
  type InboundPath,
  UNCOUNTED_ARRAY_INDEX,
} from "./patching";

type DeepEvent = yjs.YEvent<yjs.AbstractType<unknown>>;

/** A deep event with its path from the root map (see getInboundEvents). */
export interface InboundEvent {
  event: DeepEvent;
  path: InboundPath;
}

interface InboundEventBatch {
  all: readonly InboundEvent[];
  /** Built when the first scoped store asks (see getScopeEvents). */
  byRootKey?: Map<string, InboundEvent[]>;
  /** The event on the root map itself, if it changed. */
  rootEvent?: InboundEvent;
}

/*
 * Yjs hands every deep observer of one root map the same `events` array, so
 * what one store works out about it serves all the others. Keyed by the array
 * rather than by event: one weak entry per transaction, which dies with it.
 */
const batches = new WeakMap<readonly DeepEvent[], InboundEventBatch>();

const getBatch = (events: readonly DeepEvent[]): InboundEventBatch => {
  const known = batches.get(events);

  if (known !== undefined) {
    return known;
  }

  const batch: InboundEventBatch = {
    all: events.map((event) => {
      const path = getEventPathWithoutIndices(event);

      // The first segment is read as a key, so it needs the real index. Only
      // a degenerate doc has list items directly under the root map.
      return { event, path: path[0] === UNCOUNTED_ARRAY_INDEX ? event.path : path };
    }),
  };

  batches.set(events, batch);

  return batch;
};

/**
 * The events of one transaction with their paths, each path computed once
 * however many stores observe the root map. Array positions below the first
 * segment hold a placeholder (see getEventPathWithoutIndices).
 *
 * @param events - The array Yjs passed to the deep observer.
 * @returns The events in their original order.
 */
export const getInboundEvents = (events: readonly DeepEvent[]): readonly InboundEvent[] =>
  { return getBatch(events).all };

/**
 * The events that concern the store under `scopeKey`: those below that key,
 * preceded by the root map's own event when it names the key. The grouping is
 * shared too, so a store whose siblings changed pays one lookup, not a scan.
 *
 * @param events - The array Yjs passed to the deep observer.
 * @param scopeKey - The root map key the store lives under.
 * @returns The relevant events in their original order; empty if none.
 */
export const getScopeEvents = (
  events: readonly DeepEvent[],
  scopeKey: string
): readonly InboundEvent[] => {
  const batch = getBatch(events);

  if (batch.byRootKey === undefined) {
    batch.byRootKey = new Map();

    for (const inbound of batch.all) {
      if (inbound.path.length === 0) {
        batch.rootEvent = inbound;
      } else {
        const rootKey = String(inbound.path[0]);
        const group = batch.byRootKey.get(rootKey);

        if (group === undefined) {
          batch.byRootKey.set(rootKey, [inbound]);
        } else {
          group.push(inbound);
        }
      }
    }
  }

  const below = batch.byRootKey.get(scopeKey) ?? [];

  // Yjs sorts by path length, so the root map's event comes first. `keys`,
  // not `changes.keys`: the same map, without the added/deleted/delta parts.
  return batch.rootEvent?.event.keys.has(scopeKey) === true
    ? [batch.rootEvent, ...below]
    : below;
};

const noKeys: ReadonlySet<string> = new Set<string>();

/**
 * The shared types changed by the transactions not yet applied to state, each
 * with the keys changed in it when it is a Y.Map.
 */
export interface UnappliedTargets {
  keysByTarget: Map<yjs.AbstractType<unknown>, ReadonlySet<string>>;
  /** The sets made here, which may be added to, unlike the events' own. */
  merged: Map<yjs.AbstractType<unknown>, Set<string>>;
}

/**
 * Starts a record of unapplied changes.
 *
 * @returns An empty record.
 */
export const createUnappliedTargets = (): UnappliedTargets =>
  { return { keysByTarget: new Map(), merged: new Map() } };

/**
 * Records what one event changed. This runs for every event but is read only
 * if a local flush lands in the same tick, so it refers to the event's own
 * key set, which nothing changes once the observers run, and copies only
 * when transactions change different keys of the same map.
 *
 * @param targets - The record to add to.
 * @param event - The event.
 */
export const recordUnappliedEvent = (
  targets: UnappliedTargets,
  event: DeepEvent
): void => {
  const { keysByTarget, merged } = targets;
  const { target } = event;
  const keys = target instanceof yjs.Map
    ? (event as yjs.YMapEvent<unknown>).keysChanged as Set<string>
    : noKeys;
  const known = keysByTarget.get(target);

  if (known === undefined) {
    keysByTarget.set(target, keys);

    return;
  }

  let own = merged.get(target);

  for (const key of keys) {
    if (own === undefined && !known.has(key)) {
      own = new Set(known);
      merged.set(target, own);
      keysByTarget.set(target, own);
    }
    own?.add(key);
  }
};
