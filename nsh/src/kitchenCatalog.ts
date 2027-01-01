import { signal } from "nsh";
import catalogUrl from "./emoji-kitchen.json?url";
import type { KitchenCatalog } from "./kitchen";

const catalog = signal<KitchenCatalog | null>(null);
const failed = signal(false);
let catalogPromise: Promise<KitchenCatalog | null> | null = null;

export function kitchenCatalog(): KitchenCatalog | null {
  return catalog();
}

export function kitchenCatalogError(): boolean {
  return failed();
}

/** Load the bundled Emoji Kitchen catalog once, lazily, when a picker or image needs it. */
export function loadKitchenCatalog(): Promise<KitchenCatalog | null> {
  const loaded = catalog();
  if (loaded) return Promise.resolve(loaded);
  if (!catalogPromise) {
    failed.set(false);
    catalogPromise = fetch(catalogUrl)
      .then(async (response) => {
        if (!response.ok) throw new Error("Could not load the emoji catalog");
        const value = (await response.json()) as KitchenCatalog;
        catalog.set(value);
        failed.set(false);
        return value;
      })
      .catch(() => {
        failed.set(true);
        catalogPromise = null;
        return null;
      });
  }
  return catalogPromise;
}

export function retryKitchenCatalog(): Promise<KitchenCatalog | null> {
  catalogPromise = null;
  failed.set(false);
  return loadKitchenCatalog();
}
