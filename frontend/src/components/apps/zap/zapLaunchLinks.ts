export function zapLaunchLinks(
  webOrigin: string,
  apiBaseUrl: string,
  appId: string,
  previewVersion?: string,
  page?: string,
) {
  const url = new URL(`/zap/${encodeURIComponent(appId)}`, webOrigin);
  if (previewVersion) url.searchParams.set("preview", previewVersion);
  if (page) url.searchParams.set("page", page);
  // iOS の URLQueryItem は空白を表す + を復号しない。文字の + は既に %2B。
  url.search = url.search.replaceAll("+", "%20");
  const workspace = new URL(apiBaseUrl || webOrigin, webOrigin);
  const destination = new URL(url.pathname + url.search, workspace.origin);
  return {
    publicUrl: url.href,
    launch: `zoo2-zap://open?url=${encodeURIComponent(destination.href)}`,
  };
}
