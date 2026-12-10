import XCTest

final class ComponentUITests: XCTestCase {
    private func launch() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace", "--uitesting-app-components"]
        app.launch()
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        return app
    }

    @MainActor func testFlaggedComponentsReplaceBodyAndDisableControls() {
        let app = launch()
        let title = app.staticTexts["ビルド結果"]
        XCTAssertTrue(title.waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label == %@", "成功 しました")).firstMatch.exists)
        // 本文を隠すフラグがあるので、`content` は出ない。
        XCTAssertFalse(app.staticTexts["隠れる本文"].exists)
        // リンクボタンだけが押せる。
        XCTAssertTrue(app.buttons["ドキュメント"].isEnabled)
        // 操作先のアプリがない（Webhook・Slack の取り込み）ので、操作部品は押せない。案内の文は出さない。
        XCTAssertFalse(app.buttons["実行"].isEnabled)
        XCTAssertFalse(app.staticTexts["この操作は Web 版で行えます"].exists)
        XCTAssertTrue(app.descendants(matching: .any)["component-chart"].exists)
    }

    @MainActor func testTablePagesAndSpoilerImage() {
        let app = launch()
        XCTAssertTrue(app.staticTexts["ビルド結果"].waitForExistence(timeout: 10))
        let next = app.buttons["次のページ"]
        XCTAssertTrue(next.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["1 / 2 ページ"].exists)
        // 見出し `<plain>名前</plain>` は MFM として描かれ、記法が見出しボタンのラベルに残らない。
        XCTAssertTrue(app.buttons["名前"].exists)
        XCTAssertFalse(app.buttons["<plain>名前</plain>"].exists)
        next.tap()
        XCTAssertTrue(app.staticTexts["2 / 2 ページ"].waitForExistence(timeout: 5))
        let reveal = app.buttons["画像を表示"].firstMatch
        for _ in 0..<6 where !reveal.exists || !reveal.isHittable { app.swipeDown() }
        XCTAssertTrue(reveal.isHittable)
        reveal.tap()
        XCTAssertTrue(app.buttons["画像を隠す"].waitForExistence(timeout: 5))
    }

    @MainActor func testUnflaggedComponentsKeepBodyAndUnreadableOnesFallBack() {
        let app = launch()
        XCTAssertTrue(app.staticTexts["併記の本文"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["併記の部品"].exists)
        XCTAssertTrue(app.staticTexts["読めない部品の本文"].exists)
        XCTAssertTrue(app.staticTexts["展開の部品 · APP"].exists || app.staticTexts["Tracker · APP"].exists)
    }

    // MARK: - 操作

    private func launchActions() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace", "--uitesting-app-components", "--uitesting-app-actions"]
        app.launch()
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        return app
    }

    private func invocation(_ app: XCUIApplication) -> String {
        app.staticTexts["preview-last-invocation"].label
    }

    private func count(_ app: XCUIApplication) -> Int {
        Int(app.staticTexts["preview-invocation-count"].label) ?? -1
    }

    @MainActor func testButtonSendsActionWithCurrentValues() {
        let app = launchActions()
        let run = app.buttons["実行"]
        XCTAssertTrue(run.waitForExistence(timeout: 10))
        XCTAssertTrue(run.isEnabled)
        run.tap()
        let sent = NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", "\"action\" \"run\"", "\"run\":\"v1\"")
        expectation(for: sent, evaluatedWith: app.staticTexts["preview-last-invocation"])
        waitForExpectations(timeout: 5)
        XCTAssertEqual(count(app), 1)
    }

    @MainActor func testConfirmDialogGatesTheAction() {
        let app = launchActions()
        let remove = app.buttons["削除"]
        XCTAssertTrue(remove.waitForExistence(timeout: 10))
        remove.tap()
        XCTAssertTrue(app.alerts["削除しますか？"].waitForExistence(timeout: 5))
        app.alerts.buttons["やめる"].tap()
        XCTAssertEqual(count(app), 0, "「やめる」なら送らない")
        remove.tap()
        XCTAssertTrue(app.alerts["削除しますか？"].waitForExistence(timeout: 5))
        app.alerts.buttons["削除する"].tap()
        expectation(for: NSPredicate(format: "label CONTAINS %@", "\"action\" \"remove\""), evaluatedWith: app.staticTexts["preview-last-invocation"])
        waitForExpectations(timeout: 5)
        XCTAssertEqual(count(app), 1)
    }

    @MainActor func testFormSubmitSendsLabelledValues() {
        let app = launchActions()
        let field = app.textFields["名前を入力"]
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        // 必須の入力が空のまま送信しても、送らずに案内を出す。
        let submit = app.buttons["message-components-22222222-2222-4222-8222-222222222222-submit"]
        XCTAssertTrue(submit.waitForExistence(timeout: 5))
        submit.tap()
        XCTAssertTrue(app.staticTexts["必須の項目です"].waitForExistence(timeout: 5))
        XCTAssertEqual(count(app), 0)
        field.tap()
        field.typeText("太郎")
        submit.tap()
        expectation(for: NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", "\"submit\"", "太郎"), evaluatedWith: app.staticTexts["preview-last-invocation"])
        waitForExpectations(timeout: 5)
    }

    @MainActor func testFailureShowsErrorAndModalOpens() {
        let app = launchActions()
        let fail = app.buttons["失敗"]
        XCTAssertTrue(fail.waitForExistence(timeout: 10))
        fail.tap()
        XCTAssertTrue(app.staticTexts["操作に失敗しました。権限と接続を確認してください。"].waitForExistence(timeout: 5))
        app.buttons["モーダル"].tap()
        XCTAssertTrue(app.navigationBars["確認フォーム"].waitForExistence(timeout: 10))
        // 閉じたら、閉じたままになる（サーバーの画面も消えるので、出し直さない）。
        app.buttons["閉じる"].tap()
        let gone = NSPredicate(format: "exists == false")
        expectation(for: gone, evaluatedWith: app.navigationBars["確認フォーム"])
        waitForExpectations(timeout: 5)
        Thread.sleep(forTimeInterval: 3)
        XCTAssertFalse(app.navigationBars["確認フォーム"].exists)
    }

    @MainActor func testUnfurlOffersDetailsAndComments() {
        let app = launchActions()
        // 親の識別子が上書きされるので、ラベルで探す。
        let details = app.buttons["詳細"]
        for _ in 0..<6 where !details.exists { app.swipeDown() }
        XCTAssertTrue(details.waitForExistence(timeout: 10))
        details.tap()
        expectation(for: NSPredicate(format: "label CONTAINS %@", "entity:details:https://example.test/issue/1"), evaluatedWith: app.staticTexts["preview-last-invocation"])
        waitForExpectations(timeout: 5)
        XCTAssertTrue(app.buttons["コメント"].exists)
    }
}
