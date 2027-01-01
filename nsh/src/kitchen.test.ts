import { expect, test } from "nsh/test";
import {
  filterKitchenEmojis,
  kitchenEmojis,
  kitchenFromShortcode,
  kitchenGlyph,
  kitchenImageUrl,
  kitchenLabel,
  kitchenParts,
  kitchenShortcode,
  kitchenValue,
  reactionKey,
  type KitchenCatalog,
} from "./kitchen";

test("kitchen values normalize order, variation selectors and shortcodes", () => {
  expect(kitchenParts("kitchen:1f600_1f431")).toEqual(["1f600", "1f431"]);
  expect(kitchenParts("kitchen:😀_🐱")).toEqual(["1f600", "1f431"]);
  expect(kitchenParts("kitchen:1f600-fe0f_1f431")).toEqual(["1f600", "1f431"]);
  expect(kitchenParts("kitchen:1f600")).toBeNull();
  expect(kitchenParts("kitchen:1f600_")).toBeNull();
  expect(kitchenValue("1f600", "1f431")).toBe("kitchen:1f431_1f600");
  expect(kitchenShortcode("kitchen:1f600_1f431")).toBe(":kitchen_1f431_1f600:");
  expect(kitchenFromShortcode("kitchen_1f600_1f431")).toBe("kitchen:1f431_1f600");
  expect(reactionKey(":kitchen_1f600_1f431:")).toBe("kitchen:1f431_1f600");
  expect(kitchenLabel("kitchen:1f431_1f600")).toBe("🐱 + 😀");
  expect(kitchenGlyph("kitchen:1f431_1f600")).toBe("🐱");
});

test("kitchen catalog resolves only shared image pairs and filters by name", () => {
  const catalog: KitchenCatalog = {
    emojis: [
      ["1f431", "🐱", "cat_face"],
      ["1f600", "😀", "grinning_face"],
    ],
    dates: ["20230301"],
    pairs: { "0_1": 1 },
  };
  expect(kitchenImageUrl(catalog, "kitchen:1f600_1f431")).toBe(
    "https://www.gstatic.com/android/keyboard/emojikitchen/20230301/u1f600/u1f600_u1f431.png",
  );
  expect(kitchenImageUrl(catalog, "kitchen:1f431_1f600")).toBe(
    "https://www.gstatic.com/android/keyboard/emojikitchen/20230301/u1f600/u1f600_u1f431.png",
  );
  expect(kitchenImageUrl(catalog, "kitchen:1f431_1f60a")).toBeNull();
  const emojis = kitchenEmojis(catalog);
  expect(filterKitchenEmojis(emojis, "cat").map((emoji) => emoji.codepoint)).toEqual([
    "1f431",
  ]);
  expect(filterKitchenEmojis(emojis, "grinning").map((emoji) => emoji.codepoint)).toEqual([
    "1f600",
  ]);
});
