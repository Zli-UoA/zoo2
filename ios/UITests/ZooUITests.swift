import AVKit
import XCTest

extension XCUIApplication {
    /// 設定の末尾は、画面の高さによってはスクロールするまで生成されない。
    @MainActor
    func revealLogoutButton() -> XCUIElement {
        let logout = buttons["logout"]
        for _ in 0..<5 {
            if logout.exists && logout.isHittable { break }
            swipeUp()
        }
        return logout
    }
}

final class ZooUITests: XCTestCase {
    @MainActor
    func testPDFAttachmentPreview() {
        defer { XCUIDevice.shared.orientation = .portrait }
        let app = launchWorkspace(pdf: true)
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        let open = app.buttons["PDFを全画面で表示：確認資料.pdf"]
        XCTAssertTrue(open.waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["PDFを表示"].exists)
        XCTAssertGreaterThan(open.frame.height, 150)
        capture(app, name: "会話内のPDFプレビュー")
        open.tap()
        let pdf = app.descendants(matching: .any)["attachment-pdf-view"].firstMatch
        XCTAssertTrue(pdf.waitForExistence(timeout: 5))
        XCTAssertTrue(app.navigationBars["確認資料.pdf"].exists)
        XCTAssertEqual(app.staticTexts["pdf-page-count"].label, "全2ページ")
        XCTAssertEqual(app.textFields["pdf-page-input"].value as? String, "1")
        app.buttons["pdf-page-next"].tap()
        XCTAssertEqual(app.textFields["pdf-page-input"].value as? String, "2")
        XCTAssertLessThan(app.navigationBars["確認資料.pdf"].frame.minY, 100)
        XCTAssertGreaterThan(pdf.frame.height, app.frame.height * 0.7)
        capture(app, name: "添付PDFの全画面表示")
        rotateToLandscape(app)
        capture(app, name: "添付PDFだけを横向きで表示")
        pdf.pinch(withScale: 1.5, velocity: 1)
        pdf.swipeUp()
        capture(app, name: "添付PDFの拡大とページ移動")
        app.buttons["閉じる"].tap()
        XCTAssertTrue(open.waitForExistence(timeout: 5))
        waitForConversationOrientation(app)
    }

    @MainActor
    func testSensitivePDFCanRetryAfterFailure() {
        let app = launchWorkspace(pdf: true, pdfFailure: true, sensitivePDF: true)
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        let reveal = app.buttons["センシティブな添付を表示"]
        XCTAssertTrue(reveal.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["PDFを全画面で表示：確認資料.pdf"].exists)
        reveal.tap()
        let open = app.buttons["PDFを全画面で表示：確認資料.pdf"]
        XCTAssertTrue(open.waitForExistence(timeout: 5))
        open.tap()
        XCTAssertTrue(app.staticTexts["添付を開けません"].waitForExistence(timeout: 5))
        app.buttons["再読み込み"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["attachment-pdf-view"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["添付を開けません"].exists)
        app.buttons["閉じる"].tap()
        XCTAssertTrue(open.waitForExistence(timeout: 5))
    }

    @MainActor
    func testFilePickerCancellationPreservesDraft() {
        let app = launchWorkspace()
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        let field = composer(app)
        field.tap()
        field.typeText("添付を選ぶ前の下書き")
        app.buttons["composer-additions"].tap()
        let attach = app.buttons["composer-attach-file"]
        XCTAssertTrue(attach.waitForExistence(timeout: 5))
        capture(app, name: "入力中に開いた添付メニュー")
        attach.tap()
        let cancel = app.buttons.matching(NSPredicate(format: "label IN %@", ["Cancel", "キャンセル"])).firstMatch
        XCTAssertTrue(cancel.waitForExistence(timeout: 15))
        cancel.tap()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "添付を選ぶ前の下書き")
        XCTAssertTrue(app.buttons["send-message"].isEnabled)
        XCTAssertFalse(app.staticTexts["send-error"].exists)
    }

