import XCTest

@MainActor
final class ChannelManagementUITests: XCTestCase {
    func testEditAndArchiveChannelFromDetails() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace"]
        app.launch()
        let general = app.buttons["channel-11111111-1111-4111-8111-111111111111"]
        XCTAssertTrue(general.waitForExistence(timeout: 10))
        general.tap()
        app.buttons["channel-details"].tap()
        app.buttons["edit-channel"].tap()
        let name = app.textFields["edit-channel-name"]
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        name.tap()
        name.typeText("更新")
        let description = app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier == 'edit-channel-description' AND (elementType == %d OR elementType == %d)",
            XCUIElement.ElementType.textField.rawValue, XCUIElement.ElementType.textView.rawValue
        )).firstMatch
        description.tap()
        description.typeText("説明を追加")
        app.buttons["save-channel"].tap()
        XCTAssertTrue(app.navigationBars["チャンネル詳細"].waitForExistence(timeout: 5))
        app.buttons["閉じる"].tap()
        let details = app.buttons["channel-details"]
        XCTAssertTrue(details.wait(for: \.label, toEqual: "一般更新の詳細", timeout: 5))
        details.tap()
        let archive = app.buttons["archive-channel"]
        let sourceFrame = archive.frame
        archive.tap()
        let confirmation = app.buttons["アーカイブ"]
        XCTAssertTrue(confirmation.waitForExistence(timeout: 5))
        let title = app.staticTexts["このチャンネルをアーカイブしますか？"]
        let dialogFrame = title.frame.union(confirmation.frame)
        let cancel = app.buttons.matching(NSPredicate(format: "label IN %@", ["キャンセル", "Cancel"])).firstMatch
        if !cancel.exists {
            XCTAssertTrue(dialogFrame.insetBy(dx: -32, dy: -32).intersects(sourceFrame), "ポップオーバーを押したボタンの位置に表示する")
        }
        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = "アーカイブボタンに紐づく確認表示"
        screenshot.lifetime = .keepAlways
        add(screenshot)
        if cancel.exists { cancel.tap() }
        else { app.navigationBars["チャンネル詳細"].staticTexts["チャンネル詳細"].tap() }
        XCTAssertTrue(confirmation.waitForNonExistence(timeout: 5))
        XCTAssertTrue(archive.isEnabled)
        archive.tap()
        confirmation.tap()
        XCTAssertTrue(app.staticTexts["アーカイブ済みのチャンネルです"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["start-call"].exists)
        details.tap()
        XCTAssertTrue(app.navigationBars["チャンネル詳細"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["edit-channel"].exists)
        XCTAssertFalse(app.buttons["archive-channel"].exists)
        app.buttons["unarchive-channel"].tap()
        app.buttons["解除"].tap()
        XCTAssertTrue(app.buttons["start-call"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.descendants(matching: .any).matching(identifier: "message-input").firstMatch.isEnabled)
    }

    func testAddAndRemoveMember() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace", "--uitesting-member-management"]
        app.launch()
        let channel = app.buttons["channel-11111111-1111-4111-8111-111111111111"]
        XCTAssertTrue(channel.waitForExistence(timeout: 10))
        channel.tap()
        app.buttons["channel-details"].tap()
        let add = app.buttons["add-channel-member"]
        reveal(add, in: app)
        add.tap()
        let candidate = app.buttons["add-channel-member-99999999-9999-4999-8999-999999999999"]
        XCTAssertTrue(candidate.waitForExistence(timeout: 5))
        candidate.tap()
        XCTAssertTrue(app.navigationBars["チャンネル詳細"].waitForExistence(timeout: 5))
        let remove = app.buttons["remove-channel-member-99999999-9999-4999-8999-999999999999"]
        reveal(remove, in: app)
        capture(app, name: "追加後のチャンネルメンバー")
        remove.tap()
        app.buttons["削除"].tap()
        XCTAssertTrue(remove.waitForNonExistence(timeout: 5))
        XCTAssertFalse(app.buttons["remove-channel-member-33333333-3333-4333-8333-333333333333"].exists)
    }

    func testLeaveChannelReturnsToDirectory() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace"]
        app.launch()
        let development = app.buttons["channel-55555555-5555-4555-8555-555555555555"]
        XCTAssertTrue(development.waitForExistence(timeout: 10))
        development.tap()
        app.buttons["channel-details"].tap()
        let leave = app.buttons["leave-channel"]
        reveal(leave, in: app)
        leave.tap()
        app.buttons["退出"].tap()
        XCTAssertTrue(app.buttons["channel-11111111-1111-4111-8111-111111111111"].waitForExistence(timeout: 5))
        XCTAssertTrue(development.waitForNonExistence(timeout: 5))
        app.buttons["new-conversation"].tap()
        app.buttons["チャンネルを探す"].tap()
        let preview = app.buttons["browse-channel-55555555-5555-4555-8555-555555555555"]
        XCTAssertTrue(preview.waitForExistence(timeout: 5))
        preview.tap()
        XCTAssertTrue(app.buttons["join-preview-channel"].waitForExistence(timeout: 5))
    }

    func testEncryptedDMLeaveExplainsHowToReopen() {
        checkDMLeaveMessage(group: false, expected: "同じ相手を選ぶと、元の会話を再開できます")
    }

    func testGroupDMLeaveExplainsLossOfHistory() {
        checkDMLeaveMessage(group: true, expected: "このグループDMの履歴を開けなくなります")
    }

    private func checkDMLeaveMessage(group: Bool, expected: String) {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace", "--uitesting-e2ee"]
        app.launch()
        // iPhone では DM はチャンネルのタブにまとまり、新しい DM は「チャンネルの操作」から始める。
        if UIDevice.current.userInterfaceIdiom == .pad {
            let dm = app.buttons.matching(NSPredicate(format: "label == %@ AND identifier != 'BackButton'", "DM")).firstMatch
            XCTAssertTrue(dm.waitForExistence(timeout: 10))
            dm.tap()
        } else {
            let channels = app.tabBars.buttons["チャンネル"]
            XCTAssertTrue(channels.waitForExistence(timeout: 10))
            channels.tap()
            app.buttons["new-conversation"].tap()
        }
        app.buttons["new-dm"].tap()
        app.buttons["dm-recipient-44444444-4444-4444-8444-444444444444"].tap()
        if group { app.buttons["dm-recipient-99999999-9999-4999-8999-999999999999"].tap() }
        else {
            let encryption = app.switches["dm-encrypted"]
            encryption.switches.firstMatch.tap()
            XCTAssertEqual(encryption.value as? String, "1")
        }
        app.buttons["start-dm"].tap()
        if !group {
            let confirm = app.alerts["このDMを暗号化しますか？"].buttons["暗号化する"]
            XCTAssertTrue(confirm.waitForExistence(timeout: 5))
            confirm.tap()
        }
        app.buttons["channel-details"].tap()
        let leave = app.buttons["leave-channel"]
        reveal(leave, in: app)
        leave.tap()
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", expected)).firstMatch.waitForExistence(timeout: 5))
    }

    func testJoinAndLeaveThread() { threadMembership(archived: false) }
    func testReopenAndJoinThread() { threadMembership(archived: true) }

    private func threadMembership(archived: Bool) {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace", "--uitesting-thread-directory", "--uitesting-thread-management"]
        if archived { app.launchArguments.append("--uitesting-archived-thread") }
        app.launch()
        let channel = app.buttons["channel-11111111-1111-4111-8111-111111111111"]
        XCTAssertTrue(channel.waitForExistence(timeout: 10))
        channel.tap()
        let replies = app.buttons["thread-replies-22222222-2222-4222-8222-222222222222"]
        XCTAssertTrue(replies.waitForExistence(timeout: 5))
        replies.tap()
        app.buttons["thread-link-actions"].tap()
        app.buttons["show-thread-details"].tap()
        let join = app.buttons[archived ? "reopen-thread" : "join-thread"]
        XCTAssertTrue(join.waitForExistence(timeout: 5))
        join.tap()
        let leave = app.buttons["leave-thread"]
        XCTAssertTrue(leave.waitForExistence(timeout: 5))
        XCTAssertTrue(leave.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertTrue(app.staticTexts["さくら"].exists)
        capture(app, name: archived ? "再開して参加したスレッド" : "参加したスレッド")
        leave.tap()
        app.buttons["退出"].tap()
        XCTAssertTrue(app.buttons["join-thread"].waitForExistence(timeout: 5))
    }

    private func reveal(_ element: XCUIElement, in app: XCUIApplication) {
        for _ in 0..<5 {
            if element.isHittable { return }
            app.swipeUp()
        }
        XCTAssertTrue(element.isHittable)
    }

    private func capture(_ app: XCUIApplication, name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
