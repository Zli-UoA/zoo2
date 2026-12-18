import Foundation
import Testing
@testable import Zoo

@Suite("スタンプの折り返し")
struct ReactionFlowLayoutTests {
    @Test("サイズを揃え、幅に収まる最後のスタンプまで同じ行に置く")
    func wrapsAtAvailableWidth() {
        let sizes = [CGSize(width: 44, height: 44), CGSize(width: 71, height: 44), CGSize(width: 44, height: 44)]
        let frames = ReactionFlowLayout.frames(for: sizes, maxWidth: 147)
        #expect(frames == [CGRect(x: 0, y: 0, width: 71, height: 44),
                           CGRect(x: 76, y: 0, width: 71, height: 44),
                           CGRect(x: 0, y: 49, width: 71, height: 44)])
    }
}

@Suite("Emoji Kitchen のスタンプ")
struct ReactionEmojiTests {
    @Test("作成したKitchenを本文用の短縮名に変換し、同じ組み合わせへ戻せる", arguments: [
        "kitchen:🐱_😀", "kitchen:01F600_1f431", "kitchen:😀_🐱"
    ])
    func createdShortcode(_ value: String) {
        let shortcode = ReactionEmoji.kitchenShortcode(value)
        #expect(shortcode == ":kitchen_1f431_1f600:")
        #expect(ReactionEmoji.kitchenReaction(from: shortcode) == ReactionEmoji.key(value))
    }

    @Test("読み込みに失敗したあとでも、新しいタスクで再試行して成功できる")
    @MainActor func catalogTaskRetriesAfterFailure() async throws {
        let failed = await ReactionEmoji.makeCatalogTask(resource: "missing-kitchen-catalog").value
        #expect(failed == nil)
        let retried = await ReactionEmoji.makeCatalogTask().value
        #expect(retried != nil)
    }

    @Test("不正なKitchen短縮名を解決しない", arguments: [
        ":kitchen_😀_🐱:", ":kitchen_1f600:", ":kitchen_1f600_1f431_extra:",
        ":kitchen_110000_1f431:", ":kitchen_d800_1f431:", ":kitchen_1f600--fe0f_1f431:",
        ":kitchen__1f431:", ":kitchen_1f600_1f431", "kitchen:1f600_1f431", ":smile:",
        ":kitchen_https://example.com_1f431:", ":kitchen_1F600_1f431:", ":kitchen_1f600_1f43G:",
        ":kitchen_1f600_1️⃣:", ":kitchen_１f600_1f431:", ":kitchen_1f600_1f431\u{301}:", ":kitchen_1\u{301}f600_1f431:", ":kitchen_" + String(repeating: "1", count: 256) + "_1f431:"
    ])
    func invalidBodyShortcode(_ value: String) {
        #expect(ReactionEmoji.kitchenReaction(from: value) == nil)
    }

    @Test("配信日・登録順・複数のコードポイントを反映した画像を選ぶ", arguments: [
        ("kitchen:🐱_😀", "20230301/u1f600/u1f600_u1f431.png"),
        ("kitchen:1f602_1f60d", "20201001/u1f602/u1f602_u1f60d.png"),
        ("kitchen:263a_2615", "20230301/u263a-ufe0f/u263a-ufe0f_u2615.png")
    ])
    @MainActor func publishedImage(_ value: String, _ path: String) async {
        let url = await ReactionEmoji.kitchenImageURL(value)
        #expect(url?.absoluteString == "https://www.gstatic.com/android/keyboard/emojikitchen/" + path)
        #expect(ReactionEmoji.cachedKitchenImageURL(value) == url)
    }
}
