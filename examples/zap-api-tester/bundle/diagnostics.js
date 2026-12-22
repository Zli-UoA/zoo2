async function zapTesterFetchDiagnosis() {
  const url = "https://example.org/";
  const controller = new AbortController();
  let reportBlock;
  const blocked = new Promise((resolve) => { reportBlock = resolve; });
  function onViolation(event) {
    if (event.isTrusted && event.disposition === "enforce" &&
        event.effectiveDirective === "connect-src" &&
        (event.blockedURI === url || event.blockedURI === new URL(url).origin)) {
      reportBlock(true);
    }
  }
  document.addEventListener("securitypolicyviolation", onViolation);
  const timer = setTimeout(() => {
    controller.abort();
    reportBlock(false);
  }, 3000);
  try {
    await fetch(url, { mode: "no-cors", credentials: "omit", signal: controller.signal });
    return "FAIL: 応答を受信";
  } catch {
    // The browser can deliver the CSP event after rejecting fetch.
    return await blocked ? "PASS: CSP の connect-src で拒否" : "判定不可: 遮断の証拠なし（通信エラーまたは時間切れ）";
  } finally {
    clearTimeout(timer);
    document.removeEventListener("securitypolicyviolation", onViolation);
  }
}
