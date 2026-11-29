import XCTest

final class LinkPreviewUITests: XCTestCase {
    @MainActor func testCardsAndNavigation() {
        cards(dark: false)
    }

    @MainActor func testDarkCardsAndNavigation() {
        cards(dark: true)
    }

    @MainActor private func cards(dark: Bool) {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace", "--uitesting-link-previews", "-zoo.appearance", dark ? "dark" : "light"]
        app.launch()
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        let preview = app.buttons["link-preview-https://example.test/doc"]
        XCTAssertTrue(preview.waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["リンクプレビューの資料"].waitForExistence(timeout: 10))
        let message = app.buttons.containing(.staticText, identifier: "明日の作業の手順をまとめました。").firstMatch
        for _ in 0..<4 where !message.isHittable { app.swipeUp() }
        XCTAssertTrue(message.waitForExistence(timeout: 5))
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = dark ? "リンクカードのダーク表示" : "リンクカードのライト表示"
        attachment.lifetime = .keepAlways
        add(attachment)
        message.tap()
        XCTAssertTrue(app.buttons["channel-details"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["channel-details"].label.contains("開発"))
    }

    @MainActor func testEncryptedExternalPreviewRequiresTap() {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace", "--uitesting-link-previews", "--uitesting-manual-previews"]
        app.launch()
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        let load = app.buttons["リンクのプレビューを読み込む"]
        XCTAssertTrue(load.waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["link-preview-https://example.test/doc"].exists)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label == %@", "#開発")).firstMatch.exists)
        load.tap()
        XCTAssertTrue(app.staticTexts["リンクプレビューの資料"].waitForExistence(timeout: 10))
    }
}
