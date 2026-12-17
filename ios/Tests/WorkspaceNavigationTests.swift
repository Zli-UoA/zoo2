import Foundation
import Synchronization
import Testing
@testable import Zoo

@MainActor
@Suite("一覧から前の会話へ戻る")
struct WorkspaceNavigationTests {
    @Test("共有QRは日本語を含むURLを誤り訂正Lの上限まで生成し、超過を区別する")
    func zapShareQRCapacity() throws {
        let server = try #require(URL(string: "https://example.com"))
        let id = UUID()
        let page = "index.html?title=" + String(repeating: "猫", count: 60)
        let href = try #require(ZapLink.shareURL(server: server, appID: id, page: page)).absoluteString
        #expect(href.utf8.count > 512)
        let image = try zapShareQR(href)
        #expect(image.width > 0)

        // 小文字だけのクエリで英数字モードへの圧縮を避ける。
        let prefix = "https://example.com/zap/\(id.uuidString.lowercased())?page=index.html?title="
        let maximum = prefix + String(repeating: "a", count: 2953 - prefix.utf8.count)
        #expect(maximum.utf8.count == 2953)
        _ = try zapShareQR(maximum)
        do {
            _ = try zapShareQR(maximum + "a")
            Issue.record("容量超過の共有QRを受け付けた")
        } catch let error as ZapError {
            #expect(error.code == "ZAP_PAYLOAD_LIMIT")
        }
    }

    @Test("ZAP 共有は元の本文を UTF-16 で検証し、超過分を切り捨てない")
    func zapShareLimits() {
        let href = "https://example.org/zap/app"
        for (timeline, limit) in [(false, 280), (true, 500)] {
            for unit in ["あ", "🐘", "e\u{301}"] {
                let text = String(repeating: unit, count: limit / unit.utf16.count)
                #expect(zapShareContent(.string(text), href: href, timeline: timeline) == text + "\n" + href)
                for suffix in ["a", " "] {
                    #expect(zapShareContent(.string(text + suffix), href: href, timeline: timeline) == nil)
                }
            }
            #expect(zapShareContent(.string("x\0"), href: href, timeline: timeline) == nil)
            #expect(zapShareContent(nil, href: href, timeline: timeline) == "\n" + href)
        }
        let body = JSONValue.string(String(repeating: "🐘", count: 250))
        let link = String(repeating: "a", count: 749)
        #expect(zapShareContent(body, href: link, timeline: true) != nil)
        #expect(zapShareContent(body, href: link + "a", timeline: true) == nil)
    }

    @Test("クリップボードは UTF-16 で 4096 単位までを切り詰めずに受け付ける")
    func zapClipboardLimit() {
        for text in [String(repeating: "a", count: 4096), String(repeating: "🐘", count: 2048)] {
            #expect(zapClipboardText(text) == text)
            #expect(zapClipboardText(text + "a") == nil)
        }
    }

    @Test("正準等価な ZAP キーを保存後も区別し、以前の辞書も読める")
    func zapStorageKeys() throws {
        let first = ZapStorageKey("\u{e9}")
        let second = ZapStorageKey("e\u{301}")
        var entries = try ZapStorageKey.restore(JSONEncoder().encode([first.value: JSONValue.bool(true)]))
        entries[second] = .bool(false)
        let saved = try ZapStorageKey.restore(JSONEncoder().encode(entries))
        #expect(saved[first] == .bool(true))
        #expect(saved[second] == .bool(false))
    }

    @Test("登録済みのクエリより後に発行された OAuth 応答を照合する")
    func zapLoginResponse() {
        let url = "https://example.org/?code=old&state=old&code=new&state=nonce"
        #expect(ZapLink.loginCode(url, state: "nonce") == "new")
        #expect(ZapLink.loginCode(url, state: "old") == nil)
        #expect(ZapLink.loginCode(url + "&code=", state: "nonce") == nil)
    }

    @Test("先頭がドットの同梱ファイルでも拡張子を照合する")
    func zapAssetExtension() {
        #expect(ZapLink.assetExtension("pages/.html") == "html")
        #expect(ZapLink.assetExtension(".js") == "js")
        #expect(ZapLink.assetExtension("html") == "")
    }

    @Test("復元前に受け取った ZAP リンクは復元した API 接続先に照合する")
    func matchesPendingZapLinkToRestoredWorkspace() throws {
        let app = try #require(UUID(uuidString: "96f706ae-daa2-41b9-b35d-14eaf3c8c340"))
        let target = try #require(URL(string: "https://api.zoo.test:8443/zap/\(app)?page=probe.html"))
        var launch = URLComponents()
        launch.scheme = "zoo2-zap"
        launch.host = "open"
        launch.queryItems = [URLQueryItem(name: "url", value: target.absoluteString)]
        let incoming = try #require(launch.url)
        #expect(ZapLink.destination(incoming) == target)
        let otherWorkspace = try #require(URL(string: "https://web.zoo.test:8443"))
        #expect(ZapLink(incoming, server: otherWorkspace) == nil)
        let restoredWorkspace = try #require(URL(string: "https://api.zoo.test:8443"))
        let link = try #require(ZapLink(incoming, server: restoredWorkspace))
        #expect(link.appID == app)
        #expect(link.page == "probe.html")
    }

