import { afterEach, expect, it, vi } from "vite-plus/test";

import {
  HOME_VISIBLE_STORAGE_KEY,
  isHomeVisible,
  setHomeVisible,
  subscribeHomeVisible,
} from "./homeVisibility";

afterEach(() => vi.unstubAllGlobals());

function stubWindow(storage: Pick<Storage, "getItem" | "setItem">) {
  const target = new EventTarget();
  vi.stubGlobal(
    "window",
    Object.assign(target, {
      get localStorage() {
        return storage;
      },
    }),
  );
  return target;
}

it("shows Home by default and hides it only after it is turned off", () => {
  const values = new Map<string, string>();
  const target = stubWindow({
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
  });
  const notify = vi.fn();
  const unsubscribe = subscribeHomeVisible(notify);
  expect(isHomeVisible()).toBe(true);

  setHomeVisible(false);
  expect(values.get(HOME_VISIBLE_STORAGE_KEY)).toBe("false");
  expect(isHomeVisible()).toBe(false);
  expect(notify).toHaveBeenCalledTimes(1);

  // ほかのタブで戻したときも、保存値を読み直す。
  values.set(HOME_VISIBLE_STORAGE_KEY, "true");
  target.dispatchEvent(Object.assign(new Event("storage"), { key: HOME_VISIBLE_STORAGE_KEY }));
  expect(isHomeVisible()).toBe(true);
  expect(notify).toHaveBeenCalledTimes(2);
  unsubscribe();
});

it("keeps the choice for this tab when storage is blocked", () => {
  stubWindow({
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
  });
  setHomeVisible(false);
  expect(isHomeVisible()).toBe(false);
  setHomeVisible(true);
  expect(isHomeVisible()).toBe(true);
});
