import Foundation
import Testing
import WebKit
@testable import Zoo

@MainActor
@Suite("ZAP の同一文書内の履歴")
struct ZapBackHistoryTests {
    @Test("フラグメント移動と戻る操作に追随し、終了後は更新しない")
    func followsSameDocumentNavigationUntilStopped() async throws {
        let page = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID()).html")
        try "<html><title>ZAP</title></html>".write(to: page, atomically: true, encoding: .utf8)
        defer { try? FileManager.default.removeItem(at: page) }

        let browser = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
        let history = ZapBackHistory(browser)
        defer {
            history.stop()
            browser.stopLoading()
        }
        browser.loadFileURL(page, allowingReadAccessTo: page)
        try await wait { browser.title == "ZAP" && !browser.isLoading }
        #expect(!history.canGoBack)

        browser.evaluateJavaScript("location.hash = 'details'") { _, _ in }
        try await wait { history.canGoBack }
        browser.goBack()
        try await wait { !history.canGoBack }

        browser.evaluateJavaScript("history.pushState({}, '')") { _, _ in }
        try await wait { history.canGoBack }
        history.stop()
        #expect(!history.canGoBack)
        browser.goBack()
        try await wait { !browser.canGoBack }
        browser.goForward()
        try await wait { browser.canGoBack }
        #expect(!history.canGoBack)
    }

    private func wait(until condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while !condition(), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        try #require(condition())
    }
}
