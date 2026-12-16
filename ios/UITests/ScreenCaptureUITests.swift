import XCTest

/// 主要画面を、テスト用の固定データ（`--uitesting-workspace`）で表示して撮影する。
/// PR で画面を確認するための撮影で、画像の差分判定はしない（Android の `*CaptureTest` と同じ扱い）。
///
/// 環境変数 `ZOO_IOS_CAPTURE_DIR` を指定すると、そのディレクトリーに `<名前>.png` を書き出す。
/// `xcodebuild` からは `TEST_RUNNER_ZOO_IOS_CAPTURE_DIR` で渡す（接頭辞を外してテストに渡る）。
/// 指定しない場合も、結果バンドル（`.xcresult`）に添付として残す。
final class ScreenCaptureUITests: XCTestCase {
    private static let channelID = "11111111-1111-4111-8111-111111111111"

    override func setUp() {
        super.setUp()
        continueAfterFailure = false
    }

    @MainActor
    func testCaptureChannels() throws {
        let app = launch()
        XCTAssertTrue(app.buttons["new-conversation"].waitForExistence(timeout: 5))
        try capture(app, name: "01-channels")
    }

    @MainActor
    func testCaptureConversation() throws {
        let app = launch()
        app.buttons["channel-\(Self.channelID)"].tap()
        XCTAssertTrue(app.staticTexts["こんにちは！ Zoo の iOS 版へようこそ。"].waitForExistence(timeout: 5))
        XCTAssertTrue(composer(app).waitForExistence(timeout: 5))
        try capture(app, name: "02-conversation")
    }

    @MainActor
    func testCaptureConversationInDarkMode() throws {
        let app = launch(dark: true)
        app.buttons["channel-\(Self.channelID)"].tap()
        XCTAssertTrue(app.staticTexts["こんにちは！ Zoo の iOS 版へようこそ。"].waitForExistence(timeout: 5))
        XCTAssertTrue(composer(app).waitForExistence(timeout: 5))
        try capture(app, name: "03-conversation-dark")
    }

    @MainActor
    func testCaptureChannelDetails() throws {
        let app = launch()
        app.buttons["channel-\(Self.channelID)"].tap()
        let header = app.buttons["channel-details"]
        XCTAssertTrue(header.waitForExistence(timeout: 5))
        header.tap()
        XCTAssertTrue(app.navigationBars["チャンネル詳細"].waitForExistence(timeout: 5))
        try capture(app, name: "04-channel-details")
    }

    @MainActor
    func testCaptureDirectMessages() throws {
        let app = launch()
        selectTab("DM", in: app)
        XCTAssertTrue(app.buttons["new-dm"].waitForExistence(timeout: 5))
        try capture(app, name: "05-direct-messages")
    }

    @MainActor
    func testCaptureNotifications() throws {
        let app = launch()
        selectTab("通知", in: app)
        XCTAssertTrue(app.buttons["inbox-open-22222222-2222-4222-8222-222222222222"].waitForExistence(timeout: 5))
        try capture(app, name: "06-notifications")
    }

    @MainActor
    func testCaptureProfileAndSettings() throws {
        let app = launch()
        selectTab("プロフィール", in: app)
        XCTAssertTrue(app.buttons["profile-edit"].waitForExistence(timeout: 5))
        try capture(app, name: "07-profile")
        app.buttons["workspace-settings"].tap()
        XCTAssertTrue(app.navigationBars["設定"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["マイクをテスト"].waitForExistence(timeout: 5))
        try capture(app, name: "08-settings")
        XCTAssertTrue(app.revealLogoutButton().wait(for: \.isHittable, toEqual: true, timeout: 5))
    }

    @MainActor
    func testCaptureEncryptDMConfirm() throws {
        let app = launch(e2ee: true)
        selectTab("DM", in: app)
        let newDM = app.buttons["new-dm"]
        XCTAssertTrue(newDM.waitForExistence(timeout: 5))
        newDM.tap()
        let recipient = app.buttons["dm-recipient-44444444-4444-4444-8444-444444444444"]
        XCTAssertTrue(recipient.waitForExistence(timeout: 5))
        recipient.tap()
        app.buttons["start-dm"].tap()
        let bar = app.navigationBars["さくら"]
        XCTAssertTrue(bar.waitForExistence(timeout: 5))
        bar.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(newDM.waitForExistence(timeout: 5))
        newDM.tap()
        XCTAssertTrue(recipient.waitForExistence(timeout: 5))
        recipient.tap()
        let encryption = app.switches["dm-encrypted"]
        XCTAssertTrue(encryption.waitForExistence(timeout: 5))
        encryption.switches.firstMatch.tap()
        XCTAssertEqual(encryption.value as? String, "1")
        app.buttons["start-dm"].tap()
        XCTAssertTrue(app.alerts["このDMを暗号化しますか？"].waitForExistence(timeout: 5))
        try capture(app, name: "09-encrypt-dm-confirm")
    }

    @MainActor
    private func launch(dark: Bool = false, e2ee: Bool = false) -> XCUIApplication {
        let app = XCUIApplication()
        // 端末の言語に依存せず、README のスクリーンショットと同じ日本語で表示する。
        app.launchArguments = ["--uitesting-workspace", "-AppleLanguages", "(ja)", "-AppleLocale", "ja_JP"]
        if e2ee { app.launchArguments.append("--uitesting-e2ee") }
        // 既定は端末の設定に従うので、ライトの画像もダーク設定の端末でダークにならないように明示する。
        app.launchArguments += ["-zoo.appearance", dark ? "dark" : "light"]
        app.launch()
        XCTAssertTrue(app.buttons["channel-\(Self.channelID)"].waitForExistence(timeout: 10))
        return app
    }

    @MainActor
    private func composer(_ app: XCUIApplication) -> XCUIElement {
        // iOSでは入力状態によってTextFieldとTextViewが切り替わるため、識別子で追跡する。
        app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier == %@ AND (elementType == %d OR elementType == %d)",
            "message-input", XCUIElement.ElementType.textField.rawValue, XCUIElement.ElementType.textView.rawValue
        )).firstMatch
    }

    @MainActor
    private func selectTab(_ title: String, in app: XCUIApplication) {
        // iPadの上部タブはTabBarとして公開されないため、ボタンから取得する。
        let tab = UIDevice.current.userInterfaceIdiom == .pad
            ? app.buttons.matching(NSPredicate(format: "label == %@ AND identifier != 'BackButton'", title)).firstMatch
            : app.tabBars.buttons[title]
        XCTAssertTrue(tab.wait(for: \.isHittable, toEqual: true, timeout: 5))
        tab.tap()
        XCTAssertTrue(tab.wait(for: \.isSelected, toEqual: true, timeout: 5))
    }

    @MainActor
    private func capture(_ app: XCUIApplication, name: String) throws {
        // 画面遷移のアニメーションが終わるまで待つ。
        _ = XCTWaiter.wait(for: [XCTestExpectation(description: "画面の表示を待つ")], timeout: 1)
        let screenshot = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        guard let path = ProcessInfo.processInfo.environment["ZOO_IOS_CAPTURE_DIR"], !path.isEmpty else { return }
        let directory = URL(fileURLWithPath: path, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try screenshot.pngRepresentation.write(to: directory.appendingPathComponent("\(name).png"), options: .atomic)
    }
}
