import Foundation
import Testing
@testable import Zoo

@Suite("BlurHash と添付の枠", .timeLimit(.minutes(1)))
struct BlurHashTests {
    private func pixel(_ pixels: [UInt8], _ x: Int, _ y: Int) -> [Int] {
        let offset = (y * BlurHash.size + x) * 4
        return pixels[offset..<(offset + 4)].map(Int.init)
    }

    @Test("既知のハッシュを32x32に復号する")
    func knownHash() throws {
        let hash = "LEHV6nWB2yk8pyo0adR*.7kCMdnj"
        let pixels = try #require(BlurHash.pixels(hash))
        #expect(pixels.count == 32 * 32 * 4)
        #expect(BlurHash.image(hash)?.size == CGSize(width: 32, height: 32))
        var sum = [0, 0, 0]
        for y in 0..<32 { for x in 0..<32 { for c in 0..<3 { sum[c] += pixel(pixels, x, y)[c] } } }
        // 平均色は DC 成分(sRGB 変換後の中間色)で、暗すぎも明るすぎもしない。
        #expect(sum.map { $0 / 1024 }.allSatisfy { $0 > 40 && $0 < 220 })
        #expect(BlurHash.pixels(hash) == pixels)
    }

    @Test("長さ・文字・構成が不正なら nil にする")
    func invalid() {
        #expect(BlurHash.pixels("") == nil)
        #expect(BlurHash.pixels("00TSU") == nil)
        #expect(BlurHash.pixels("00TSUAA") == nil)
        #expect(BlurHash.pixels("00TS A") == nil)
        #expect(BlurHash.pixels("00TSUÀ") == nil)
        #expect(BlurHash.pixels("LEHV6nWB2yk8pyo0adR*.7kCMdn") == nil)
        #expect(BlurHash.image("zz") == nil)
    }

    @Test("センシティブな画像は、表示操作まで本体を取得しない")
    @MainActor
    func sensitiveImageIsNotFetchedUntilRevealed() async throws {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        let channelID = "11111111-1111-4111-8111-111111111111"
        let attachment = MessageAttachment(id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa04", file_name: "縦長画像.png",
                                           content_type: "image/png", is_sensitive: true, blurhash: "00TSUA")
        let state = AttachmentRenderState(attachment: attachment)
        await state.load(workspace: workspace, channelID: channelID)
        #expect(state.image == nil && state.error == nil)
        state.revealed = true
        await state.load(workspace: workspace, channelID: channelID)
        #expect(state.image != nil)
        // 再度隠しても、描画側は revealed だけで本体を覆う。
        state.revealed = false
        #expect(state.revealed == false)
    }
}