    @MainActor
    func testActiveCallIndicatorInPinnedAndRegularChannels() {
        let app = launchWorkspace(chatDetails: true, activeCalls: true)
        let channel = app.buttons["channel-11111111-1111-4111-8111-111111111111"]
        let indicator = app.descendants(matching: .any)["channel-active-call-11111111-1111-4111-8111-111111111111"].firstMatch
        XCTAssertTrue(indicator.waitForExistence(timeout: 5))
        XCTAssertEqual(indicator.label, "通話中")
        XCTAssertEqual(indicator.value as? String, "2人が参加中")
        XCTAssertGreaterThan(indicator.frame.minX, channel.frame.midX)
        XCTAssertTrue(app.buttons["channel-section-pinned"].exists)
        XCTAssertFalse(app.buttons["active-call"].exists)
        XCTAssertFalse(app.buttons["channel-55555555-5555-4555-8555-555555555555"].label.contains("通話中"))
        capture(app, name: "ピン留めしたチャンネルの通話中表示")
        channel.press(forDuration: 0.8)
        app.buttons["toggle-channel-pin"].tap()
        XCTAssertTrue(app.buttons["channel-section-pinned"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(channel.label.contains("通話中"))
        XCTAssertTrue(channel.label.contains("未読"))
        capture(app, name: "通常一覧の通話中表示と未読マーク")
    }

    @MainActor
    func testChannelCallInvitesAndCancellation() {
        let app = launchWorkspace(call: true, callInviteFailure: true)
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        app.buttons["start-call"].tap()
        // 招待は操作の並びにある円形ボタン。
        let invite = app.buttons["call-invite"]
        XCTAssertTrue(invite.waitForExistence(timeout: 5))
        XCTAssertTrue(invite.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        invite.tap()
        let member = app.buttons["call-invite-member-44444444-4444-4444-8444-444444444444"]
        XCTAssertTrue(member.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["call-invite-member-33333333-3333-4333-8333-333333333333"].exists)
        let send = app.buttons["call-send-invitations"]
        XCTAssertFalse(send.isEnabled)
        member.tap()
        capture(app, name: "チャンネル通話の招待メンバー選択")
        send.tap()
        XCTAssertTrue(app.staticTexts["call-invite-error"].waitForExistence(timeout: 5))
        XCTAssertEqual(member.value as? String, "選択済み")
        XCTAssertTrue(send.isEnabled)
        send.tap()
        let cancel = app.buttons["call-cancel-44444444-4444-4444-8444-444444444444"]
        XCTAssertTrue(cancel.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["call-mute"].isEnabled)
        capture(app, name: "通話への招待を送信した画面")
        invite.tap()
        XCTAssertTrue(app.buttons["call-send-invitations"].waitForExistence(timeout: 5))
        XCTAssertFalse(member.exists)
        app.buttons["call-invite-close"].tap()
        XCTAssertTrue(cancel.waitForExistence(timeout: 5))
        cancel.tap()
        XCTAssertTrue(cancel.waitForNonExistence(timeout: 5))
        app.buttons["call-end"].tap()
    }

    @MainActor
    func testCallSurvivesBackgroundAndCanEndAfterReturning() {
        let app = launchWorkspace(call: true)
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        app.buttons["start-call"].tap()
        let mute = app.buttons["call-mute"]
        XCTAssertTrue(mute.waitForExistence(timeout: 5))
        XCTAssertTrue(mute.isEnabled)
        mute.tap()
        XCTAssertEqual(mute.label, "ミュートを解除")
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 5) || app.state == .runningBackgroundSuspended)
        app.activate()
        XCTAssertTrue(mute.waitForExistence(timeout: 5))
        XCTAssertEqual(mute.label, "ミュートを解除")
        XCTAssertFalse(app.staticTexts["通話は終了しました。"].exists)
        mute.tap()
        XCTAssertEqual(mute.label, "ミュート")
        capture(app, name: "バックグラウンドから復帰した通話")
        app.buttons["閉じる"].tap()
        let banner = app.buttons["active-call"]
        XCTAssertTrue(banner.waitForExistence(timeout: 5))
        banner.tap()
        app.buttons["call-end"].tap()
        XCTAssertTrue(banner.waitForNonExistence(timeout: 5))
    }

    @MainActor
    func testChannelSearchShowsCollapsedSectionsAndRestoresState() {
        let app = launchWorkspace(chatDetails: true)
        let searchButton = app.buttons["search-conversation"]
        let search = app.textFields["conversation-search-input"]
        let additions = app.buttons["new-conversation"]
        XCTAssertTrue(searchButton.waitForExistence(timeout: 5))
        XCTAssertLessThan(searchButton.frame.midX, additions.frame.midX)
        XCTAssertFalse(search.exists)
        capture(app, name: "検索バーを省き追加ボタンの左に検索を配置")
        let pinned = app.buttons["channel-section-pinned"]
        let list = app.buttons["channel-section-list"]
        let general = app.buttons["channel-11111111-1111-4111-8111-111111111111"]
        let development = app.buttons["channel-55555555-5555-4555-8555-555555555555"]
        pinned.tap()
        list.tap()
        XCTAssertTrue(general.waitForNonExistence(timeout: 5))
        XCTAssertFalse(development.exists)

        searchButton.tap()
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        search.typeText("一般")
        XCTAssertTrue(general.waitForExistence(timeout: 5))
        XCTAssertFalse(development.exists)
        XCTAssertEqual(pinned.value as? String, "展開中")
        XCTAssertFalse(pinned.isEnabled)
        capture(app, name: "Liquid Glassの検索欄と絞り込み結果")

        app.buttons["clear-conversation-search"].tap()
        XCTAssertTrue(general.waitForNonExistence(timeout: 5))
        XCTAssertTrue(search.exists)
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        search.typeText("一般")
        XCTAssertTrue(general.waitForExistence(timeout: 5))

        let closeSearch = app.buttons["close-conversation-search"]
        XCTAssertTrue(closeSearch.waitForExistence(timeout: 5))
        XCTAssertEqual(closeSearch.label, "検索を閉じる")
        closeSearch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.05)).tap()
        XCTAssertTrue(search.waitForNonExistence(timeout: 5))
        XCTAssertTrue(searchButton.waitForExistence(timeout: 5))
        XCTAssertTrue(general.waitForNonExistence(timeout: 5))
        XCTAssertFalse(development.exists)
        XCTAssertEqual(pinned.value as? String, "折り畳み中")
        XCTAssertEqual(list.value as? String, "折り畳み中")
        XCTAssertTrue(pinned.isEnabled)
        pinned.tap()
        XCTAssertTrue(general.waitForExistence(timeout: 5))
    }

    @MainActor
    func testChannelPinsFromDirectoryAndDetails() {
        let app = launchWorkspace()
        let channel = app.buttons["channel-11111111-1111-4111-8111-111111111111"]
        channel.press(forDuration: 0.8)
        let pin = app.buttons["toggle-channel-pin"]
        XCTAssertTrue(pin.waitForExistence(timeout: 5))
        XCTAssertEqual(pin.label, "ピン留め")
        capture(app, name: "一覧の長押しでピン留め")
        pin.tap()
        XCTAssertTrue(app.staticTexts["ピン留め"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.buttons.matching(identifier: channel.identifier).count, 1)
        channel.tap()
        let header = app.buttons["channel-details"]
        XCTAssertTrue(header.waitForExistence(timeout: 5))
        header.tap()
        XCTAssertTrue(app.navigationBars["チャンネル詳細"].waitForExistence(timeout: 5))
        let toggle = app.switches["channel-pin-toggle"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 5))
        XCTAssertEqual(toggle.value as? String, "1")
        capture(app, name: "チャンネル詳細のピン留め設定")
        toggle.switches.firstMatch.tap()
        let unpinned = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@ AND enabled == true", "0"), object: toggle)
        XCTAssertEqual(XCTWaiter.wait(for: [unpinned], timeout: 5), .completed)
        toggle.switches.firstMatch.tap()
        let pinned = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@ AND enabled == true", "1"), object: toggle)
        XCTAssertEqual(XCTWaiter.wait(for: [pinned], timeout: 5), .completed)
        toggle.switches.firstMatch.tap()
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@ AND enabled == true", "0"), object: toggle)], timeout: 5), .completed)
        app.buttons["閉じる"].tap()
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(channel.waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["ピン留め"].exists)
        channel.press(forDuration: 0.8)
        XCTAssertTrue(pin.waitForExistence(timeout: 5))
        XCTAssertEqual(pin.label, "ピン留め")
    }

    @MainActor
    func testPinFailureCanBeRetriedInsideDetails() {
        let app = launchWorkspace(pinFailure: true)
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        app.buttons["channel-details"].tap()
        let pin = app.switches["channel-pin-toggle"]
        XCTAssertTrue(pin.waitForExistence(timeout: 5))
        pin.switches.firstMatch.tap()
        let error = app.staticTexts["ピン留めを変更できませんでした。接続を確認して、もう一度お試しください。"]
        XCTAssertTrue(error.waitForExistence(timeout: 5))
        XCTAssertEqual(pin.value as? String, "0")
        capture(app, name: "詳細画面のピン保存エラー")
        pin.switches.firstMatch.tap()
        let saved = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@ AND enabled == true", "1"), object: pin)
        XCTAssertEqual(XCTWaiter.wait(for: [saved], timeout: 5), .completed)
        XCTAssertFalse(error.exists)
    }

    @MainActor
    func testPinnedChannelDetailsAndMentionSuggestions() {
        let app = launchWorkspace(chatDetails: true)
        let channel = app.buttons["channel-11111111-1111-4111-8111-111111111111"]
        XCTAssertEqual(app.buttons.matching(identifier: channel.identifier).count, 1)
        XCTAssertTrue(app.staticTexts["ピン留め"].exists)
        capture(app, name: "ピン留めと一覧")
        channel.tap()
        XCTAssertTrue(app.staticTexts["ここから未読"].waitForExistence(timeout: 10))
        app.buttons["channel-details"].tap()
        XCTAssertTrue(app.navigationBars["チャンネル詳細"].waitForExistence(timeout: 5))
        if !app.staticTexts["@sakura"].isHittable { app.swipeUp() }
        XCTAssertTrue(app.staticTexts["@sakura"].waitForExistence(timeout: 5))
        capture(app, name: "チャンネル詳細とメンバー")
        app.buttons["閉じる"].tap()
        let field = composer(app)
        field.tap()
        field.typeText("@sak")
        XCTAssertTrue(app.buttons["mention-sakura"].waitForExistence(timeout: 5))
        capture(app, name: "メンション入力候補")
        app.buttons["mention-sakura"].tap()
        XCTAssertEqual(field.value as? String, "@sakura ")
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        field.typeText("@@ao")
        XCTAssertTrue(app.buttons["mention-aoi"].waitForExistence(timeout: 5))
        app.buttons["mention-aoi"].tap()
        XCTAssertEqual(field.value as? String, "@sakura @@aoi ")
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        field.typeText("確認をお願いします")
        app.buttons["send-message"].tap()
        XCTAssertTrue(app.staticTexts["@sakura @@aoi 確認をお願いします"].waitForExistence(timeout: 5))
    }

    @MainActor
    func testReactionLongPressShowsPeopleWithoutToggling() {
        let app = launchWorkspace()
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        let reaction = app.buttons["reaction-22222222-2222-4222-8222-222222222222-👍"]
        XCTAssertTrue(reaction.waitForExistence(timeout: 10))
        reaction.press(forDuration: 0.8)
        XCTAssertTrue(app.staticTexts["1人がリアクションしました"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.navigationBars["リアクションした人"].exists)
        XCTAssertFalse(app.buttons["閉じる"].exists)
        XCTAssertTrue(app.staticTexts["@sakura"].exists)
        XCTAssertFalse(app.buttons["message-action-more-reactions"].exists)
        capture(app, name: "リアクションしたメンバー")
        app.descendants(matching: .any)["reaction-people-sheet"].swipeDown()
        XCTAssertEqual(reaction.value as? String, "1人")
        reaction.tap()
        let selected = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "2人、自分も付けています"), object: reaction)
        XCTAssertEqual(XCTWaiter.wait(for: [selected], timeout: 5), .completed)
    }

    @MainActor
    func testImageAttachmentPreviewAndDateDividers() {
        let app = launchWorkspace(chatDetails: true)
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        let preview = app.buttons["画像を拡大：さくら.png"]
        XCTAssertTrue(preview.waitForExistence(timeout: 10))
        capture(app, name: "未読線・日付・メンション・画像")
        preview.tap()
        XCTAssertTrue(app.navigationBars["さくら.png"].waitForExistence(timeout: 5))
        capture(app, name: "添付画像の拡大")
        app.buttons["閉じる"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["date-divider-22222222-2222-4222-8222-222222222222"].exists)
        XCTAssertTrue(app.descendants(matching: .any)["date-divider-66666666-6666-4666-8666-666666666666"].exists)
    }

    @MainActor
    func testVideoAttachmentPlayback() {
        defer { XCUIDevice.shared.orientation = .portrait }
        let app = launchWorkspace(video: true)
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        let play = app.buttons["動画を再生：確認用.mp4"]
        XCTAssertTrue(play.waitForExistence(timeout: 10))
        capture(app, name: "動画の先頭フレームと再生ボタン")
        play.tap()
        let player = app.descendants(matching: .any)["attachment-video-player"].firstMatch
        XCTAssertTrue(player.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["channel-details"].exists)
        if UIDevice.current.userInterfaceIdiom == .pad { rotateToLandscape(app) }
        else { assertStaysPortraitWhenDeviceRotates(app) }
        XCTAssertFalse(app.navigationBars["確認用.mp4"].exists)
        XCTAssertFalse(app.staticTexts["この動画を再生できません。再読み込みをお試しください。"].exists)
        if !app.buttons["Fullscreen Button"].isHittable {
            player.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.15)).tap()
        }
        XCTAssertTrue(app.buttons["Fullscreen Button"].waitForExistence(timeout: 5))
        capture(app, name: "チャンネル内の動画再生")
        app.buttons["Fullscreen Button"].tap()
        rotateToLandscape(app)
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25)).tap()
        XCTAssertTrue(app.buttons["Close Button"].waitForExistence(timeout: 5))
        capture(app, name: "動画の全画面再生")
        app.buttons["Close Button"].tap()
        XCTAssertTrue(app.buttons["channel-details"].waitForExistence(timeout: 5))
        capture(app, name: "動画の全画面表示を閉じた会話")
        XCTAssertTrue(player.waitForExistence(timeout: 5))
        waitForConversationOrientation(app)
    }

    @MainActor
    func testReadSaveRetriesWhileConversationStaysOpen() {
        let app = launchWorkspace(chatDetails: true, readSaveRetry: true)
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        let error = app.staticTexts["read-save-error"]
        XCTAssertTrue(error.waitForExistence(timeout: 10))
        XCTAssertTrue(error.waitForNonExistence(timeout: 10))
        app.navigationBars.buttons.firstMatch.tap()
        app.buttons["未読のみ"].tap()
        XCTAssertTrue(app.staticTexts["未読の会話はありません"].waitForExistence(timeout: 5))
    }

    @MainActor
    func testReadStateRetryMarksShortConversationRead() {
        let app = launchWorkspace(readRetry: true)
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        XCTAssertTrue(app.staticTexts["未読の位置を取得できませんでした。"].waitForExistence(timeout: 10))
        app.buttons["再読み込み"].tap()
        XCTAssertTrue(app.staticTexts["ここから未読"].waitForExistence(timeout: 5))
        capture(app, name: "取得失敗から復旧した未読境界")
        app.navigationBars.buttons.firstMatch.tap()
        app.buttons["未読のみ"].tap()
        XCTAssertTrue(app.staticTexts["未読の会話はありません"].waitForExistence(timeout: 5))
    }

    @MainActor
    func testComposerCreatesKitchenCombination() {
        let app = launchWorkspace(dark: true)
        let channel = app.buttons["channel-11111111-1111-4111-8111-111111111111"]
        channel.tap()
        let field = composer(app)
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText("合成 ")
        app.buttons["composer-additions"].tap()
        app.buttons["スタンプを挿入"].tap()
        chooseKitchenCombination(in: app, resetFirst: true)
        XCTAssertTrue(app.buttons["send-message"].wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertEqual(field.value as? String, "合成 :kitchen_1f431_1f600:")
        app.buttons["send-message"].tap()
        let sentBody = app.staticTexts["合成 🐱 + 😀"]
        XCTAssertTrue(sentBody.waitForExistence(timeout: 8))
        capture(app, name: "Kitchenの合成絵文字を送信した本文")

        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(channel.waitForExistence(timeout: 5))
        channel.tap()
        XCTAssertTrue(sentBody.waitForExistence(timeout: 8))
    }

    @MainActor
    private func chooseKitchenCombination(in app: XCUIApplication, resetFirst: Bool = false) {
        let kitchen = app.segmentedControls["reaction-category"].buttons["Kitchen"]
        XCTAssertTrue(kitchen.waitForExistence(timeout: 5))
        kitchen.tap()
        let first = app.buttons["kitchen-first"], second = app.buttons["kitchen-second"]
        XCTAssertTrue(first.waitForExistence(timeout: 5))
        XCTAssertEqual(first.value as? String, "😀 grinning")
        XCTAssertEqual(second.value as? String, "🐱 cat")
        if resetFirst {
            // 初期値（😀 + 🐱）から、2つの選択をどちらも検索して入れ替える。
            first.tap()
            let search = app.textFields["kitchen-search-input"]
            XCTAssertTrue(search.waitForExistence(timeout: 5))
            search.tap()
            search.typeText("1f431")
            let cat = app.buttons["pick-kitchen-1f431"]
            XCTAssertTrue(cat.waitForExistence(timeout: 5))
            capture(app, name: "Kitchenの1つ目の絵文字を検索")
            cat.tap()
            second.tap()
            XCTAssertTrue(search.waitForExistence(timeout: 5))
            search.tap()
            search.typeText("ＧＲＩＮＮＩＮＧ")
            let grin = app.buttons["pick-kitchen-1f600"]
            XCTAssertTrue(grin.waitForExistence(timeout: 5))
            grin.tap()
            XCTAssertEqual(first.value as? String, "🐱 cat")
            XCTAssertEqual(second.value as? String, "😀 grinning")
        }
        XCTAssertTrue(app.otherElements["kitchen-preview"].waitForExistence(timeout: 5))
        capture(app, name: "Kitchenの2つの選択とプレビュー")
        let add = app.buttons["kitchen-add"]
        XCTAssertTrue(add.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        add.tap()
    }

    @MainActor
    func testOutsideTapDismissesKeyboardAndKeepsDraft() {
        let app = launchWorkspace()
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        let field = composer(app)
        let keyboard = app.keyboards.firstMatch
        let latest = app.staticTexts["SwiftUI で、いつもの会話がもっと身近に。"]
        XCTAssertTrue(latest.waitForExistence(timeout: 10))
        field.tap()
        field.typeText("下書き")
        field.tap()
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        let format = app.buttons["composer-format-toggle"]
        format.tap()
        XCTAssertTrue(keyboard.exists)
        format.tap()
        XCTAssertTrue(keyboard.exists)

        latest.tap()
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "下書き")

        field.tap()
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        let reaction = app.buttons["reaction-22222222-2222-4222-8222-222222222222-👍"]
        // 物理キーボードで入力中も、補助バーや画面外のキーボードが検出されることがある。
        let frame = keyboard.frame
        let softwareKeyboardVisible = frame.height >= 88 && !frame.intersection(app.frame).isEmpty
        reaction.tap()
        XCTAssertEqual(reaction.value as? String, "2人、自分も付けています")
        XCTAssertEqual(field.value as? String, "下書き")
        if softwareKeyboardVisible {
            XCTAssertTrue(keyboard.waitForNonExistence(timeout: 5))
        } else {
            app.typeText("追記")
            XCTAssertTrue((field.value as? String)?.contains("追記") == true)
        }
    }

    @MainActor
    private func waitForConversationOrientation(_ app: XCUIApplication) {
        if UIDevice.current.userInterfaceIdiom == .pad { rotateToLandscape(app) }
        else { waitForPortrait(app) }
    }

    @MainActor
    private func rotateToLandscape(_ app: XCUIApplication) {
        XCUIDevice.shared.orientation = .landscapeLeft
        let rotated = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            app.frame.width > app.frame.height
        }, object: app)
        XCTAssertEqual(XCTWaiter.wait(for: [rotated], timeout: 5), .completed)
    }

    @MainActor
    private func waitForPortrait(_ app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) {
        let portrait = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            app.frame.height > app.frame.width
        }, object: app)
        XCTAssertEqual(XCTWaiter.wait(for: [portrait], timeout: 5), .completed, file: file, line: line)
    }

    @MainActor
    private func assertStaysPortraitWhenDeviceRotates(_ app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) {
        waitForPortrait(app, file: file, line: line)
        XCUIDevice.shared.orientation = .landscapeLeft
        let rotated = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            app.frame.width > app.frame.height
        }, object: app)
        rotated.isInverted = true
        XCTAssertEqual(XCTWaiter.wait(for: [rotated], timeout: 3), .completed, file: file, line: line)
    }

    @MainActor
    func testWelcomeHasAccessibleLogin() {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting"]
        app.launch()
        XCTAssertTrue(app.buttons["login"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["login"].isEnabled)
        let viewport = app.scrollViews["login-screen"]
        let heading = app.staticTexts["ようこそ Zoo へ"]
        let login = app.buttons["login"]
        XCTAssertEqual(heading.frame.midX, viewport.frame.midX, accuracy: 2)
        XCTAssertEqual(login.frame.midX, viewport.frame.midX, accuracy: 2)
        XCTAssertGreaterThan(heading.frame.minY, viewport.frame.minY + viewport.frame.height / 4)
        XCTAssertLessThan(login.frame.maxY, viewport.frame.maxY - viewport.frame.height / 4)
        capture(app, name: "中央に配置したログイン画面")
    }

    @MainActor
    func testDirectoryWaitsForPinsAndAllowsUseWhenSyncIsSlow() {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace", "--uitesting-pins-loading", "--uitesting-chat-details"]
        app.launch()
        XCTAssertTrue(app.descendants(matching: .any)["directory-loading"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["channel-section-list"].exists)
        XCTAssertFalse(app.buttons["channel-section-pinned"].exists)
        XCTAssertFalse(app.staticTexts["参加中のチャンネルはありません"].exists)
        XCTAssertTrue(app.buttons["channel-section-list"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.staticTexts["ピン留めの取得に時間がかかっています。"].exists)
        XCTAssertFalse(app.descendants(matching: .any)["directory-loading"].firstMatch.exists)
        app.descendants(matching: .any)["channel-11111111-1111-4111-8111-111111111111"].firstMatch.tap()
        XCTAssertTrue(app.navigationBars["一般"].waitForExistence(timeout: 5))
    }

    @MainActor
    func testCreatedChannelAppearsAfterInitialReadStateFailure() {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace", "--uitesting-directory-read-error"]
        app.launch()
        XCTAssertTrue(app.staticTexts["操作に失敗しました（503）。参加状態を取得できませんでした。"].waitForExistence(timeout: 5))
        app.buttons["new-conversation"].tap()
        app.buttons["チャンネルを作成"].tap()
        let field = app.textFields["channel-name"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText("取得失敗後の会話")
        app.buttons["create-channel"].tap()
        XCTAssertTrue(app.navigationBars["取得失敗後の会話"].waitForExistence(timeout: 5))
        app.navigationBars.buttons.firstMatch.tap()
        let row = app.buttons.containing(.staticText, identifier: "取得失敗後の会話").firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["参加中のチャンネルはありません"].exists)
        row.tap()
        XCTAssertTrue(app.navigationBars["取得失敗後の会話"].waitForExistence(timeout: 5))
    }

    @MainActor
    func testDirectoryWaitsForCachedMemberships() {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace", "--uitesting-directory-cache-loading"]
        app.launch()
        XCTAssertTrue(app.descendants(matching: .any)["directory-loading"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["参加中のチャンネルはありません"].exists)
        selectTab("DM", in: app)
        XCTAssertFalse(app.staticTexts["DMはまだありません"].exists)
        XCTAssertTrue(app.descendants(matching: .any)["directory-loading"].firstMatch.waitForExistence(timeout: 5))
    }

    @MainActor
    func testDirectoryFailureDoesNotShowEmptyState() {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace", "--uitesting-directory-error"]
        app.launch()
        XCTAssertTrue(app.staticTexts["操作に失敗しました（503）。チャンネルを取得できませんでした。"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["参加中のチャンネルはありません"].exists)
        XCTAssertFalse(app.descendants(matching: .any)["directory-loading"].firstMatch.exists)
        selectTab("DM", in: app)
        XCTAssertFalse(app.staticTexts["DMはまだありません"].exists)
    }

    @MainActor
    private func launchWorkspace(failingSend: Bool = false, liveMessage: Bool = false, longHistory: Bool = false,
                                 threadDirectory: Bool = false, chatDetails: Bool = false, video: Bool = false, readRetry: Bool = false, dark: Bool = false, pinFailure: Bool = false, call: Bool = false, attachments: Bool = false,
                                 pdf: Bool = false, pdfFailure: Bool = false, sensitivePDF: Bool = false, callInviteFailure: Bool = false,
                                 tallImage: Bool = false, wrappedReactions: Bool = false, retainedMessages: Bool = false,
                                 variedHistory: Bool = false, longThread: Bool = false, largeText: Bool = false,
                                 shortThread: Bool = false, readSaveRetry: Bool = false, activeCalls: Bool = false, pagedHistory: Bool = false) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace"]
        if failingSend { app.launchArguments.append("--uitesting-send-failure") }
        if liveMessage { app.launchArguments.append("--uitesting-live-message") }
        if longHistory { app.launchArguments.append("--uitesting-long-history") }
        if pagedHistory { app.launchArguments.append("--uitesting-paged-history") }
        if dark { app.launchArguments += ["-zoo.appearance", "dark"] }
        if video { app.launchArguments.append("--uitesting-video") }
        if tallImage { app.launchArguments.append("--uitesting-tall-image") }
        if wrappedReactions { app.launchArguments.append("--uitesting-wrapped-reactions") }
        if retainedMessages { app.launchArguments.append("--uitesting-retained-messages") }
        if variedHistory { app.launchArguments.append("--uitesting-varied-history") }
        if readRetry { app.launchArguments.append("--uitesting-read-retry") }
        if readSaveRetry { app.launchArguments.append("--uitesting-read-save-retry") }
        if pinFailure { app.launchArguments.append("--uitesting-pin-failure") }
        if call { app.launchArguments.append("--uitesting-call") }
        if activeCalls { app.launchArguments.append("--uitesting-active-calls") }
        if callInviteFailure { app.launchArguments.append("--uitesting-call-invite-failure") }
        if attachments { app.launchArguments.append("--uitesting-attachments") }
        if pdf { app.launchArguments.append("--uitesting-pdf") }
        if pdfFailure { app.launchArguments.append("--uitesting-pdf-failure") }
        if sensitivePDF { app.launchArguments.append("--uitesting-sensitive-pdf") }
        if chatDetails { app.launchArguments.append("--uitesting-chat-details") }
        if threadDirectory { app.launchArguments.append("--uitesting-thread-directory") }
        if longThread { app.launchArguments.append("--uitesting-long-thread") }
        if shortThread { app.launchArguments.append("--uitesting-short-thread") }
        if largeText { app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"] }
        app.launch()
        XCTAssertTrue(app.buttons["channel-11111111-1111-4111-8111-111111111111"].waitForExistence(timeout: 10))
        return app
    }

    @MainActor
    private func composer(_ app: XCUIApplication, reply: Bool = false) -> XCUIElement {
        let id = reply ? "reply-input" : "message-input"
        // iOSでは入力状態によってTextFieldとTextViewが切り替わるため、識別子で追跡する。
        return app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier == %@ AND (elementType == %d OR elementType == %d)",
            id, XCUIElement.ElementType.textField.rawValue, XCUIElement.ElementType.textView.rawValue
        )).firstMatch
    }

    @MainActor
    private func capture(_ app: XCUIApplication, name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    @MainActor
    private func openActions(for message: XCUIElement, in app: XCUIApplication) {
        XCTAssertTrue(message.waitForExistence(timeout: 5))
        message.press(forDuration: 0.8)
        XCTAssertTrue(app.buttons["message-action-more-reactions"].waitForExistence(timeout: 5))
    }

    @MainActor
    private func selectTab(_ title: String, in app: XCUIApplication, dismissingKeyboard: Bool = false) {
        if dismissingKeyboard {
            let dismiss = app.buttons["dismiss-composer-keyboard"]
            XCTAssertTrue(dismiss.wait(for: \.isHittable, toEqual: true, timeout: 5))
            dismiss.tap()
        }
        // iPhone には DM とプロフィールのタブがない。DM はチャンネルの一覧に、プロフィールはタブの右上のアイコンにある。
        if UIDevice.current.userInterfaceIdiom != .pad, title == "DM" || title == "プロフィール" {
            let channels = tabButton("チャンネル", in: app)
            XCTAssertTrue(channels.wait(for: \.isHittable, toEqual: true, timeout: 5))
            channels.tap()
            XCTAssertTrue(channels.wait(for: \.isSelected, toEqual: true, timeout: 5))
            guard title == "プロフィール" else { return }
            // 選択中のタブをもう一度押すと一覧へ戻る（会話を開いていても右上のアイコンが出る）。
            channels.tap()
            let profile = app.buttons["workspace-profile"]
            XCTAssertTrue(profile.wait(for: \.isHittable, toEqual: true, timeout: 5))
            profile.tap()
            return
        }
        let tab = tabButton(title, in: app)
        XCTAssertTrue(tab.wait(for: \.isHittable, toEqual: true, timeout: 5))
        tab.tap()
        XCTAssertTrue(tab.wait(for: \.isSelected, toEqual: true, timeout: 5))
    }

    @MainActor
    private func tabButton(_ title: String, in app: XCUIApplication) -> XCUIElement {
        // iPadの上部タブはTabBarとして公開されないため、ボタンから取得する。
        if UIDevice.current.userInterfaceIdiom == .pad {
            return app.buttons.matching(NSPredicate(format: "label == %@ AND identifier != 'BackButton'", title)).firstMatch
        }
        return app.tabBars.buttons[title]
    }

    @MainActor
    func testChannelRemainsResponsiveWithEncryptionController() {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace", "--uitesting-e2ee"]
        app.launch()
        let channel = app.buttons["channel-11111111-1111-4111-8111-111111111111"]
        XCTAssertTrue(channel.waitForExistence(timeout: 10))
        channel.tap()
        let details = app.buttons["channel-details"]
        XCTAssertTrue(details.waitForExistence(timeout: 5))
        details.tap()
        XCTAssertTrue(app.navigationBars["チャンネル詳細"].waitForExistence(timeout: 5))
    }

    @MainActor
    func testNativeConversationSendsAndReplies() {
        let app = launchWorkspace(liveMessage: true)
        capture(app, name: "チャンネル一覧")
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        XCTAssertTrue(app.staticTexts["こんにちは！ Zoo の iOS 版へようこそ。"].waitForExistence(timeout: 10))
        let field = composer(app)
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText("日本語で送信テスト")
        app.buttons["send-message"].tap()
        XCTAssertTrue(app.staticTexts["日本語で送信テスト"].waitForExistence(timeout: 5))
        XCTAssertTrue(["", "#一般 へのメッセージ"].contains(field.value as? String ?? ""))
        XCTAssertFalse(app.buttons["send-message"].isEnabled)
        capture(app, name: "ネイティブチャットと日本語入力")
        openActions(for: app.staticTexts["こんにちは！ Zoo の iOS 版へようこそ。"], in: app)
        app.buttons["message-action-reply"].tap()
        let threadBar = app.navigationBars["スレッド"]
        XCTAssertTrue(threadBar.waitForExistence(timeout: 5))
        XCTAssertFalse(threadBar.buttons["閉じる"].exists)
        XCTAssertTrue(app.staticTexts["thread-empty-state"].exists)
        XCTAssertEqual(app.staticTexts["thread-reply-count"].label, "0 件の返信")
        app.typeText("スレッドへの返信テスト")
        app.buttons["send-reply"].tap()
        XCTAssertTrue(app.staticTexts["スレッドへの返信テスト"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["別の端末からの返信"].waitForExistence(timeout: 10))
        capture(app, name: "スレッドへの返信")
        threadBar.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.navigationBars["一般"].waitForExistence(timeout: 5))
        let replies = app.buttons["thread-replies-22222222-2222-4222-8222-222222222222"]
        XCTAssertTrue(replies.waitForExistence(timeout: 5))
        XCTAssertEqual(replies.label, "2 件の返信")
        XCTAssertTrue((replies.value as? String)?.contains("あなた") == true)
        XCTAssertTrue((replies.value as? String)?.contains("さくら") == true)
        XCTAssertTrue((replies.value as? String)?.contains("最終返信") == true)
        XCTAssertTrue(app.staticTexts["別の端末からの新着"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.navigationBars["スレッド"].exists)
        replies.tap()
        XCTAssertTrue(threadBar.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["スレッドへの返信テスト"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["別の端末からの返信"].exists)
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
        XCTAssertEqual(app.staticTexts["thread-reply-count"].label, "2 件の返信")
        XCTAssertFalse(app.staticTexts["thread-empty-state"].exists)
        XCTAssertFalse(replies.exists)
        capture(app, name: "返信件数から開いたスレッド")
        threadBar.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(replies.waitForExistence(timeout: 5))
        XCTAssertFalse(app.webViews.firstMatch.exists)
    }

    @MainActor
    func testMessageReactionsCanBeAddedAndRemoved() {
        let app = launchWorkspace()
        let messageID = "22222222-2222-4222-8222-222222222222"
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        let welcome = app.staticTexts["message-content-\(messageID)"]
        let thumbsUp = app.buttons.matching(identifier: "reaction-\(messageID)-👍")
        let otherOnly = thumbsUp.matching(NSPredicate(format: "value == %@", "1人")).firstMatch
        let includingMe = thumbsUp.matching(NSPredicate(format: "value == %@", "2人、自分も付けています")).firstMatch
        XCTAssertTrue(otherOnly.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["reply-\(messageID)"].exists)
        XCTAssertFalse(app.buttons["add-reaction-\(messageID)"].exists)
        openActions(for: welcome, in: app)
        XCTAssertTrue(app.buttons["message-action-reply"].exists)
        XCTAssertFalse(app.buttons["message-action-edit"].exists)
        XCTAssertFalse(app.buttons["message-action-delete"].exists)
        capture(app, name: "長押しで開いたメッセージの操作")
        app.buttons["message-action-quick-👍"].tap()
        XCTAssertTrue(includingMe.waitForExistence(timeout: 5))
        includingMe.tap()
        XCTAssertTrue(otherOnly.waitForExistence(timeout: 5))

        openActions(for: welcome, in: app)
        app.buttons["message-action-more-reactions"].tap()
        app.buttons["search-reaction"].tap()
        let search = app.textFields["reaction-search-input"]
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        search.tap()
        search.typeText("hana")
        let sakura = app.buttons["pick-reaction-:sakura:"]
        XCTAssertTrue(sakura.waitForExistence(timeout: 5))
        sakura.tap()
        let custom = app.buttons["reaction-\(messageID)-:sakura:"]
        XCTAssertTrue(custom.waitForExistence(timeout: 5))
        XCTAssertEqual(custom.value as? String, "1人、自分も付けています")
        XCTAssertGreaterThan(custom.frame.minX, otherOnly.frame.maxX)
        custom.tap()
        XCTAssertTrue(custom.waitForNonExistence(timeout: 5))

        openActions(for: welcome, in: app)
        app.buttons["message-action-more-reactions"].tap()
        app.buttons["search-reaction"].tap()
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        search.tap()
        search.typeText("@zoo")
        let account = app.buttons["pick-reaction-:@zoo:"]
        XCTAssertTrue(account.waitForExistence(timeout: 5))
        account.tap()
        let accountChip = app.buttons["reaction-\(messageID)-:@zoo:"]
        XCTAssertTrue(accountChip.waitForExistence(timeout: 5))
        XCTAssertEqual(accountChip.label, "動物園（@zoo）のスタンプ")
        openActions(for: welcome, in: app)
        let recent = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "message-action-quick-"))
        XCTAssertEqual(recent.element(boundBy: 0).identifier, "message-action-quick-:@zoo:")
        XCTAssertEqual(recent.element(boundBy: 1).identifier, "message-action-quick-:sakura:")
        XCTAssertEqual(recent.element(boundBy: 2).identifier, "message-action-quick-👍")
        capture(app, name: "利用履歴順のスタンプ候補")
    }

    @MainActor
    func testJumpToLatestInVariedHistoryKeepsBottomPosition() {
        let app = launchWorkspace(longHistory: true, chatDetails: true, variedHistory: true)
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        let latest = app.staticTexts["履歴 60"]
        XCTAssertTrue(latest.waitForExistence(timeout: 10))
        assertLatestAboveComposer(latest, in: app)
        let list = app.scrollViews["message-list"]
        let jump = app.buttons["scroll-to-latest"]
        for _ in 0..<2 {
            for _ in 0..<4 { list.swipeDown(velocity: .fast) }
            XCTAssertFalse(latest.isHittable)
            XCTAssertTrue(jump.waitForExistence(timeout: 5))
            jump.tap()
            XCTAssertTrue(jump.waitForNonExistence(timeout: 5))
            XCTAssertTrue(latest.isHittable)
            let latestY = latest.frame.minY
            assertLatestAboveComposer(latest, in: app)
            let previous = list.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "履歴 59\n")).firstMatch
            XCTAssertTrue(previous.isHittable)
            XCTAssertLessThanOrEqual(previous.frame.maxY, latest.frame.minY, "隣り合う投稿の本文を重ねない")
            capture(app, name: "長文の履歴から最新の投稿へ移動")
            let start = list.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.8))
            start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: -280)),
                        withVelocity: .slow, thenHoldForDuration: 0.3)
            XCTAssertEqual(latest.frame.minY, latestY, accuracy: 2)
        }
    }

    @MainActor
    func testBottomOverscrollKeepsLatestPosition() {
        let app = launchWorkspace(longHistory: true)
        assertBottomOverscrollKeepsPosition(app, latestText: "履歴 60")
    }

    @MainActor
    func testUnreadLongConversationInitiallyShowsLatestAboveComposer() {
        let app = launchWorkspace(longHistory: true, chatDetails: true, variedHistory: true)
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        let latest = app.staticTexts["履歴 60"]
        XCTAssertTrue(latest.waitForExistence(timeout: 10))
        assertLatestAboveComposer(latest, in: app)
        XCTAssertFalse(app.buttons["scroll-to-latest"].exists)
        capture(app, name: "未読がある長い会話も最新投稿から表示")
        app.navigationBars.buttons.firstMatch.tap()
        app.buttons["未読のみ"].tap()
        XCTAssertTrue(app.staticTexts["未読の会話はありません"].waitForExistence(timeout: 5))
    }

    @MainActor
    private func assertLatestAboveComposer(_ latest: XCUIElement, in app: XCUIApplication,
                                          file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(latest.isHittable, file: file, line: line)
        let bottomGap = app.otherElements["message-composer"].frame.minY - latest.frame.maxY
        XCTAssertGreaterThanOrEqual(bottomGap, 0, file: file, line: line)
        XCTAssertLessThan(bottomGap, 60, "最新の投稿を入力欄の直上に揃える", file: file, line: line)
    }

    @MainActor
    private func assertBottomOverscrollKeepsPosition(_ app: XCUIApplication, latestText: String) {
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        let latest = app.staticTexts[latestText]
        XCTAssertTrue(latest.waitForExistence(timeout: 10))
        assertLatestAboveComposer(latest, in: app)
        let originalY = latest.frame.minY
        let list = app.scrollViews["message-list"]
        for _ in 0..<3 {
            let start = list.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.8))
            start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: -280)),
                        withVelocity: .slow, thenHoldForDuration: 0.3)
            XCTAssertTrue(latest.isHittable)
            XCTAssertEqual(latest.frame.minY, originalY, accuracy: 2)
            XCTAssertFalse(app.buttons["scroll-to-latest"].exists)
        }
        capture(app, name: "最下部での連続スクロール後も最新位置を維持")
    }

    @MainActor
    func testScrollingLoadsOlderMessagesWithoutButton() {
        let app = launchWorkspace(longHistory: true, pagedHistory: true)
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        assertScrollLoadsHistory(app, listID: "message-list", prefix: "履歴 ")
    }

    @MainActor
    private func assertScrollLoadsHistory(_ app: XCUIApplication, listID: String, prefix: String) {
        let list = app.scrollViews[listID]
        let latest = list.staticTexts[prefix + "60"]
        XCTAssertTrue(latest.wait(for: \.isHittable, toEqual: true, timeout: 10))
        XCTAssertFalse(app.buttons["load-older-messages"].exists)
        XCTAssertFalse(list.staticTexts[prefix + "1"].exists)
        let loading = app.descendants(matching: .any)["loading-older-messages"].firstMatch
        XCTAssertFalse(loading.exists)
        for _ in 0..<18 {
            if loading.exists { break }
            list.swipeDown(velocity: .slow)
        }
        XCTAssertTrue(loading.waitForExistence(timeout: 2))
        guard let candidate = list.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", prefix))
            .allElementsBoundByIndex.first(where: { $0.isHittable && $0.frame.minY > list.frame.minY + 20 }) else {
            XCTFail("追加取得前に表示中のメッセージを取得できません")
            return
        }
        // 履歴の追加で配列の添字が変わるため、同じ投稿の識別子を基準に検証する。
        let anchor = list.staticTexts[candidate.identifier]
        let originalY = anchor.frame.minY
        let resume = app.buttons["preview-release-history"]
        XCTAssertTrue(resume.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        resume.tap()
        XCTAssertTrue(loading.waitForNonExistence(timeout: 8))
        XCTAssertTrue(anchor.isHittable)
        XCTAssertEqual(anchor.frame.minY, originalY, accuracy: 4, "追加取得でも読んでいた位置を維持する")
        for _ in 0..<8 where !list.staticTexts[prefix + "1"].isHittable { list.swipeDown(velocity: .slow) }
        XCTAssertTrue(list.staticTexts[prefix + "1"].isHittable)
        XCTAssertFalse(loading.exists)
        capture(app, name: "スクロールによる過去のメッセージ取得")
    }

    @MainActor
    func testReturningFromThreadPreservesHistoryPosition() {
        let app = launchWorkspace(longHistory: true)
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        let list = app.scrollViews["message-list"]
        XCTAssertTrue(app.staticTexts["履歴 60"].waitForExistence(timeout: 10))
        list.swipeDown(velocity: .slow)
        list.swipeDown(velocity: .slow)
        let rows = list.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "履歴 "))
        guard let candidate = rows.allElementsBoundByIndex.first(where: {
            $0.isHittable && $0.frame.minY > list.frame.minY + 40 && $0.frame.maxY < list.frame.maxY - 40
        }) else { XCTFail("読み返す投稿が表示されていません。"); return }
        let anchor = app.staticTexts[candidate.identifier]
        let originalY = anchor.frame.minY
        openActions(for: anchor, in: app)
        app.buttons["message-action-reply"].tap()
        let thread = app.navigationBars["スレッド"]
        XCTAssertTrue(thread.waitForExistence(timeout: 5))
        if app.keyboards.firstMatch.waitForExistence(timeout: 2) { app.buttons["dismiss-composer-keyboard"].tap() }
        thread.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.navigationBars["一般"].waitForExistence(timeout: 5))
        XCTAssertTrue(anchor.wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertEqual(anchor.frame.minY, originalY, accuracy: 4)
        capture(app, name: "スレッドから戻っても読み返し位置を維持")
    }

    @MainActor
    func testIncomingMessagePreservesPositionWhileReadingHistory() {
        let app = launchWorkspace(liveMessage: true, longHistory: true, shortThread: true)
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        openActions(for: app.staticTexts["履歴 60"], in: app)
        app.buttons["message-action-reply"].tap()
        let thread = app.navigationBars["スレッド"]
        XCTAssertTrue(thread.waitForExistence(timeout: 5))
        composer(app, reply: true).typeText("新着受信前の返信")
        app.buttons["send-reply"].tap()
        thread.buttons.firstMatch.tap()
        let list = app.scrollViews["message-list"]
        for _ in 0..<2 { list.swipeDown(velocity: .fast) }
        let jump = app.buttons["scroll-to-latest"]
        XCTAssertTrue(jump.waitForExistence(timeout: 5))
        guard let candidate = list.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "履歴 "))
            .allElementsBoundByIndex.first(where: { $0.isHittable }) else {
            return XCTFail("読み返す履歴が表示されていません")
        }
        let anchor = list.staticTexts[candidate.identifier]
        let originalY = anchor.frame.minY
        let previousCount = list.value as? String
        let release = app.buttons["preview-release-message"]
        release.tap()
        XCTAssertTrue(release.wait(for: \.label, toEqual: "配信済み", timeout: 5))
        let updated = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            guard let count = list.value as? String else { return false }
            return count != previousCount
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [updated], timeout: 5), .completed)
        XCTAssertTrue(anchor.exists && anchor.isHittable)
        XCTAssertEqual(anchor.frame.minY, originalY, accuracy: 2)
        capture(app, name: "新着を受信しても読み返し中の位置を維持")
        jump.tap()
        XCTAssertTrue(app.staticTexts["別の端末からの新着"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["別の端末からの新着"].isHittable)
    }

    @MainActor
    func testEditOwnMessage() {
        let app = launchWorkspace()
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        let message = app.staticTexts["message-content-66666666-6666-4666-8666-666666666666"]
        openActions(for: message, in: app)
        XCTAssertTrue(app.buttons["message-action-delete"].exists)
        app.buttons["message-action-edit"].tap()
        let field = app.descendants(matching: .any).matching(identifier: "edit-message-input").firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText("（編集確認）")
        app.buttons["save-message-edit"].tap()
        let edited = NSPredicate(format: "label CONTAINS %@", "編集確認")
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: edited, object: message)], timeout: 5), .completed)
        XCTAssertTrue(app.staticTexts["編集済み"].waitForExistence(timeout: 5))
    }

    @MainActor
    func testLongPressDeletionRequiresConfirmation() {
        let app = launchWorkspace()
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        let message = app.staticTexts["message-content-66666666-6666-4666-8666-666666666666"]
        openActions(for: message, in: app)
        let remove = app.buttons["message-action-delete"]
        remove.tap()
        let dialog = app.alerts["メッセージを削除しますか？"]
        let confirm = dialog.buttons["削除"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        dialog.buttons["キャンセル"].tap()
        XCTAssertTrue(remove.waitForExistence(timeout: 5))
        remove.tap()
        confirm.tap()
        XCTAssertTrue(message.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["message-content-22222222-2222-4222-8222-222222222222"].exists)
    }

    @MainActor
    func testFailedSendKeepsDraftAndCanRetry() {
        let app = launchWorkspace(failingSend: true)
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        let field = composer(app)
        field.tap()
        field.typeText("再送する本文")
        app.buttons["send-message"].tap()
        XCTAssertTrue(app.staticTexts["send-error"].waitForExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "再送する本文")
        app.buttons["send-message"].tap()
        XCTAssertTrue(app.staticTexts["再送する本文"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["send-error"].exists)
    }

    @MainActor
    func testLockedConversationShowsHistoryBelowUnlockBanner() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace", "--uitesting-e2ee", "--uitesting-e2ee-locked"]
        app.launch()
        let channel = app.buttons["channel-77777777-7777-4777-8777-777777777777"]
        XCTAssertTrue(channel.waitForExistence(timeout: 10))
        channel.tap()
        let banner = app.descendants(matching: .any)["encryption-unlock-banner"].firstMatch
        XCTAssertTrue(banner.waitForExistence(timeout: 5))
        let previous = app.staticTexts["message-content-77777777-7777-4777-8777-777777777700"]
        XCTAssertTrue(previous.waitForExistence(timeout: 5))
        XCTAssertEqual(previous.label, "これは暗号化に切り替える前の平文です")
        XCTAssertGreaterThanOrEqual(previous.frame.minY, banner.frame.maxY)
    }

    @MainActor
    func testEncryptedConversationCannotSendPlaintext() {
        let app = launchWorkspace()
        app.buttons["channel-77777777-7777-4777-8777-777777777777"].tap()
        XCTAssertTrue(app.staticTexts["暗号化された会話"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["send-message"].exists)
    }

    @MainActor
    func testCreateChannelAndLogout() {
        let app = launchWorkspace()
        app.buttons["new-conversation"].tap()
        app.buttons["チャンネルを作成"].tap()
        let field = app.textFields["channel-name"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText("新しい会話")
        app.buttons["create-channel"].tap()
        XCTAssertTrue(app.navigationBars["新しい会話"].waitForExistence(timeout: 5))
        selectTab("プロフィール", in: app)
        capture(app, name: "プロフィールの外部リンク")
        app.buttons["workspace-settings"].tap()
        let logout = app.revealLogoutButton()
        XCTAssertTrue(logout.wait(for: \.isHittable, toEqual: true, timeout: 5))
        capture(app, name: "設定の外部リンク")
        let sourceFrame = logout.frame
        logout.tap()
        let confirmation = app.buttons.matching(NSPredicate(format: "label == 'ログアウト' AND identifier != 'logout'")).firstMatch
        XCTAssertTrue(confirmation.waitForExistence(timeout: 5))
        let title = app.staticTexts["ログアウトしますか？"]
        let dialogFrame = title.frame.union(confirmation.frame)
        XCTAssertTrue(dialogFrame.insetBy(dx: -32, dy: -32).intersects(sourceFrame), "確認表示を押したボタンの位置に表示する")
        capture(app, name: "ログアウトボタンに紐づく確認表示")
        app.navigationBars["設定"].staticTexts["設定"].tap()
        XCTAssertTrue(confirmation.waitForNonExistence(timeout: 5))
        XCTAssertTrue(logout.isEnabled)
        logout.tap()
        confirmation.tap()
        XCTAssertTrue(app.buttons["login"].waitForExistence(timeout: 5))
    }

    @MainActor
    func testJoinedThreadOpensFromChannelDirectory() {
        let app = launchWorkspace(threadDirectory: true)
        let entry = app.buttons["channel-thread-22222222-2222-4222-8222-222222222222"]
        XCTAssertTrue(entry.waitForExistence(timeout: 5))
        entry.tap()
        let thread = app.navigationBars["スレッド"]
        XCTAssertTrue(thread.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["参加中のスレッドです"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.staticTexts["thread-channel-name"].label, "#一般")
        let parent = app.staticTexts["message-content-22222222-2222-4222-8222-222222222222"]
        let count = app.staticTexts["thread-reply-count"]
        let reply = app.staticTexts["参加中のスレッドです"]
        XCTAssertTrue(parent.isHittable)
        XCTAssertEqual(count.label, "1 件の返信")
        XCTAssertLessThan(parent.frame.maxY, count.frame.minY)
        XCTAssertLessThan(count.frame.maxY, reply.frame.minY)
        XCTAssertLessThan(parent.frame.minY, app.frame.height * 0.25)
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
        capture(app, name: "親投稿と返信を区切ったスレッド")
        thread.buttons.element(boundBy: 0).tap()
        let channel = app.navigationBars["一般"]
        XCTAssertTrue(channel.waitForExistence(timeout: 5))
        channel.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(entry.waitForExistence(timeout: 5))
    }

    @MainActor
    func testInboxReturnsToOriginalPositionAfterRefresh() {
        assertInboxReturnsToOriginalPositionAfterRefresh(long: true)
    }

    @MainActor
    private func assertInboxReturnsToOriginalPositionAfterRefresh(long: Bool) {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace", "--uitesting-inbox-refresh"]
        if long { app.launchArguments.append("--uitesting-long-inbox") }
        app.launch()
        XCTAssertTrue(app.buttons["channel-11111111-1111-4111-8111-111111111111"].waitForExistence(timeout: 10))
        selectTab("通知", in: app)
        let mention = app.buttons["inbox-open-22222222-2222-4222-8222-222222222222"]
        XCTAssertTrue(mention.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["inbox-read-all"].waitForNonExistence(timeout: 5))
        let countText = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "通知の取得：")).firstMatch
        XCTAssertTrue(countText.waitForExistence(timeout: 5))
        guard let initialCount = Int(countText.label.filter(\.isNumber)) else {
            XCTFail("通知の初期取得回数を読み取れませんでした。")
            return
        }
        let originalY = mention.frame.minY
        let list = app.descendants(matching: .any)["inbox-list"].firstMatch
        XCTAssertTrue(list.exists)
        capture(app, name: "通知一覧の更新前")

        for refresh in 1...3 {
            let start = list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2))
            let end = list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8))
            start.press(forDuration: 0.1, thenDragTo: end)
            XCTAssertTrue(app.staticTexts["通知の取得：\(initialCount + refresh)回目"].waitForExistence(timeout: 5))
            let returned = XCTNSPredicateExpectation(
                predicate: NSPredicate { _, _ in abs(mention.frame.minY - originalY) < 2 }, object: nil
            )
            XCTAssertEqual(XCTWaiter.wait(for: [returned], timeout: 5), .completed,
                           "更新後は通知行が元の縦位置に戻る必要があります。更新前：\(originalY)、更新後：\(mention.frame.minY)")
            capture(app, name: "通知一覧の更新後")
        }
    }

    @MainActor
    func testJoinChannelAndOpenNotification() {
        let app = launchWorkspace()
        let joined = app.buttons["channel-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"]
        XCTAssertFalse(joined.exists)
        app.buttons["new-conversation"].tap()
        app.buttons["チャンネルを探す"].tap()
        app.buttons["browse-join-channel-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"].tap()
        let bar = app.navigationBars["雑談"]
        XCTAssertTrue(bar.waitForExistence(timeout: 5))
        bar.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(joined.waitForExistence(timeout: 5))

        selectTab("通知", in: app)
        let mention = app.buttons["inbox-open-22222222-2222-4222-8222-222222222222"]
        XCTAssertTrue(mention.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["承認"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["inbox-read-all"].waitForNonExistence(timeout: 5))
        capture(app, name: "共通の余白と区切り線に揃えた通知一覧")
        mention.tap()
        XCTAssertTrue(app.navigationBars["一般"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["message-content-22222222-2222-4222-8222-222222222222"].exists)
        XCTAssertTrue(tabButton("チャンネル", in: app).isSelected)
    }

    @MainActor
    func testEditPublicProfile() {
        let app = launchWorkspace()
        selectTab("プロフィール", in: app)
        let edit = app.buttons["profile-edit"]
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        capture(app, name: "共通の一覧表示に揃えたプロフィール")
        edit.tap()
        let name = app.textFields["profile-name"]
        name.tap()
        name.typeText("動物園の花子")
        let textView = app.textViews["profile-summary"]
        let summary = textView.exists ? textView : app.textFields["profile-summary"]
        summary.tap()
        summary.typeText("よろしくお願いします")
        app.buttons["profile-save"].tap()
        XCTAssertTrue(app.staticTexts["よろしくお願いします"].waitForExistence(timeout: 5))
        selectTab("通知", in: app)
        selectTab("プロフィール", in: app)
        edit.tap()
        XCTAssertEqual(name.value as? String, "動物園の花子")
        XCTAssertEqual(summary.value as? String, "よろしくお願いします")
    }
}
