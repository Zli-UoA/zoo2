import Foundation
import SwiftUI
import Testing
import UIKit
@testable import Zoo

@MainActor @Suite("ネイティブMFM")
struct MfmTests {
    @Test("Kitchen本文を文字列ではなく行内画像として描画する")
    func kitchenInlineImage() async throws {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        let state = MfmNativeState(content: ":kitchen_1f431_1f600:")
        await workspace.loadKitchenEmojis(state.document.emojiCodes)
        let url = try #require(workspace.emojiImageURL(for: ":kitchen_1f431_1f600:", message: nil))
        let image = UIGraphicsImageRenderer(size: CGSize(width: 24, height: 24)).image { context in
            UIColor.systemGreen.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 24, height: 24))
        }
        let images = state.retainImages(urls: [":kitchen_1f431_1f600:": url], available: [":kitchen_1f431_1f600:": image])
        var value = key()
        value = MfmRenderKey(fontSize: value.fontSize, width: value.width, dark: value.dark,
                             emojis: [.init(code: ":kitchen_1f431_1f600:", image: ObjectIdentifier(image), registered: true,
                                            label: workspace.emojiLabel(for: ":kitchen_1f431_1f600:", message: nil))],
                             mentions: value.mentions, channels: value.channels, restrictedMentions: false,
                             revealed: [], locale: value.locale, timeZone: value.timeZone)
        let block = try #require(state.prepare(key: value, images: images).first)
        #expect(block.accessibilityLabel == "🐱 + 😀")
        let rendered = try #require(ImageRenderer(content: block.text).uiImage)
        #expect(rendered.size.width <= 32 && rendered.size.height > 0)
    }

    @Test("MFMのリンク境界を保ち、URL全体からKitchenを除外する", arguments: [
        ("https://example.com/a;b/:kitchen_1f431_1f600:/photo", "https://example.com/a"),
        ("https://example.com/O'Reilly/:kitchen_1f431_1f600:/photo", "https://example.com/O"),
        ("https://example.com/a*b/:kitchen_1f431_1f600:/photo", "https://example.com/a"),
        ("https://example.com/日本語/:kitchen_1f431_1f600:/photo", "https://example.com/")
    ])
    func fullURL(_ url: String, _ expected: String) {
        let document = MfmDocument(url)
        #expect(document.emojiCodes.isEmpty)
        #expect(document.nodes.first?.kind == .link)
        #expect(document.nodes.first?.argument == expected)
    }

    private func key(width: CGFloat = 320, dark: Bool = false, size: CGFloat = 17, revealed: Set<Int> = []) -> MfmRenderKey {
        MfmRenderKey(fontSize: size, width: width, dark: dark, emojis: [], mentions: ["you": .init(name: "you", isSelf: true)], channels: [:],
                     restrictedMentions: false, revealed: revealed, locale: "ja_JP", timeZone: "Asia/Tokyo")
    }
    private func kinds(_ nodes: [MfmNode]) -> [MfmNode.Kind] { nodes.flatMap { [$0.kind] + kinds($0.children) } }

    @Test("連合先の本文ではユーザー名の後の句点をリンクから外す")
    func federatedMentionPunctuation() throws {
        var options = key()
        options.remoteHost = "social.example"
        let state = MfmNativeState(content: "@bob.")
        let block = try #require(state.prepare(key: options, images: [:]).first)
        #expect(block.accessibilityLabel == "@bob.")
        #expect(block.imageLinks.map(\.label) == ["@bob"])
        #expect(block.imageLinks.first?.url.absoluteString == "https://social.example/@bob")
    }

    @Test("見出し・装飾・数式・コード・引用・関数をSwiftで解析する")
    func syntax() {
        let document = MfmDocument("# 見出し\n**太字** <i>斜体</i> ~~取消~~\n$[ruby 漢字 かんじ] $[spin.speed=2s 回転]\n\\(x^2\\)\n```swift\nlet x = 1\n```\n> 引用\n<center>中央</center>")
        let all = Set(kinds(document.nodes))
        #expect(all.isSuperset(of: [.heading, .bold, .italic, .strike, .function, .math, .codeBlock, .quote, .center]))
        #expect(document.animated)
        #expect(document.nodes.first?.children.first?.value == "見出し")
    }

    @Test("日本語・絵文字・エスケープ・壊れた構文を失わない", arguments: [
        "😀日本語\n通常の本文", "閉じない $[spin 本文", "<script>alert(1)</script>",
        "[危険](javascript:alert(1))", "`閉じないコード", "***", "_単語の途中"
    ])
    func literal(_ source: String) {
        let document = MfmDocument(source)
        #expect(!document.nodes.isEmpty)
        #expect(!document.nodes.map(\.plainText).joined().isEmpty)
        let state = MfmNativeState(content: source)
        #expect(!state.prepare(key: key(), images: [:]).isEmpty)
    }

    @Test("テーマ・文字サイズ・画像・ぼかし解除の変更時だけ描画用データを更新する")
    func invalidation() throws {
        let state = MfmNativeState(content: "$[blur **:草:**]")
        let image = UIGraphicsImageRenderer(size: CGSize(width: 24, height: 24)).image { context in
            UIColor.systemGreen.setFill(); context.fill(CGRect(x: 0, y: 0, width: 24, height: 24))
        }
        var value = key()
        _ = state.prepare(key: value, images: [:])
        _ = state.prepare(key: value, images: [:])
        #expect(state.preparationCount == 1)
        value = key(dark: true, size: 24)
        _ = state.prepare(key: value, images: [:])
        #expect(state.preparationCount == 2)
        let imageKey = MfmRenderKey(fontSize: value.fontSize, width: value.width, dark: true,
                                    emojis: [.init(code: ":草:", image: ObjectIdentifier(image))], mentions: value.mentions,
                                    channels: value.channels, restrictedMentions: false, revealed: [], locale: value.locale, timeZone: value.timeZone)
        _ = state.prepare(key: imageKey, images: [":草:": image])
        _ = state.prepare(key: imageKey, images: [":草:": image])
        #expect(state.preparationCount == 3)
        let blur = try #require(state.document.nodes.first)
        state.revealed.insert(blur.id)
        let row = MessageRenderState()
        let retained = row.mfm(content: state.document.source)
        retained.revealed.insert(blur.id)
        row.cancelLoads()
        #expect(row.mfm(content: state.document.source).revealed == [blur.id])
    }

    @Test("同じ本文・幅・画像では解析と描画用データを再作成しない")
    func preparedCache() {
        let cache = MessageRenderCache()
        let ids = (0..<40).map(String.init)
        let state = cache.state(for: "15").mfm(content: "**本文** \\(x^2\\)")
        _ = state.prepare(key: key(), images: [:])
        cache.retain(visibleIDs: ["15", "16"], orderedIDs: ids)
        cache.retain(visibleIDs: ["16", "17"], orderedIDs: ids)
        let returned = cache.state(for: "15").mfm(content: state.document.source)
        _ = returned.prepare(key: key(), images: [:])
        #expect(returned === state)
        #expect(returned.preparationCount == 1)
        _ = returned.prepare(key: key(width: 240), images: [:])
        #expect(returned.preparationCount == 2)
        #expect(cache.state(for: "15").mfm(content: "編集後の本文") !== state)
    }

    @Test("保持範囲の外へ出たMFM状態を解放する")
    func eviction() {
        let cache = MessageRenderCache()
        weak var old: MfmNativeState?
        do { let value = cache.state(for: "0").mfm(content: "**古い本文**"); old = value }
        #expect(old != nil)
        cache.retain(visibleIDs: ["20"], orderedIDs: (0..<40).map(String.init))
        #expect(old == nil)
    }

    @Test("画像ストアの退避中も直近の画像を保持し、URLとアカウントの変更で破棄する")
    func retainedImagesAndAccounts() throws {
        let row = MessageRenderState()
        let content = "**:草:**"
        let state = row.mfm(content: content, scope: "account-a")
        let image = UIGraphicsImageRenderer(size: CGSize(width: 24, height: 24)).image { _ in }
        let url = try #require(URL(string: "https://example.com/stamp.png"))
        #expect(state.retainImages(urls: [":草:": url], available: [":草:": image])[":草:"] === image)
        #expect(state.retainImages(urls: [":草:": url], available: [:])[":草:"] === image)
        let changed = try #require(URL(string: "https://example.com/updated.png"))
        #expect(state.retainImages(urls: [":草:": changed], available: [:]).isEmpty)
        state.revealed.insert(0)
        let other = row.mfm(content: content, scope: "account-b")
        #expect(other !== state && other.revealed.isEmpty)
        #expect(other.retainImages(urls: [":草:": url], available: [:]).isEmpty)
    }

    @Test("数式・ルビの同じ画像を共有し、投稿全体の実ピクセル予算を超えない")
    func imageBudget() {
        let repeated = MfmNativeState(content: "$[x4 " + String(repeating: "\\(x\\) $[ruby 漢字 かんじ] ", count: 500) + "]")
        _ = repeated.prepare(key: key(), images: [:])
        #expect(repeated.rasterImageCount == 2)
        #expect(repeated.rasterPixels <= 524_288)
        let distinct = MfmNativeState(content: (0..<150).map { "\\(x_{\($0)}\\) $[ruby 漢字 かんじ\($0)]" }.joined(separator: " "))
        _ = distinct.prepare(key: key(), images: [:])
        #expect(distinct.rasterImageCount <= 64 && distinct.rasterPixels <= 524_288)
        let tall = MfmNativeState(content: "$[x4 \\[\\begin{matrix}" + Array(repeating: "11111", count: 30).joined(separator: "\\\\") + "\\end{matrix}\\]]")
        _ = tall.prepare(key: key(), images: [:])
        #expect(tall.rasterPixels <= 524_288)
    }

    @Test("解除前のぼかしを読み上げラベルと操作名に含めない")
    func hiddenBlurAccessibility() throws {
        let state = MfmNativeState(content: "前 $[blur **結末** :smile: $[ruby 漢字 かんじ]] 後")
        let hidden = try #require(state.prepare(key: key(), images: [:]).first)
        #expect(hidden.accessibilityLabel == "前 ぼかしあり 後")
        #expect(hidden.imageLinks.map(\.label) == ["ぼかしを解除"])
        let blur = try #require(state.document.nodes.first { $0.kind == .function })
        let revealed = try #require(state.prepare(key: key(revealed: [blur.id]), images: [:]).first)
        #expect(revealed.accessibilityLabel.contains("結末"))
        let ruby = MfmNativeState(content: "$[ruby $[blur 結末] けつまつ]")
        #expect(try #require(ruby.prepare(key: key(), images: [:]).first).accessibilityLabel == "ぼかしあり（けつまつ）")
    }

    @Test("同じ接続先のチャンネルリンクだけをアプリ内で開く")
    func routing() throws {
        let channel = "11111111-1111-4111-8111-111111111111"
        let message = "22222222-2222-4222-8222-222222222222"
        let url = try #require(URL(string: "https://zli.chat/channels/\(channel)?thread=\(message)"))
        let target = try #require(MessageLink.target(url, serverURL: "https://zli.chat:443"))
        #expect(target.channelID == channel && target.threadID == message && target.messageID == nil)
        #expect(MessageLink.target(url, serverURL: "https://other.invalid") == nil)
    }

    @Test("深い入れ子・閉じない構文・長文でも解析量を制限する")
    func boundedParsing() {
        let deep = String(repeating: "$[spin ", count: 100) + "本文" + String(repeating: "]", count: 100)
        #expect(!MfmDocument(deep).nodes.isEmpty)
        #expect(!MfmDocument(String(repeating: "$[spin ** [", count: 3_000)).nodes.isEmpty)
        #expect(!MfmDocument(String(repeating: ">", count: 40_000)).nodes.isEmpty)
        let unclosed = String(repeating: "[", count: 1_990)
        let quotes = String(repeating: "> " + unclosed + "\n\n", count: 20) + "**後続**"
        let nodes = MfmDocument(quotes).nodes
        #expect(nodes.first?.kind == .quote)
        #expect(nodes.first?.plainText == unclosed)
        // 引用の解析で予算を使い切ったら、後続の装飾も文字列のまま残る。
        #expect(nodes.last?.kind == .text)
        #expect(nodes.last?.plainText.hasSuffix("**後続**") == true)
        let text = String(repeating: "😀日本語\n", count: 6_000)
        #expect(MfmDocument(text).nodes.map(\.plainText).joined() == text)
    }

    private func codeTokens(_ source: String, _ language: String) -> [String] {
        let ns = source as NSString
        return (MfmCodeSyntax.tokens(in: source, language: language) ?? []).map { "\($0.kind):\(ns.substring(with: $0.range))" }
    }

    @Test("長い空白・英数字の入力でも見出しと色分けは線形時間で終わる")
    func linearTimeOnLongInput() {
        let spaces = String(repeating: " ", count: 100_000)
        let word = String(repeating: "a", count: 100_000)
        // 入力ごとに時間を測り、どの入力も 100k 文字で数秒以内に終わることを確認する（二乗時間なら桁違いに遅くなる）。
        let cases: [(String, () -> Void)] = [
            ("heading spaces", { _ = MfmDocument("# 見出し" + spaces).nodes }),
            ("heading closing", { _ = MfmDocument("# 見出し" + spaces + "#" + spaces).nodes }),
            ("xml tag", { _ = self.codeTokens("<a " + word + ">", "xml") }),
            ("xml word", { _ = self.codeTokens(word, "xml") }),
            ("yaml spaces", { _ = self.codeTokens(spaces, "yaml") }),
            ("yaml hyphens", { _ = self.codeTokens(String(repeating: "-", count: 100_000), "yaml") }),
            ("yaml spaces+word", { _ = self.codeTokens(spaces + word, "yaml") }),
            ("yaml quotes", { _ = self.codeTokens(String(repeating: "\"a\" ", count: 25_000), "yaml") }),
            ("markdown word", { _ = self.codeTokens(word, "markdown") }),
            ("markdown spaces", { _ = self.codeTokens(spaces, "markdown") }),
            ("markdown [", { _ = self.codeTokens(String(repeating: "[", count: 100_000), "markdown") }),
            ("markdown [a", { _ = self.codeTokens(String(repeating: ".a", count: 30_000), "markdown") }),
            ("markdown [a](", { _ = self.codeTokens(String(repeating: "[a](", count: 25_000), "markdown") }),
            ("css .word", { _ = self.codeTokens("." + word, "css") }),
            ("css .a", { _ = self.codeTokens(String(repeating: ".a", count: 30_000), "css") }),
            ("css prop", { _ = self.codeTokens(word, "css") }),
            ("markdown [a]((", { _ = self.codeTokens(String(repeating: "[a]((", count: 20_000), "markdown") }),
            ("yaml ''", { _ = self.codeTokens(String(repeating: "'", count: 100_000), "yaml") }),
            ("block comment /*", { _ = self.codeTokens(String(repeating: "/*", count: 50_000), "swift") }),
            ("block comment \"/* \"", {
                let source = String(repeating: "/* ", count: 50_000)
                let tokens = MfmCodeSyntax.tokens(in: source, language: "swift") ?? []
                #expect(tokens.count == 1 && tokens[0].kind == .comment && tokens[0].range.length == (source as NSString).length)
            }),
            ("block comment /* word", { _ = self.codeTokens("/* " + String(repeating: "a ", count: 50_000), "css") }),
            ("html <!--", { _ = self.codeTokens(String(repeating: "<!--", count: 25_000), "html") }),
            ("python \"\"\"", { _ = self.codeTokens(String(repeating: "\"\"\"a", count: 25_000), "python") }),
            ("lua --[[", { _ = self.codeTokens(String(repeating: "--[[", count: 25_000), "lua") }),
            ("ruby =begin", { _ = self.codeTokens(String(repeating: "=begin\n", count: 15_000), "ruby") }),
            ("scss #a", { _ = self.codeTokens(String(repeating: "#a ", count: 33_000), "scss") }),
        ]
        for (label, body) in cases {
            let elapsed = ContinuousClock().measure(body)
            #expect(elapsed < .seconds(5), "\(label)")
        }
    }
}
