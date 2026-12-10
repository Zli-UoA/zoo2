import XCTest

final class AppCardUITests: XCTestCase {
    private let blockID = "66666666-6666-4666-8666-666666666666"

    private func launch(_ extra: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace", "--uitesting-app-cards"] + extra
        app.launch()
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        return app
    }

    @MainActor func testCardWithEmptyBodyAndAttachmentIsShown() {
        let app = launch()
        let titles = app.descendants(matching: .any).matching(NSPredicate(format: "identifier ENDSWITH '-0-title' AND identifier BEGINSWITH 'message-card-'"))
        XCTAssertTrue(titles.firstMatch.waitForExistence(timeout: 10))
        XCTAssertEqual(titles.firstMatch.label, "ビルド失敗")
        // https 以外の URL は、リンクにしない。
        let insecure = app.descendants(matching: .any).matching(NSPredicate(format: "identifier ENDSWITH '-1-title' AND identifier BEGINSWITH 'message-card-'")).firstMatch
        XCTAssertTrue(insecure.waitForExistence(timeout: 5))
        XCTAssertFalse(app.links["http のリンク"].exists)
        // 本文が空なので、本文の代わりの文言は出ない。
        XCTAssertFalse(app.staticTexts["添付ファイルまたはアプリのメッセージ"].exists)
        // 実際の代替本文（「アプリのメッセージ」）も、カードと並べて出さない。
        XCTAssertFalse(app.descendants(matching: .any)["message-content-22222222-2222-4222-8222-222222222222"].exists)
    }

    @MainActor func testLongDescriptionCanBeExpanded() {
        let app = launch()
        let toggle = app.descendants(matching: .any).matching(NSPredicate(format: "identifier ENDSWITH '-0-toggle'")).firstMatch
        XCTAssertTrue(toggle.waitForExistence(timeout: 10))
        XCTAssertEqual(toggle.label, "もっと見る")
        toggle.tap()
        XCTAssertTrue(app.buttons["折りたたむ"].waitForExistence(timeout: 5))
    }

    @MainActor func testBlocksHideBodyAndShowUnfurl() {
        let app = launch()
        let block = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'message-block-' AND identifier ENDSWITH '-0-title'")).firstMatch
        XCTAssertTrue(block.waitForExistence(timeout: 10))
        XCTAssertEqual(block.label, "ブロックのカード")
        XCTAssertTrue(app.staticTexts["ブロックの説明"].exists)
        // 操作先のアプリ（app_origin_id）があるので、旧形式のボタンも押せる。
        XCTAssertTrue(app.buttons["実行"].isEnabled)
        XCTAssertFalse(app.staticTexts["message-content-\(blockID)"].exists)
        XCTAssertTrue(app.staticTexts["Tracker · APP"].exists)
        let unfurl = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'message-unfurl-' AND identifier ENDSWITH '-0-title'")).firstMatch
        XCTAssertEqual(unfurl.label, "展開のカード")
    }
}
