import XCTest

final class AttachmentPreviewUITests: XCTestCase {
    @MainActor
    func testSingleSensitiveImageKeepsPreloadedSizeWhenRevealed() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhoneの全幅レイアウトを検証する")
        for (argument, name, ratio) in [("--uitesting-tall-image", "縦長画像.png", 240.0 / 1600),
                                        ("--uitesting-wide-image", "横長画像.png", 4.0)] {
            let app = XCUIApplication()
            app.launchArguments = ["--uitesting-workspace", argument, "--uitesting-sensitive-image"]
            app.launch()
            let channel = app.buttons["channel-11111111-1111-4111-8111-111111111111"]
            XCTAssertTrue(channel.waitForExistence(timeout: 10))
            channel.tap()
            let reveal = app.buttons["センシティブな添付を表示"]
            XCTAssertTrue(reveal.waitForExistence(timeout: 5))
            let author = app.staticTexts["さくら"].firstMatch
            let authorFrame = author.frame
            XCTAssertEqual(authorFrame.minX, app.frame.minX + 58, accuracy: 1, "画像の幅で投稿者情報の位置を変えません")
            XCTAssertEqual(reveal.frame.minX, authorFrame.minX, accuracy: 1)
            // 非表示時の高さは max(80, 幅/比率)。横長で幅/比率が80pt未満なら最低高80ptになる。
            XCTAssertEqual(reveal.frame.height, max(80, reveal.frame.width / ratio), accuracy: 1)
            if ratio > 1 { XCTAssertEqual(reveal.frame.maxX, app.frame.maxX, accuracy: 1) }
            else { XCTAssertEqual(reveal.frame.height, 240, accuracy: 1) }
            XCTAssertFalse(app.buttons["画像を拡大：\(name)"].exists)
            let hiddenFrame = reveal.frame
            let hiddenScreenshot = XCTAttachment(screenshot: app.screenshot())
            hiddenScreenshot.name = "投稿者情報の位置を維持したセンシティブ画像：\(name)"
            hiddenScreenshot.lifetime = .keepAlways
            add(hiddenScreenshot)
            reveal.tap()
            // 表示後に取得する仕様のため、画像の出現を待つ。「画像を隠す」の分だけ上端は下がる。
            let image = app.buttons["画像を拡大：\(name)"]
            XCTAssertTrue(image.waitForExistence(timeout: 10))
            let hide = app.buttons["センシティブな画像を隠す"]
            XCTAssertTrue(hide.exists, "表示後は「画像を隠す」を出します")
            XCTAssertEqual(image.frame.width / image.frame.height, ratio, accuracy: 0.01)
            XCTAssertEqual(image.frame.minX, hiddenFrame.minX, accuracy: 1)
            XCTAssertEqual(image.frame.width, hiddenFrame.width, accuracy: 1)
            XCTAssertEqual(author.frame.minX, authorFrame.minX, accuracy: 1)
            hide.tap()
            XCTAssertTrue(reveal.waitForExistence(timeout: 5), "「画像を隠す」で元の状態へ戻ります")
            XCTAssertEqual(reveal.frame.minX, hiddenFrame.minX, accuracy: 1)
            XCTAssertEqual(reveal.frame.minY, hiddenFrame.minY, accuracy: 1)
            XCTAssertEqual(reveal.frame.width, hiddenFrame.width, accuracy: 1)
            XCTAssertEqual(reveal.frame.height, hiddenFrame.height, accuracy: 1)
            XCTAssertFalse(image.exists)
            reveal.tap()
            XCTAssertTrue(image.waitForExistence(timeout: 10))
            image.tap()
            XCTAssertTrue(app.images["attachment-preview-image"].waitForExistence(timeout: 5))
            app.terminate()
        }
    }

    @MainActor
    func testPDFDismissesOnlyAfterStrongPullFromTop() {
        let app = openPreview(pdf: true)
        let pdf = app.descendants(matching: .any)["attachment-pdf-view"].firstMatch
        XCTAssertTrue(pdf.waitForExistence(timeout: 5))
        lightlyPullDown(pdf)
        XCTAssertTrue(pdf.exists)
        pdf.swipeDown()
        XCTAssertTrue(pdf.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["PDFを全画面で表示：確認資料.pdf"].isHittable)
    }

    @MainActor
    private func lightlyPullDown(_ view: XCUIElement) {
        let start = view.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4))
        let end = start.withOffset(CGVector(dx: 0, dy: 40))
        start.press(forDuration: 0, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.2)
    }

    @MainActor
    private func openPreview(pdf: Bool) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-workspace", pdf ? "--uitesting-pdf" : "--uitesting-tall-image"]
        app.launch()
        let channel = app.buttons["channel-11111111-1111-4111-8111-111111111111"]
        XCTAssertTrue(channel.waitForExistence(timeout: 10))
        channel.tap()
        let open = app.buttons[pdf ? "PDFを全画面で表示：確認資料.pdf" : "画像を拡大：縦長画像.png"]
        XCTAssertTrue(open.waitForExistence(timeout: 5))
        open.tap()
        return app
    }
}
