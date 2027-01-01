import XCTest

/// 主要画面を、テスト用の固定データ（`--uitesting-workspace`）で表示して撮影する。
/// PR で画面を確認するための撮影で、画像の差分判定はしない（Android の `*CaptureTest` と同じ扱い）。
///
/// 環境変数 `ZOO_IOS_CAPTURE_DIR` を指定すると、そのディレクトリーに `<名前>.png` を書き出す。
/// `xcodebuild` からは `TEST_RUNNER_ZOO_IOS_CAPTURE_DIR` で渡す（接頭辞を外してテストに渡る）。
/// 指定しない場合も、結果バンドル（`.xcresult`）に添付として残す。
private let homeVisibilityKey = "zoo.home.visible"

final class ScreenCaptureUITests: XCTestCase {
    @MainActor
    func testCaptureScreens() throws {
        continueAfterFailure = false
        // 撮影の既定は iPhone（タブバー）。iPad（サイドバー）ではタブの並びを確かめない。
        let compact = UIDevice.current.userInterfaceIdiom == .phone
        defer { XCUIDevice.shared.orientation = .portrait }
        let screens: [(name: String, ready: (XCUIApplication) -> XCUIElement)] = [
            ("01-channels", { $0.buttons["channel-11111111-1111-4111-8111-111111111111"] }),
            ("02-conversation", { self.composer($0) }),
            ("03-conversation-dark", { self.composer($0) }),
            ("23-warm-mention", { self.composer($0) }),
            ("04-channel-details", { $0.navigationBars["チャンネル詳細"] }),
            ("24-member-status", { $0.staticTexts["member-status-text"] }),
            // メンバー一覧の在席のランプ（さくらはアクティブ、あおいは離席中）。照会の結果が届くまで待つ。
            ("26-presence-lamps", { self.memberRow($0, "44444444-4444-4444-8444-444444444444", containing: "アクティブ") }),
            // iPhone では DM のタブがなく、チャンネルの一覧の「DM」の欄に出る。iPad は DM の一覧（撮影の既定は iPhone）。
            ("05-direct-messages", { compact ? $0.buttons["channel-section-direct-messages"] : $0.buttons["new-dm"] }),
            ("15-pdf-navigation", { $0.buttons["PDFを全画面で表示：確認資料.pdf"] }),
            ("06-notifications", { $0.buttons["inbox-open-22222222-2222-4222-8222-222222222222"] }),
            ("07-profile", { $0.buttons["profile-edit"] }),
            ("25-status-editor", { $0.textFields["status-text"] }),
            // 本人メニュー（ログイン状態と、通知を一時停止した状態）。
            ("27-presence-menu", { $0.descendants(matching: .any).matching(NSPredicate(
                format: "identifier == %@ AND value BEGINSWITH %@", "presence-notifications", "オフ")).firstMatch }),
            ("08-settings", { $0.buttons["マイクをテスト"] }),
            ("22-keyword-notifications", { $0.buttons["keyword-add"] }),
            ("14-call-video-zoom", { $0.buttons.matching(NSPredicate(format: "label == %@", "拡大")).firstMatch }),
            ("09-zap-catalog", { $0.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "予定ボード")).firstMatch }),
            ("11-unsupported-media", { $0.staticTexts["映像.webm"] }),
            ("10-attachment-size", { $0.staticTexts["1.5 MB"] }),
            ("12-blocked-attachment", { $0.staticTexts["この種類のファイルは開けません。"] }),
            ("13-encrypted-video", { $0.buttons["動画を再生：確認用.mp4"] }),
            ("16-encrypt-dm-confirm", { $0.buttons["dm-recipient-44444444-4444-4444-8444-444444444444"] }),
            ("17-channels-theme-topics", { $0.buttons["theme-topic-開発-"] }),
            // 投稿行の識別子がボタンにも付くため、ボタンに表示される連合ハンドルで探す。
            ("21-remote-profile", { $0.buttons.matching(NSPredicate(format: "label CONTAINS %@", "@hana@example.invalid")).firstMatch }),
            ("18-home", { $0.staticTexts["あなたさんがリノート"] }),
            ("19-home-hidden", { $0.buttons["channel-11111111-1111-4111-8111-111111111111"] }),
            ("20-home-setting", { $0.switches["home-visible-toggle"] }),
            // 設定の「アカウントとプロフィール」のタイムゾーン（自動で端末の値を表示・手動で選択の行を表示）。
            ("28-time-zone-settings", { $0.switches["time-zone-automatic"] }),
            ("29-time-zone-manual", { $0.buttons["time-zone-picker"] }),
            // メンバー詳細の現地時刻（あおいは UTC+05:45 のカトマンズ）。
            ("30-member-local-time", { $0.descendants(matching: .any)["member-local-time"].firstMatch }),
            ("24-omikuji", { $0.staticTexts["2027年 元旦おみくじ"] }),
        ]
        XCTAssertEqual(Set(screens.map(\.name)).count, screens.count)
        for (name, ready) in screens {
            let app = XCUIApplication()
            app.launchArguments = ["--uitesting-workspace", "--capture-screen=\(name)",
                                   "-AppleLanguages", "(ja)", "-AppleLocale", "ja_JP",
                                   "-zoo.appearance", name.hasSuffix("-dark") ? "dark" : "light",
                                   // 「ホームを表示」は起動の時点で決める（オフの画面だけオフ）。
                                   "-\(homeVisibilityKey)", ["19-home-hidden", "20-home-setting"].contains(name) ? "NO" : "YES"]
            if name == "16-encrypt-dm-confirm" {
                app.launchArguments.append("--uitesting-e2ee")
            }
            app.launch()
            if name == "26-presence-lamps" {
                // 撮影する 2 人（さくら・あおい）の行を表示してから、ランプの状態を待つ。
                scrollToMembers(app, ["44444444-4444-4444-8444-444444444444", "99999999-9999-4999-8999-999999999999"])
            }
            if name == "28-time-zone-settings" || name == "29-time-zone-manual" {
                // タイムゾーンは設定の下の方にあるので、表示範囲に入るまで送る。
                XCTAssertTrue(app.navigationBars["設定"].waitForExistence(timeout: 15))
                XCTAssertTrue(app.revealSetting(ready(app)).wait(for: \.isHittable, toEqual: true, timeout: 5), name)
            }
            XCTAssertTrue(ready(app).waitForExistence(timeout: 15), name)
            if name == "14-call-video-zoom" {
                XCUIDevice.shared.orientation = .landscapeLeft
                ready(app).tap()
                XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label == %@", "縮小")).firstMatch.isEnabled)
            }
            if name == "02-conversation" || name == "03-conversation-dark" {
                XCTAssertTrue(app.staticTexts["こんにちは！ Zoo の iOS 版へようこそ。"].waitForExistence(timeout: 5))
            }
            if name == "23-warm-mention" {
                focusComposer(app)
                composer(app).typeText("@aoi @@sak")
                XCTAssertTrue(app.buttons["mention-sakura"].waitForExistence(timeout: 5))
            }
            if name == "15-pdf-navigation" {
                ready(app).tap()
                XCTAssertTrue(app.buttons["pdf-page-next"].waitForExistence(timeout: 10))
                app.buttons["pdf-page-next"].tap()
                XCTAssertEqual(app.textFields["pdf-page-input"].value as? String, "2")
            }
            if name == "11-unsupported-media" {
                XCTAssertTrue(app.staticTexts["図面.svg"].waitForExistence(timeout: 5))
                XCTAssertEqual(app.buttons.matching(NSPredicate(format: "label == %@", "添付を開く")).count, 2)
            }
            if name == "12-blocked-attachment" {
                XCTAssertFalse(app.buttons["再読み込み"].exists)
            }
            if name == "13-encrypted-video" {
                ready(app).tap()
                let player = app.descendants(matching: .any)["attachment-video-player"].firstMatch
                XCTAssertTrue(player.waitForExistence(timeout: 10))
                // 識別子は取得の前から付くので、読み込みの表示が消えるまで待ち、そのあとも失敗の表示が出ないことを確かめる。
                let loading = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "動画を読み込み中…")).firstMatch
                let loaded = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: loading)
                XCTAssertEqual(XCTWaiter().wait(for: [loaded], timeout: 15), .completed)
                let failure = app.staticTexts["この動画を再生できません。再読み込みをお試しください。"]
                XCTAssertFalse(failure.waitForExistence(timeout: 3))
                XCTAssertFalse(app.buttons["再読み込み"].exists)
            }
            if name == "16-encrypt-dm-confirm" {
                app.buttons["dm-recipient-44444444-4444-4444-8444-444444444444"].tap()
                let encryption = app.switches["dm-encrypted"]
                XCTAssertTrue(encryption.waitForExistence(timeout: 5))
                encryption.switches.firstMatch.tap()
                XCTAssertEqual(encryption.value as? String, "1")
                app.buttons["start-dm"].tap()
                XCTAssertTrue(app.alerts["このDMを暗号化しますか？"].waitForExistence(timeout: 5))
            }
            if name == "17-channels-theme-topics" {
                // 開閉は端末に保存されるため、前回の実行の状態によらず「開発部」を開き「広報」を閉じる。
                let development = app.buttons["theme-topic-開発-"]
                if development.value as? String == "折り畳み中" { development.tap() }
                let publicity = app.buttons["theme-topic-広報-"]
                XCTAssertTrue(publicity.waitForExistence(timeout: 5))
                if publicity.value as? String == "展開中" { publicity.tap() }
                XCTAssertEqual(publicity.value as? String, "折り畳み中")
                XCTAssertTrue(app.buttons["channel-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01"].waitForExistence(timeout: 5))
                // 閉じたフォルダでも未読のチャンネルは出し、既読のチャンネルは隠す。
                XCTAssertTrue(app.buttons["channel-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb04"].exists)
                let readChannel = app.buttons["channel-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb05"]
                let hidden = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: readChannel)
                XCTAssertEqual(XCTWaiter().wait(for: [hidden], timeout: 5), .completed)
            }
            if name == "25-status-editor" {
                // 保存済みのステータスを入力欄に読み込んで開く。
                XCTAssertEqual(app.textFields["status-text"].value as? String, "集中して作業中")
            }
            if name == "24-member-status" {
                XCTAssertEqual(app.staticTexts["member-status-text"].label, "昼休み")
            }
            if name == "28-time-zone-settings" {
                XCTAssertEqual(app.switches["time-zone-automatic"].value as? String, "1")
                XCTAssertTrue(app.descendants(matching: .any)["time-zone-detected"].exists)
            }
            if name == "29-time-zone-manual" {
                XCTAssertEqual(app.switches["time-zone-automatic"].value as? String, "0")
                XCTAssertTrue(app.buttons["time-zone-picker"].label.contains("America/New_York"), app.buttons["time-zone-picker"].label)
            }
            if name == "30-member-local-time" {
                let label = ready(app).label
                XCTAssertTrue(label.contains("Asia/Kathmandu") && label.contains("UTC+05:45"), label)
            }
            if name == "26-presence-lamps" {
                XCTAssertTrue(memberRow(app, "99999999-9999-4999-8999-999999999999", containing: "離席中").waitForExistence(timeout: 5))
            }
            if name == "27-presence-menu" {
                let toggle = app.buttons["presence-toggle"]
                XCTAssertTrue(toggle.waitForExistence(timeout: 5))
                XCTAssertTrue(toggle.label.contains("離席中に変更"), toggle.label)
            }
            if name == "21-remote-profile" {
                ready(app).tap()
                let handle = app.staticTexts["remote-profile-handle"]
                XCTAssertTrue(handle.waitForExistence(timeout: 5))
                XCTAssertEqual(handle.label, "@hana@example.invalid")
            }
            if name == "18-home", compact {
                // Android と同じ並び（ホーム・チャンネル・検索・通知）。DM はチャンネルに、プロフィールは右上のアイコンに。
                for tab in ["ホーム", "チャンネル", "検索", "通知"] { XCTAssertTrue(app.tabBars.buttons[tab].exists, tab) }
                for tab in ["DM", "プロフィール", "その他"] { XCTAssertFalse(app.tabBars.buttons[tab].exists, tab) }
                XCTAssertTrue(app.buttons["workspace-profile"].exists)
            }
            if name == "19-home-hidden" || name == "20-home-setting", compact {
                XCTAssertFalse(app.tabBars.buttons["ホーム"].exists)
            }
            if name == "20-home-setting" {
                XCTAssertEqual(app.switches["home-visible-toggle"].value as? String, "0")
            }
            if name == "08-settings" {
                XCTAssertEqual(app.switches["home-visible-toggle"].value as? String, "1")
            }
            try capture(app, name: name)
            if name == "14-call-video-zoom" {
                // 以降の画面を縦向きで撮る。
                XCUIDevice.shared.orientation = .portrait
            }
            if name == "08-settings" {
                XCTAssertTrue(app.revealLogoutButton().wait(for: \.isHittable, toEqual: true, timeout: 5))
            }
            app.terminate()
        }
        if let path = ProcessInfo.processInfo.environment["ZOO_IOS_CAPTURE_DIR"], !path.isEmpty {
            let list = URL(fileURLWithPath: path).appendingPathComponent("screens.txt")
            try (screens.map(\.name).joined(separator: "\n") + "\n").write(to: list, atomically: true, encoding: .utf8)
        }
    }

    /// チャンネル詳細のメンバーの欄は画面の下にあり、一覧は表示した行だけを作るので、
    /// 撮影する行（`ids`）がすべて一覧の表示範囲に入るまで送る。
    @MainActor
    private func scrollToMembers(_ app: XCUIApplication, _ ids: [String]) {
        XCTAssertTrue(app.navigationBars["チャンネル詳細"].waitForExistence(timeout: 15))
        let list = app.collectionViews.firstMatch
        XCTAssertTrue(list.waitForExistence(timeout: 5))
        func visible(_ id: String) -> Bool {
            let row = app.buttons["channel-member-\(id)"]
            return row.exists && list.frame.contains(row.frame)
        }
        for _ in 0..<8 where !ids.allSatisfy(visible) {
            list.swipeUp()
        }
        for id in ids {
            XCTAssertTrue(app.buttons["channel-member-\(id)"].waitForExistence(timeout: 5), id)
            XCTAssertTrue(visible(id), "\(id) が表示範囲にない")
        }
    }

    /// チャンネル詳細のメンバーの行の、在席の状態名。
    @MainActor
    private func memberRow(_ app: XCUIApplication, _ id: String, containing label: String) -> XCUIElement {
        // 行のボタンが中身の読み上げをまとめる場合はボタンの名前に、まとめない場合はランプの要素に状態名が出る。
        app.descendants(matching: .any).matching(NSPredicate(
            format: "(identifier == %@ AND label CONTAINS %@) OR (identifier == %@ AND label == %@)",
            "channel-member-\(id)", label, "presence-\(id)", label)).firstMatch
    }

    @MainActor
    /// 入力欄を叩き、キーボードの入力先になるまで待つ。
    /// 起動直後は描画や同期で 1 回目のタップが入力先にならないことがあるため、なるまで叩き直す。
    private func focusComposer(_ app: XCUIApplication) {
        let focused = NSPredicate(format: "hasKeyboardFocus == true")
        for _ in 0..<3 {
            let input = composer(app)
            XCTAssertTrue(input.waitForExistence(timeout: 5))
            input.tap()
            let wait = XCTNSPredicateExpectation(predicate: focused, object: composer(app))
            if XCTWaiter().wait(for: [wait], timeout: 5) == .completed { return }
        }
        XCTFail("message-input がキーボードの入力先になりません")
    }

    private func composer(_ app: XCUIApplication) -> XCUIElement {
        // iOSでは入力状態によってTextFieldとTextViewが切り替わるため、識別子で追跡する。
        app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier == %@ AND (elementType == %d OR elementType == %d)",
            "message-input", XCUIElement.ElementType.textField.rawValue, XCUIElement.ElementType.textView.rawValue
        )).firstMatch
    }

    @MainActor
    private func capture(_ app: XCUIApplication, name: String) throws {
        // 画像やフォントの描画が落ち着くまで待つ。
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
