import Foundation
import Testing
@testable import Zoo

@Suite("BlurHash と添付の枠", .timeLimit(.minutes(1)))
struct BlurHashTests {
    private func pixel(_ pixels: [UInt8], _ x: Int, _ y: Int) -> [Int] {
        let offset = (y * BlurHash.size + x) * 4
        return pixels[offset..<(offset + 4)].map(Int.init)
    }

    @Test("DC成分だけのハッシュは単色になる")
    func solidColor() throws {
        let white = try #require(BlurHash.pixels("00TSUA"))
        #expect(white.count == 32 * 32 * 4)
        #expect(pixel(white, 0, 0) == [255, 255, 255, 255])
        #expect(pixel(white, 31, 31) == [255, 255, 255, 255])
        #expect(pixel(try #require(BlurHash.pixels("00TI:j")), 5, 7) == [255, 0, 0, 255])
        #expect(pixel(try #require(BlurHash.pixels("000000")), 5, 7) == [0, 0, 0, 255])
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

    @Test("166文字を超える値は描画しない")
    func tooLong() {
        #expect(BlurHash.pixels("|" + String(repeating: "0", count: 165)) != nil)
        #expect(BlurHash.pixels("|" + String(repeating: "0", count: 166)) == nil)
    }

    @Test("添付の blurhash を読み、無い・不正な型は無視する")
    func decoding() throws {
        func decode(_ json: String) throws -> MessageAttachment {
            try JSONDecoder().decode(MessageAttachment.self, from: Data(json.utf8))
        }
        let base = #""id":"a","file_name":"a.png","content_type":"image/png""#
        #expect(try decode("{\(base),\"blurhash\":\"00TSUA\"}").blurhash == "00TSUA")
        #expect(try decode("{\(base)}").blurhash == nil)
        #expect(try decode("{\(base),\"blurhash\":null}").blurhash == nil)
        #expect(try decode("{\(base),\"blurhash\":3}").blurhash == nil)
    }

    @Test("枠の比率は 0.1〜10 に収め、寸法が無ければ 4/3", arguments: [
        (1600, 1200, 4.0 / 3.0), (200, 100, 2.0), (1, 1000, 0.1), (1000, 1, 10.0), (100_000, 1, 10.0),
        (0, 100, 4.0 / 3.0), (100, 0, 4.0 / 3.0), (-5, 100, 4.0 / 3.0)
    ] as [(Int, Int, Double)])
    func aspectRatio(width: Int, height: Int, expected: Double) {
        #expect(MessageAttachment.boundedAspectRatio(width: width, height: height) == expected)
        let attachment = MessageAttachment(id: "a", file_name: "a.png", content_type: "image/png", width: width, height: height)
        #expect(attachment.placeholderAspectRatio == expected)
    }

    @Test("寸法が片方でも欠ければ 4/3")
    func missingDimensions() {
        #expect(MessageAttachment.boundedAspectRatio(width: nil, height: nil) == 4.0 / 3.0)
        #expect(MessageAttachment.boundedAspectRatio(width: 10, height: nil) == 4.0 / 3.0)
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

    @Test("センシティブでない画像は従来どおり取得する")
    @MainActor
    func ordinaryImageIsFetched() async throws {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        let state = AttachmentRenderState(attachment: MessageAttachment(
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa04", file_name: "縦長画像.png", content_type: "image/png"))
        await state.load(workspace: workspace, channelID: "11111111-1111-4111-8111-111111111111")
        #expect(state.image != nil)
    }

    @Test("枠は幅と比率から高さを求め、最低80ptを確保する", arguments: [
        (320.0, 10.0, 80.0), (320.0, 4.0, 80.0), (336.0, 4.0, 84.0), (240.0, 1.0, 240.0), (24.0, 0.1, 240.0)
    ] as [(Double, Double, Double)])
    func placeholderHeight(width: Double, ratio: Double, expected: Double) {
        let height = Double(PlaceholderFrameLayout.height(width: CGFloat(width), ratio: ratio, minHeight: 80))
        #expect(height == expected)
    }

    @Test("表示操作の直後は、画像の取得前でも隠し直せる状態になる")
    @MainActor
    func revealedBeforeImageArrives() {
        let state = AttachmentRenderState(attachment: MessageAttachment(
            id: "a", file_name: "a.png", content_type: "image/png", is_sensitive: true, blurhash: "00TSUA"))
        state.revealed = true
        #expect(state.revealed && state.image == nil)
        state.revealed = false
        #expect(!state.revealed)
    }
}
