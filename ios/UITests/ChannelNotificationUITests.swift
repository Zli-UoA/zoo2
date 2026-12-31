import XCTest

@MainActor
final class ChannelNotificationUITests: XCTestCase {
    func testViewingMessageDecreasesNotificationBadge() {
        checkViewingMessageBadge(inThread: false)
    }

    func testReplyRemainsUnreadUntilThreadOpens() {
        checkViewingMessageBadge(inThread: true)
    }

    func testReadingForwardCardsAcrossScreensDecreasesBadge() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace", "--uitesting-multiple-forwards"]
        app.launch()
        let tab = app.tabBars.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "通知")).firstMatch
        expectBadge("2", on: tab)
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        let list = app.scrollViews["message-list"]
        XCTAssertTrue(list.waitForExistence(timeout: 5))
        expectBadge("2", on: tab)
        let upper = list.coordinate(withNormalizedOffset: CGVector(dx: 0.6, dy: 0.3))
        let lower = list.coordinate(withNormalizedOffset: CGVector(dx: 0.6, dy: 0.7))
        for _ in 0..<4 { upper.press(forDuration: 0.1, thenDragTo: lower, withVelocity: .slow, thenHoldForDuration: 0.1) }
        for _ in 0..<4 { lower.press(forDuration: 0.1, thenDragTo: upper, withVelocity: .slow, thenHoldForDuration: 0.1) }
        expectBadge("1", on: tab)
    }

    private func checkViewingMessageBadge(inThread: Bool) {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace"]
        if inThread { app.launchArguments += ["--uitesting-short-thread", "--uitesting-reply-notice"] }
        app.launch()
        let tab = app.tabBars.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "通知")).firstMatch
        expectBadge("2", on: tab)
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        if inThread {
            let replies = app.buttons["thread-replies-22222222-2222-4222-8222-222222222222"]
            XCTAssertTrue(replies.waitForExistence(timeout: 5))
            expectBadge("2", on: tab)
            replies.tap()
        }
        expectBadge("1", on: tab)
    }

    private func expectBadge(_ count: String, on tab: XCUIElement) {
        let predicate = NSPredicate(format: "value CONTAINS %@ OR label CONTAINS %@", count, count)
        let expected = XCTNSPredicateExpectation(predicate: predicate, object: tab)
        XCTAssertEqual(XCTWaiter.wait(for: [expected], timeout: 10), .completed, tab.debugDescription)
    }

    func testNotificationLevelsInNormalAndEncryptedChannels() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace"]
        app.launch()
        let ids = ["11111111-1111-4111-8111-111111111111", "77777777-7777-4777-8777-777777777777"]
        for id in ids {
            let channel = app.buttons["channel-\(id)"]
            XCTAssertTrue(channel.waitForExistence(timeout: 10))
            channel.tap()
            app.buttons["channel-details"].tap()
            let picker = app.buttons["channel-notification-level"]
            XCTAssertTrue(picker.waitForExistence(timeout: 5))
            for title in ["すべてのメッセージ", "ミュート（メンションを除く）", "メンション・返信など"] {
                picker.tap()
                app.buttons[title].tap()
                expectValue(title, in: picker)
            }
            picker.tap()
            app.buttons["すべてのメッセージ"].tap()
            expectValue("すべてのメッセージ", in: picker)
            app.buttons["閉じる"].tap()
            app.buttons["channel-details"].tap()
            expectValue("すべてのメッセージ", in: picker)
            let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            screenshot.name = id == ids[0] ? "通常チャンネルの通知設定" : "暗号化チャンネルの通知設定"
            screenshot.lifetime = .keepAlways
            add(screenshot)
            app.buttons["閉じる"].tap()
            app.navigationBars.buttons.element(boundBy: 0).tap()
        }
    }

    func testKeywordNoticeOpensConversation() {
        checkNotice(argument: "--uitesting-keyword-notice", title: "キーワード通知")
    }

    func testKeywordDeliveryAndRemovalFromSettings() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace"]
        app.launch()
        let profile = app.buttons["workspace-profile"]
        XCTAssertTrue(profile.waitForExistence(timeout: 10))
        profile.tap()
        app.buttons["workspace-settings"].tap()
        let keywords = app.buttons["notification-keywords"]
        for _ in 0..<4 where !keywords.isHittable { app.swipeUp() }
        keywords.tap()
        let input = app.textFields["keyword-input"]
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        let draft = app.switches["keyword-draft-device"]
        expectValue("1", in: draft)
        draft.switches.firstMatch.tap()
        expectValue("0", in: draft)
        input.tap()
        input.typeText(" Zoo \n")
        app.buttons["keyword-add"].tap()
        let saved = app.switches["Zooの端末通知"]
        for _ in 0..<4 where !saved.isHittable { app.swipeUp() }
        expectValue("0", in: saved)
        saved.switches.firstMatch.tap()
        expectValue("1", in: saved)
        app.buttons["Zooを削除"].tap()
        XCTAssertTrue(saved.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["勉強会を削除"].exists)
    }

    func testChannelMessageNoticeOpensConversation() {
        checkNotice(argument: "--uitesting-channel-message-notice", title: "チャンネルのメッセージ")
    }

    func testDirectMessageNotificationLevelPersists() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace"]
        app.launch()
        // iPhone では DM はチャンネルのタブにまとまり、新しい DM は「チャンネルの操作」から始める。
        let tab = app.tabBars.buttons["チャンネル"]
        XCTAssertTrue(tab.waitForExistence(timeout: 10))
        tab.tap()
        app.buttons["new-conversation"].tap()
        app.buttons["new-dm"].tap()
        app.buttons["dm-recipient-44444444-4444-4444-8444-444444444444"].tap()
        app.buttons["start-dm"].tap()
        XCTAssertTrue(app.navigationBars["さくら"].waitForExistence(timeout: 5))
        app.buttons["channel-details"].tap()
        let picker = app.buttons["channel-notification-level"]
        XCTAssertTrue(picker.waitForExistence(timeout: 5))
        picker.tap()
        app.buttons["ミュート（メンションを除く）"].tap()
        expectValue("ミュート（メンションを除く）", in: picker)
        app.buttons["閉じる"].tap()
        app.buttons["channel-details"].tap()
        expectValue("ミュート（メンションを除く）", in: picker)
    }

    func testUnjoinedSearchResultHidesNotificationSettings() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace", "--uitesting-unjoined-search"]
        app.launch()
        let tab = app.tabBars.buttons["検索"]
        XCTAssertTrue(tab.waitForExistence(timeout: 10))
        tab.tap()
        let search = app.searchFields.firstMatch
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        search.tap()
        search.typeText("meeting\n")
        let result = app.buttons["global-search-result-message-preview-m1"]
        XCTAssertTrue(result.waitForExistence(timeout: 5))
        result.tap()
        XCTAssertTrue(app.navigationBars["雑談"].waitForExistence(timeout: 5))
        app.buttons["channel-details"].tap()
        XCTAssertTrue(app.navigationBars["チャンネル詳細"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["channel-notification-level"].exists)
        XCTAssertFalse(app.staticTexts["この会話の通知"].exists)
    }

    private func expectValue(_ title: String, in picker: XCUIElement) {
        let expectation = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", title), object: picker)
        XCTAssertEqual(XCTWaiter.wait(for: [expectation], timeout: 5), .completed)
    }

    func testReplyNoticeOpensConversation() {
        checkNotice(argument: "--uitesting-reply-notice", title: "スレッドへの返信")
    }

    private func checkNotice(argument: String, title: String) {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace", argument]
        app.launch()
        let tab = app.tabBars.buttons["通知"]
        XCTAssertTrue(tab.waitForExistence(timeout: 10))
        tab.tap()
        XCTAssertTrue(app.staticTexts[title].waitForExistence(timeout: 5))
        let notice = app.buttons["inbox-open-22222222-2222-4222-8222-222222222222"]
        XCTAssertTrue(notice.waitForExistence(timeout: 5))
        notice.tap()
        XCTAssertTrue(app.navigationBars["一般"].waitForExistence(timeout: 5))
    }
}
