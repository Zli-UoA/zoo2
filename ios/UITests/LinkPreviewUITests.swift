import XCTest

final class LinkPreviewUITests: XCTestCase {
    @MainActor func testForwardWithoutCommentShowsOriginalBodyAndOpensSource() {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace", "--uitesting-forwards"]
        app.launch()
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        let sourceID = "77777777-7777-4777-8777-777777777779"
        let body = app.staticTexts["message-content-" + sourceID]
        let card = app.buttons["forward-source-" + sourceID]
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        XCTAssertTrue(card.label.contains("転送元の本文です。"))
        XCTAssertFalse(body.exists)
        card.tap()
        let destination = app.buttons["channel-details"]
        let opened = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS %@", "開発"), object: destination)
        XCTAssertEqual(XCTWaiter.wait(for: [opened], timeout: 5), .completed)
        XCTAssertTrue(body.waitForExistence(timeout: 5))
    }

    @MainActor func testThumbnailOpensExternalLink() {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace", "--uitesting-link-previews", "--uitesting-preview-link-taps"]
        app.launch()
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        XCTAssertTrue(app.staticTexts["リンクプレビューの資料"].waitForExistence(timeout: 10))
        let preview = app.buttons["link-preview-https://example.test/doc"]
        preview.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.5)).tap()
        let opened = app.staticTexts["preview-opened-url"]
        XCTAssertTrue(opened.waitForExistence(timeout: 5))
        let selected = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label == %@", "https://example.test/doc"), object: opened)
        XCTAssertEqual(XCTWaiter.wait(for: [selected], timeout: 5), .completed)
    }

    @MainActor func testDelayedPreviewKeepsPositionAfterReopening() {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace", "--uitesting-link-previews", "--uitesting-delayed-link-previews", "--uitesting-paged-history"]
        app.launch()
        var previous: CGRect?
        for _ in 0..<2 {
            app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
            XCTAssertTrue(app.staticTexts["リンク先を読み込み中"].waitForExistence(timeout: 10))
            let body = app.staticTexts["message-content-22222222-2222-4222-8222-222222222222"]
            let initial = body.frame
            if let previous {
                XCTAssertEqual(initial.height, previous.height, accuracy: 1)
            }
            app.buttons["preview-release-history"].tap()
            XCTAssertTrue(app.staticTexts["明日の作業の手順をまとめました。"].waitForExistence(timeout: 10))
            XCTAssertEqual(body.frame.height, initial.height, accuracy: 1)
            if previous != nil { XCTAssertEqual(body.frame.minY, initial.minY, accuracy: 2) }
            previous = body.frame
            app.navigationBars.buttons.firstMatch.tap()
        }
    }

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