    @Test("ZAP 共有・起動時に同梱パスだけを正規化する")
    func normalizesBundledZapPages() throws {
        let files = ["probe.html": Data(), "style.css": Data()]
        let origin = try #require(URL(string: "zap-app://session"))
        let suffix = "?via=share&next=./a%20b#C + D%2B"
        for path in ["./probe.html", "/probe.html", "././probe.html", "probe.html"] {
            let page = try #require(ZapLink.canonicalPage(path + suffix, files: files))
            #expect(page == "probe.html" + suffix)
            let url = try #require(ZapLink.launchURL(path + suffix, origin: origin, files: files))
            #expect(url.absoluteString == "zap-app://session/probe.html?via=share&next=./a%20b#C%20+%20D%2B")
        }
        for path in ["//probe.html", "https://example.org/probe.html", "../probe.html",
                     "%2e/probe.html", "missing.html", "style.css", "probe.html/."] {
            #expect(ZapLink.canonicalPage(path, files: files) == nil)
        }
    }

    @Test("ZAP 共有リンクのプラス、空白、エンコード済み文字を区別する")
    func preservesZapPageThroughFormQueryDecoding() throws {
        let server = try #require(URL(string: "https://web.zoo.test"))
        let appID = UUID()
        for page in ["index.html#C++", "index.html#C + %2B", "index.html?q=a+b&literal=%20#C++"] {
            let url = try #require(ZapLink.shareURL(server: server, appID: appID, page: page))
            let query = try #require(url.query(percentEncoded: true))
            #expect(!query.contains("+"))
            let link = try #require(ZapLink(url, server: server))
            #expect(link.appID == appID)
            #expect(link.page == page)
        }
        let entry = try #require(ZapLink.shareURL(server: server, appID: appID, page: ""))
        #expect(entry.query() == nil)
    }

    @Test("同じ App の別の起動リンクは新しい表示要求として扱う")
    func differentiatesZapLaunchesForTheSameApp() throws {
        let server = try #require(URL(string: "https://api.zoo.test"))
        let path = "zap/96f706ae-daa2-41b9-b35d-14eaf3c8c340"
        let firstURL = try #require(URL(string: "\(server)/\(path)?page=index.html"))
        let preview = UUID()
        let nextURL = try #require(URL(string: "\(server)/\(path)?preview=\(preview)&page=probe.html"))
        let first = try #require(ZapLink(firstURL, server: server))
        let next = try #require(ZapLink(nextURL, server: server))
        #expect(first.id != next.id)
        #expect(first.appID == next.appID)
        #expect(next.preview == preview)
        #expect(next.page == "probe.html")
    }

    @Test("親投稿が未取得でもスレッドリンクで返信画面を開く", arguments: [false, true])
    func opensLinkedThread(withReply: Bool) async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let channelID = "11111111-1111-4111-8111-111111111111", parentID = "22222222-2222-4222-8222-222222222222", replyID = "44444444-4444-4444-8444-444444444444"
        let channel = Channel(id: channelID, channel_name: "一般", is_private: false, is_dm: false)
        let bytes = try JSONEncoder().encode(channel)
        harness.stub { request in
            #expect(request.url?.path == "/api/channels/\(channelID)")
            return (200, [:], bytes)
        }
        let workspace = WorkspaceStore(client: harness.client, user: Person(id: "33333333-3333-4333-8333-333333333333", user_name: "you", display_name: "あなた"), recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        #expect(await workspace.openMessage(channelID: channelID, messageID: withReply ? replyID : nil, threadID: parentID))
        #expect(workspace.channelPath == [.channel(channelID), .thread(channelID: channelID, parentID: parentID, focusComposer: false)])
        #expect(workspace.conversation(for: channel).focusedMessageID == (withReply ? replyID : nil))
    }

