/**
 * 通話の画面を出す別のウィンドウ。
 *
 * 通話の接続（WebRTC）と映像のトラックはメインのウィンドウの JavaScript に置いたまま、React の
 * ポータルで別のウィンドウの文書に描く。別の JavaScript の環境（別のタブや Tauri の別の画面）では
 * トラックを渡せないため、同じオリジンの空のウィンドウを開く。
 *
 * - Document Picture-in-Picture（Chrome・Edge）があれば使う。常に手前に出る。
 * - なければ `window.open` の小さいウィンドウ。デスクトップ版（Tauri）は、この `about:blank` の
 *   ウィンドウを常に手前に出す別のウィンドウとして作る（`desktop-tauri/src-tauri/src/window.rs`）。
 */

interface DocumentPictureInPictureApi {
  requestWindow(options?: { width?: number; height?: number }): Promise<Window>;
}

const WIDTH = 480;
const HEIGHT = 400;
/** `window.open` の名前。開き直したときに、前のウィンドウを使い回す。 */
const WINDOW_NAME = "zoo-call-window";

/**
 * 別のウィンドウを開く。利用者の操作（クリック）の中で、待たずに呼ぶ（待つと、ブラウザーが
 * ポップアップを止める）。開けなければ null。
 */
export async function openCallWindow(title: string): Promise<Window | null> {
  let win: Window | null = null;
  // 対応していないブラウザーでは、プロパティがない（型の定義も環境によって違うので、ここで決める）
  const pip = (window as unknown as { documentPictureInPicture?: DocumentPictureInPictureApi })
    .documentPictureInPicture;
  if (pip) {
    try {
      win = await pip.requestWindow({ width: WIDTH, height: HEIGHT });
    } catch {
      win = null;
    }
  }
  if (!win) {
    win = window.open("about:blank", WINDOW_NAME, `popup,width=${WIDTH},height=${HEIGHT}`);
  }
  if (!win) return null;
  try {
    prepareCallWindow(win, title);
  } catch {
    // 別のオリジンになった（開けたが触れない）ときは使わない
    win.close();
    return null;
  }
  return win;
}

/** メインのウィンドウの見た目（スタイル・テーマ・言語）を、別のウィンドウに写す。 */
function prepareCallWindow(win: Window, title: string) {
  const doc = win.document;
  doc.title = title;
  if (!doc.head.querySelector('meta[name="viewport"]')) {
    const meta = doc.createElement("meta");
    meta.name = "viewport";
    meta.content = "width=device-width, initial-scale=1";
    doc.head.append(meta);
  }
  for (const node of document.head.querySelectorAll('style, link[rel="stylesheet"]'))
    doc.head.append(node.cloneNode(true));
  copyAttributes(document.documentElement, doc.documentElement);
  doc.body.className = document.body.className;
  const base = doc.createElement("style");
  base.textContent = "html, body { height: 100%; margin: 0; overflow: hidden; }";
  doc.head.append(base);
}

function copyAttributes(from: Element, to: Element) {
  for (const name of to.getAttributeNames()) if (!from.hasAttribute(name)) to.removeAttribute(name);
  for (const { name, value } of from.attributes) to.setAttribute(name, value);
}

/**
 * 別のウィンドウを開いている間、メインのウィンドウのスタイルとテーマの変化を写し続ける
 * （遅れて読み込むスタイルや、テーマ・言語の切り替え）。止める関数を返す。
 */
export function syncCallWindow(win: Window): () => void {
  const head = new MutationObserver((records) => {
    for (const record of records)
      for (const node of record.addedNodes)
        if (
          node instanceof HTMLStyleElement ||
          (node instanceof HTMLLinkElement && node.rel === "stylesheet")
        )
          win.document.head.append(node.cloneNode(true));
  });
  head.observe(document.head, { childList: true });
  const root = new MutationObserver(() =>
    copyAttributes(document.documentElement, win.document.documentElement),
  );
  root.observe(document.documentElement, { attributes: true });
  return () => {
    head.disconnect();
    root.disconnect();
  };
}
