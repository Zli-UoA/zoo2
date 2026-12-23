import XCTest

final class MfmUITests: XCTestCase {
    @MainActor
    private func openConversation(_ arguments: String...) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace"] + arguments
        app.launch()
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        return app
    }

    @MainActor
    func testImageLinksAndBlur() {
        let app = openConversation("--uitesting-mfm-interactions")
        let blurred = app.staticTexts.matching(NSPredicate(format: "label == %@ AND value == %@", "ぼかしあり", "ぼかしあり")).firstMatch
        XCTAssertTrue(blurred.waitForExistence(timeout: 10))
        blurred.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.5)).withOffset(CGVector(dx: 12, dy: 0)).tap()
        XCTAssertFalse(blurred.exists)
        let images = app.staticTexts.matching(NSPredicate(format: "label == %@", ":sakura:"))
        XCTAssertEqual(images.count, 2)
        images.element(boundBy: 1).coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.5))
            .withOffset(CGVector(dx: 46, dy: 0)).tap()
        let title = app.buttons["channel-details"]
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        XCTAssertTrue(title.label.contains("開発"))
    }

    @MainActor
    func testCompletionKeyboardAndDismissal() {
        let app = openConversation("--uitesting-mfm-keyboard")
        let input = composer(app)
        input.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.5)).tap()
        input.typeText("$j")
        XCTAssertTrue(app.buttons["mfm-option-jelly"].waitForExistence(timeout: 5))
        input.typeKey(.downArrow, modifierFlags: [])
        input.typeText("\n")
        XCTAssertEqual(input.value as? String, "$[jump ]")
        input.typeKey("a", modifierFlags: .command)
        input.typeText("$je")
        input.typeKey(.tab, modifierFlags: [])
        XCTAssertEqual(input.value as? String, "$[jelly ]")
        input.typeKey("a", modifierFlags: .command)
        input.typeText("$je")
        app.buttons["mfm-dismiss"].tap()
        XCTAssertFalse(app.buttons["mfm-option-jelly"].exists)
        XCTAssertEqual(input.value as? String, "$je")
    }

    @MainActor
    private func composer(_ app: XCUIApplication, reply: Bool = false) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "identifier == %@ AND (elementType == %d OR elementType == %d)", reply ? "reply-input" : "message-input", XCUIElement.ElementType.textField.rawValue, XCUIElement.ElementType.textView.rawValue)).firstMatch
    }

    @MainActor
    private func pasteLink(_ input: XCUIElement, app: XCUIApplication) {
        input.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.5)).tap()
        input.press(forDuration: 1)
        let paste = app.menuItems["ペースト"].firstMatch
        if paste.waitForExistence(timeout: 2) { paste.tap() }
        else { app.buttons["ペースト"].tap() }
    }

    @MainActor
    func testCopyChannelLink() {
        let app = openConversation()
        app.buttons["channel-details"].tap()
        app.buttons["copy-channel-link"].tap()
        app.buttons["閉じる"].tap()
        let input = composer(app)
        pasteLink(input, app: app)
        XCTAssertEqual(input.value as? String, "https://ui.test.invalid/channels/11111111-1111-4111-8111-111111111111")
    }

    @MainActor
    func testRenderingAndCompletion() {
        let app = openConversation("--uitesting-mfm")
        let heading = app.staticTexts["MFMの表示"]
        XCTAssertTrue(heading.waitForExistence(timeout: 15))
        XCTAssertEqual(app.webViews.count, 0)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "赤い文字")).firstMatch.exists)
        XCTAssertTrue(app.staticTexts["後ろの投稿も読めます。"].isHittable)
        let originalX = heading.frame.minX
        heading.swipeLeft()
        XCTAssertEqual(heading.frame.minX, originalX, accuracy: 1)
        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = "iOSのMFM表示"
        screenshot.lifetime = .keepAlways
        add(screenshot)
        let input = composer(app)
        input.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.5)).tap()
        input.typeText("$je")
        let option = app.buttons["mfm-option-jelly"]
        XCTAssertTrue(option.waitForExistence(timeout: 5))
        option.tap()
        input.typeText("本文")
        XCTAssertEqual(input.value as? String, "$[jelly 本文]")
    }
}
