import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vite-plus/test";

const callback = readFileSync(
  new URL("../../../public/auth/reauth-callback.js", import.meta.url),
  "utf8",
);

const PENDING = "nsh:works.zli.zoo.nsh:zoo.nsh.reauth.pending.";
const RESULT = "nsh:works.zli.zoo.nsh:zoo.nsh.reauth.";

function runCallback(state: string, pending: "active" | "expired" | "absent" = "active") {
  const store = new Map<string, string>();
  if (pending === "active") {
    store.set(`${PENDING}${state}`, String(Date.now() + 60_000));
  } else if (pending === "expired") {
    store.set(`${PENDING}${state}`, String(Date.now() - 1));
  }
  const messages: unknown[] = [];
  runInNewContext(callback, {
    URLSearchParams,
    window: {
      location: {
        search: `?code=code-1&state=${encodeURIComponent(state)}`,
        pathname: "/auth/reauth-callback.html",
      },
      history: { replaceState() {} },
      opener: {
        postMessage(message: unknown) {
          messages.push(message);
        },
      },
      close() {},
    },
    BroadcastChannel: class {
      postMessage(message: unknown) {
        messages.push(message);
      }
      close() {}
    },
    localStorage: {
      getItem(key: string) {
        return store.get(key) ?? null;
      },
      setItem(key: string, value: string) {
        store.set(key, value);
      },
      removeItem(key: string) {
        store.delete(key);
      },
    },
  });
  return { store, messages };
}

describe("NSH reauthentication callback", () => {
  it("saves an NSH authorization code only while that request is waiting", () => {
    const state = "nsh_active";
    const { store } = runCallback(state, "active");
    const saved = store.get(`${RESULT}${state}`);
    expect(saved).toBeDefined();
    expect(JSON.parse(saved ?? "{}")).toMatchObject({ code: "code-1", state });
    expect(store.has(`${PENDING}${state}`)).toBe(false);
  });

  it("ignores a late callback after the request was cancelled or timed out", () => {
    const { store } = runCallback("nsh_cancelled", "absent");
    expect([...store.keys()]).toEqual([]);
  });

  it("ignores a callback after the waiting marker has expired", () => {
    const { store } = runCallback("nsh_expired", "expired");
    expect([...store.keys()]).toEqual([]);
  });

  it("does not save codes for the existing web reauthentication flow", () => {
    const state = "web_state";
    const { store } = runCallback(state, "absent");
    expect([...store.keys()]).toEqual([]);
  });
});
