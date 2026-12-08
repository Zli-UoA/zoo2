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
        XCTAssertFalse(app.buttons["実行"].isEnabled)
        XCTAssertTrue(app.staticTexts["この操作は Web 版で行えます"].exists)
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
}