    @Test("メンバー取得中に会話を離れて戻っても要求を共有し、ログアウト後は反映しない", arguments: [false, true])
    func sharesMembersAcrossVisits(logout: Bool) async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let channelID = "11111111-1111-4111-8111-111111111111"
        let member = Person(id: "33333333-3333-4333-8333-333333333333", user_name: "member", display_name: "メンバー")
        let started = AsyncStream<Void>.makeStream(), release = AsyncStream<Void>.makeStream()
        let revisited = AsyncStream<Void>.makeStream()
        defer { started.continuation.finish(); release.continuation.finish(); revisited.continuation.finish() }
        let requests = Mutex(0)
        harness.stub { request in
            if request.url?.path == "/api/users/\(member.id)" { return (200, [:], try JSONEncoder().encode(member)) }
            #expect(request.url?.path == "/api/shapes/channel_users")
            #expect(URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.contains(URLQueryItem(name: "channel_id", value: channelID)) == true)
            requests.withLock { $0 += 1 }
            started.continuation.yield(())
            var iterator = release.stream.makeAsyncIterator()
            _ = await iterator.next()
            let events: [[String: Any]] = [
                ["key": "member", "value": ["channel_id": channelID, "user_id": member.id], "headers": ["operation": "insert"]],
                ["headers": ["control": "up-to-date"]]
            ]
            return (200, ["electric-handle": "members", "electric-offset": "1_0"], try JSONSerialization.data(withJSONObject: events))
        }
        let workspace = WorkspaceStore(client: harness.client, user: member, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        let first = Task {
            defer { started.continuation.finish() }
            await workspace.loadMembers(channelID: channelID)
        }
        defer { first.cancel() }
        var iterator = started.stream.makeAsyncIterator()
        try #require(await iterator.next() != nil)
        first.cancel()
        let second = Task {
            revisited.continuation.yield(())
            await workspace.loadMembers(channelID: channelID)
        }
        defer { second.cancel() }
        var revisit = revisited.stream.makeAsyncIterator()
        try #require(await revisit.next() != nil)
        if logout { workspace.shutdown() }
        release.continuation.finish()
        await first.value
        await second.value
        #expect(requests.withLock { $0 } == 1)
        #expect(workspace.channelMembers[channelID] == (logout ? nil : [member]))
        #expect(workspace.memberErrors[channelID] == nil)
    }

    @Test("権限失効を一覧・遷移・会話・入力画面へ即時反映し、別の会話は維持する",
          arguments: [false, true], [false, true])
    func revocationClearsVisibleChannel(directMessage: Bool, messageSheet: Bool) async throws {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        await workspace.refresh()
        var channel = try #require(workspace.channels.first { $0.canPost })
        channel.is_dm = directMessage
        let other = try #require(workspace.channels.first { $0.id != channel.id && $0.canPost })
        let otherStore = workspace.conversation(for: other)
        otherStore.drafts["root"] = "別の会話の下書き"
        workspace.addAndOpen(channel)
        let store = workspace.conversation(for: channel)
        store.drafts["root"] = "失効前の本文"
        await store.send()
        let message = try #require(store.messages.first)
        store.drafts["root"] = "失効前の下書き"
        await workspace.loadMembers(channelID: channel.id)
        try #require(workspace.channelMembers[channel.id]?.isEmpty == false)
        await workspace.setChannelPinned(channel, pinned: true)
        try #require(workspace.pinnedChannelIDs.contains(channel.id))
        workspace.channelPath = [.channel(channel.id), .thread(channelID: channel.id, parentID: message.id, focusComposer: false)]
        workspace.dmPath = [.channel(channel.id)]
        workspace.presentedSheet = messageSheet
            ? .messageActions(MessageActionSheet(store: store, message: message, parentID: nil, canOpenThread: true, wasComposing: true))
            : .channelDetails(channel)
        workspace.attachmentPickerTarget = AttachmentPickerTarget(store: store, parentID: nil)
        workspace.showingPhotos = true
        workspace.showingFiles = true
        workspace.composerFocusRequest = ComposerFocusRequest(channelID: channel.id, parentID: nil)
        workspace.revokeChannel(channel.id)
        #expect(!workspace.channels.contains { $0.id == channel.id })
        #expect(workspace.channels.contains { $0.id == other.id })
        #expect(workspace.channelPath.isEmpty && workspace.dmPath.isEmpty)
        #expect(workspace.resumableChannel == nil)
        #expect(!workspace.unread.contains(channel.id) && !workspace.joinedChannelIDs.contains(channel.id))
        #expect(!workspace.pinnedChannelIDs.contains(channel.id))
        #expect(workspace.channelMembers[channel.id] == nil)
        #expect(workspace.presentedSheet == nil && workspace.attachmentPickerTarget == nil)
        #expect(!workspace.showingPhotos && !workspace.showingFiles && workspace.composerFocusRequest == nil)
        #expect(!store.canPost && store.messages.isEmpty && store.drafts.isEmpty)
        #expect(otherStore.canPost && otherStore.drafts["root"] == "別の会話の下書き")
    }

