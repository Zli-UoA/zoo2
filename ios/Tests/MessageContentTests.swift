import Foundation
import SwiftUI
import Testing
@testable import Zoo

@MainActor @Suite("画面外のメッセージ保持")
struct MessageRenderCacheTests {
    @Test("表示範囲の上下10件を同じ状態のまま保持し、それより遠い行を解放する")
    func tenNeighbors() {
        let cache = MessageRenderCache()
        let ids = (0..<40).map(String.init)
        let original = Dictionary(uniqueKeysWithValues: ids.map { ($0, cache.state(for: $0)) })
        cache.retain(visibleIDs: ["15", "16", "17"], orderedIDs: ids)
        #expect(Set(cache.states.keys) == Set(ids[5...27]))
        for id in ids[5...27] { #expect(cache.state(for: id) === original[id]) }
        #expect(cache.state(for: "4") !== original["4"])
        cache.retain(visibleIDs: ["16", "17", "18"], orderedIDs: ids)
        #expect(Set(cache.states.keys) == Set(ids[6...27]))
        #expect(cache.state(for: "17") === original["17"])
    }

    @Test("先頭・末尾で存在しない隣接行を作らない", arguments: [0, 24])
    func ends(_ index: Int) {
        let cache = MessageRenderCache()
        let ids = (0..<25).map(String.init)
        for id in ids { _ = cache.state(for: id) }
        cache.retain(visibleIDs: [ids[index]], orderedIDs: ids)
        let expected = index == 0 ? ids[0...10] : ids[14...24]
        #expect(Set(cache.states.keys) == Set(expected))
    }

    @Test("一時的な空の可視範囲では状態を捨てず、削除されたメッセージは解放する")
    func emptyVisibilityAndDeletion() {
        let cache = MessageRenderCache()
        let original = cache.state(for: "message")
        cache.retain(visibleIDs: [], orderedIDs: ["message"])
        #expect(cache.state(for: "message") === original)
        cache.updateMessages([])
        #expect(cache.states.isEmpty)
    }

    @Test("添付の公開状態と画像を保持し、添付が変更・削除された場合だけ作り直す")
    func attachmentState() {
        let message = MessageRenderState()
        var attachment = MessageAttachment(id: "image", file_name: "画像.png", content_type: "image/png")
        let original = message.attachment(attachment)
        original.revealed = true
        #expect(message.attachment(attachment) === original)
        attachment.is_sensitive = true
        let sensitive = message.attachment(attachment)
        #expect(sensitive !== original)
        #expect(!sensitive.revealed)
        message.retainAttachments([])
        #expect(message.attachment(attachment) !== sensitive)
    }

    @Test("画像とPDFは再表示しても取得・描画し直さず、明示した再試行では更新する", arguments: [false, true])
    func reusesThumbnail(pdf: Bool) async throws {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        let attachment = MessageAttachment(id: pdf ? "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03" : "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa04",
                                           file_name: pdf ? "確認資料.pdf" : "縦長画像.png",
                                           content_type: pdf ? "application/pdf" : "image/png", is_sensitive: true)
        let state = AttachmentRenderState(attachment: attachment)
        await state.load(workspace: workspace, channelID: "11111111-1111-4111-8111-111111111111")
        // センシティブな画像もPDFも、表示操作までは本体を取得しない。
        #expect(state.pdfThumbnail == nil && state.image == nil && !state.revealed)
        state.revealed = true
        await state.load(workspace: workspace, channelID: "11111111-1111-4111-8111-111111111111")
        let original = try #require(pdf ? state.pdfThumbnail : state.image)
        #expect(max(original.size.width, original.size.height) <= 1200)
        state.cancelLoad()
        await state.load(workspace: workspace, channelID: "11111111-1111-4111-8111-111111111111")
        #expect((pdf ? state.pdfThumbnail : state.image) === original)
        state.retryLoading()
        await state.load(workspace: workspace, channelID: "11111111-1111-4111-8111-111111111111")
        let retried = try #require(pdf ? state.pdfThumbnail : state.image)
        #expect(retried !== original)
        #expect(state.error == nil)
    }

    @Test("キャンセル済みの行タスクは添付の通信を始めない")
    func cancelledCaller() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        harness.stub { _ in
            Issue.record("キャンセル済みの行から通信が開始されました")
            return (500, [:], Data())
        }
        let workspace = WorkspaceStore(client: harness.client, user: Person(id: "you", user_name: "you", display_name: "あなた"), recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        let attachment = AttachmentRenderState(attachment: MessageAttachment(id: "attachment", file_name: "資料.txt", content_type: "text/plain"))
        await Task { @MainActor in
            withUnsafeCurrentTask { $0?.cancel() }
            await attachment.load(workspace: workspace, channelID: "11111111-1111-4111-8111-111111111111")
        }.value
        #expect(attachment.url == nil && attachment.error == nil)
    }
}

@Suite("メッセージ本文のリンクとスタンプ")
struct MessageContentTests {
    @Test("URL内の短縮名を変換せず、隣接する日本語名・別名を画像にする")
    func inlineEmojiAndLink() throws {
        let image = try #require(URL(string: "https://example.org/stamp.png"))
        let link = try #require(URL(string: "https://example.org/:smile:/?name=:草:"))
        let parts = MessageContent.parse("前:草::kusa: \(link.absoluteString) 後") {
            [":草:", ":kusa:"].contains($0) ? image : nil
        }
        #expect(parts == [.text("前"), .emoji(":草:", image), .emoji(":kusa:", image), .text(" "),
                          .link(link.absoluteString, link), .text(" 後")])
    }
}

@MainActor
@Suite("本文とリアクションの画像解決")
struct MessageEmojiImageTests {
    @Test("不正・未配信のKitchenは元の本文表記を保つ", arguments: [
        ":kitchen_110000_1f431:", ":kitchen_1f600--fe0f_1f431:", ":kitchen_1f602_1f94d:"
    ])
    func unavailableKitchen(_ content: String) async {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        await workspace.loadKitchenEmojis(MfmDocument(content).emojiCodes)
        #expect(workspace.emojiImageURL(for: content, message: nil) == nil)
        #expect(workspace.emojiLabel(for: content, message: nil) == content)
        #expect(MessageContent.parse(content) { workspace.emojiImageURL(for: $0, message: nil) } == [.text(content)])
    }

    @Test("上限近い本文でも短縮名や画像の多さで描画が落ちない", arguments: [false, true])
    func denseContentRenders(custom: Bool) throws {
        let url = try #require(URL(string: "https://example.org/stamp.png"))
        let image = UIGraphicsImageRenderer(size: CGSize(width: 32, height: 32)).image { context in
            UIColor.systemPink.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 32, height: 32))
        }
        let parts = MessageContent.parse(String(repeating: ":smile:", count: 5_700)) { _ in custom ? url : nil }
        let content = MessageContentText.render(parts, images: custom ? [url: image] : [:], emojiHeight: 24)
            .font(.body).frame(width: 320, height: 600, alignment: .topLeading).clipped()
        let rendered = try #require(ImageRenderer(content: content).uiImage)
        #expect(rendered.size == CGSize(width: 320, height: 600))
    }
}
