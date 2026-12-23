import XCTest

final class ComponentUITests: XCTestCase {
    private func launch(actions: Bool = false) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace", "--uitesting-app-components"]
        if actions { app.launchArguments.append("--uitesting-app-actions") }
        app.launch()
        app.buttons["channel-11111111-1111-4111-8111-111111111111"].tap()
        return app
    }

    // MARK: - 操作

    private func invocation(_ app: XCUIApplication) -> String {
        app.staticTexts["preview-last-invocation"].label
    }

    private func count(_ app: XCUIApplication) -> Int {
        Int(app.staticTexts["preview-invocation-count"].label) ?? -1
    }

    @MainActor func testButtonSendsActionWithCurrentValues() {
        let app = launch(actions: true)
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
        let app = launch(actions: true)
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
        let app = launch(actions: true)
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
        let app = launch(actions: true)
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
}