    @Test("権限失効前のピン取得・保存応答で一覧を復活させない", arguments: [false, true])
    func ignoresPinsAfterRevocation(writing: Bool) async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let channel = Channel(id: "11111111-1111-4111-8111-111111111111", channel_name: "失効対象", is_private: true, is_dm: false)
        let workspace = WorkspaceStore(client: harness.client, user: Person(id: "you", user_name: "you", display_name: "あなた"), recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        workspace.addAndOpen(channel)
        harness.stub { _ in (200, [:], Data(#"{"pins":[],"version":1}"#.utf8)) }
        await workspace.loadPins()
        let started = AsyncStream<Void>.makeStream(), release = AsyncStream<Void>.makeStream()
        defer { started.continuation.finish(); release.continuation.finish() }
        harness.stub { _ in
            started.continuation.yield(())
            for await _ in release.stream { break }
            let body = #"{"pins":[{"channel_id":"11111111-1111-4111-8111-111111111111","position":0}],"version":2}"#
            return (200, [:], Data((writing ? "{\"data\":" + body + "}" : body).utf8))
        }
        let pending = Task {
            defer { started.continuation.finish() }
            if writing { await workspace.setChannelPinned(channel, pinned: true) }
            else { await workspace.loadPins() }
        }
        defer { pending.cancel() }
        var iterator = started.stream.makeAsyncIterator()
        try #require(await iterator.next() != nil)
        workspace.revokeChannel(channel.id)
        release.continuation.finish()
        await pending.value
        #expect(workspace.pinnedChannelIDs.isEmpty)
        #expect(!workspace.updatingPin && workspace.pinsError == nil && workspace.pinUpdateError == nil)
    }

    @Test("一覧へ戻った後は最後のチャンネルを開き、下書きとStoreを維持する")
    func reopensMostRecentChannel() async throws {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        await workspace.refresh()
        #expect(workspace.resumableChannel == nil)
        let channel = try #require(workspace.channels.first { $0.channel_name == "一般" })
        workspace.addAndOpen(channel)
        let store = workspace.conversation(for: channel)
        store.drafts["root"] = "保存した下書き"
        #expect(workspace.resumableChannel == nil)
        workspace.channelPath = []
        #expect(workspace.resumableChannel?.id == channel.id)
        workspace.selectedTab = .directMessages
        workspace.reopenLastChannel()
        #expect(workspace.channelPath.isEmpty)
        workspace.selectedTab = .channels
        workspace.reopenLastChannel()
        #expect(workspace.channelPath == [.channel(channel.id)])
        #expect(workspace.conversation(for: channel) === store)
        #expect(store.drafts["root"] == "保存した下書き")
        let next = try #require(workspace.channels.first { $0.channel_name == "開発" })
        workspace.channelPath = [.channel(next.id), .thread(channelID: next.id, parentID: "reply", focusComposer: false)]
        workspace.channelPath = []
        workspace.reopenLastChannel()
        #expect(workspace.channelPath == [.channel(next.id)])
    }

    @Test("未参加でも閲覧できる公開チャンネルを開き直せる")
    func reopensUnjoinedPublicChannel() {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        let channel = Channel(id: "11111111-1111-4111-8111-111111111111", channel_name: "公開", is_private: false, is_dm: false)
        workspace.addAndOpen(channel, joined: false)
        workspace.channelPath = []
        #expect(!workspace.joinedChannelIDs.contains(channel.id))
        workspace.reopenLastChannel()
        #expect(workspace.channelPath == [.channel(channel.id)])
    }

    @Test("アーカイブ・削除・API一覧からの除外・権限喪失・ログアウト後の会話は開かない", arguments: ["archive", "delete", "removed", "revoke", "logout"])
    func ignoresUnavailableChannel(reason: String) async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        harness.stub { request in
            switch request.url?.path {
            case "/api/shapes/users":
                return (200, ["electric-handle": "users", "electric-offset": "0_1"],
                        Data(#"[{"headers":{"control":"up-to-date"}}]"#.utf8))
            case "/api/channels", "/api/channel-read-states": return (200, [:], Data("[]".utf8))
            default: return (403, [:], Data())
            }
        }
        let workspace = WorkspaceStore(client: harness.client, user: Person(id: "you", user_name: "you", display_name: "あなた"), recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        var channel = Channel(id: "11111111-1111-4111-8111-111111111111", channel_name: "一般", is_private: false, is_dm: false)
        workspace.addAndOpen(channel)
        if reason == "archive" { channel.archive_at = "2026-11-20T00:00:00Z"; workspace.addAndOpen(channel) }
        if reason == "delete" { channel.deleted_at = "2026-11-20T00:00:00Z"; workspace.addAndOpen(channel) }
        if reason == "removed" { await workspace.refresh(); #expect(workspace.error == nil) }
        if reason == "revoke" { await workspace.conversation(for: channel).run() }
        if reason == "logout" { workspace.shutdown() }
        workspace.channelPath = []
        workspace.reopenLastChannel()
        #expect(workspace.resumableChannel == nil)
        #expect(workspace.channelPath.isEmpty)
    }
}
