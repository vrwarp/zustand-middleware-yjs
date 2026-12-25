/*
 * Zustand sets the state before it notifies, so a subscriber that throws on
 * the first inbound batch leaves a store that holds the doc's data. It must
 * then count as hydrated, or whenHydrated() stays pending until some later
 * batch succeeds. jsdom reports the error itself to the window "error" event.
 */
import * as yjs from "yjs";
import { type StateCreator, createStore } from "zustand/vanilla";
import createYjsMiddleware, { getYjsStoreHandle } from "./index";

type State = Record<string, unknown>;

const errors: unknown[] = [];
const onError = (event: ErrorEvent): void => {
  errors.push(event.error);
  event.preventDefault();
};

beforeEach(() => {
  errors.length = 0;
  window.addEventListener("error", onError);
});

afterEach(() => { window.removeEventListener("error", onError); });

it.each([["scopedDiff", true], ["full diff", false]])("hydrates although a subscriber throws (%s)", async (unusedLabel, scopedDiff) => {
  const doc = new yjs.Doc();
  const store = createStore<State>()(
    createYjsMiddleware(doc, "shared", (() => ({ "count": 0 })) as StateCreator<State>, { scopedDiff })
  );
  const handle = getYjsStoreHandle(store);
  const failure = new Error("subscriber");
  const onHydrated = jest.fn();

  store.subscribe(() => { throw failure; });
  void handle.whenHydrated().then(onHydrated);
  expect(handle.hasHydrated()).toBe(false);

  doc.getMap("shared").set("count", 1);
  await new Promise((resolve) => { setTimeout(resolve, 0); });

  expect(store.getState()).toEqual({ "count": 1 });
  expect(errors).toEqual([failure]);
  expect(handle.hasHydrated()).toBe(true);
  expect(onHydrated).toHaveBeenCalledTimes(1);
});
