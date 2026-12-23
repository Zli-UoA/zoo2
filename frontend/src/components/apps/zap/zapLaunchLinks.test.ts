import { expect, it } from "vite-plus/test";
import { zapLaunchLinks } from "./zapLaunchLinks";

const web = "https://web.zoo.test";
const api = "https://api.zoo.test";
const id = "96f706ae-daa2-41b9-b35d-14eaf3c8c340";

it.each(["index.html#C + D", "index.html#C++", "index.html?q=%2B&space=%20#日本語 +"])(
  "QR と端末起動 URL のページ指定を iOS でも復元できる (%s)",
  (page) => {
    const { publicUrl, launch } = zapLaunchLinks(web, api, id, id, page);
    const path = `/zap/${id}?preview=${id}&page=${encodeURIComponent(page)}`;
    expect(publicUrl).toBe(web + path);
    expect(new URL(launch).searchParams.get("url")).toBe(api + path);
  },
);

it("ページ未指定なら余分なクエリを追加しない", () => {
  const { publicUrl, launch } = zapLaunchLinks(web, "", id);
  expect(publicUrl).toBe(`${web}/zap/${id}`);
  expect(new URL(launch).searchParams.get("url")).toBe(publicUrl);
});
