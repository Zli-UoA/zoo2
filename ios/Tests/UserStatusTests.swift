import Foundation
import Testing
@testable import Zoo

@MainActor
@Suite("ステータス", .timeLimit(.minutes(1)))
struct UserStatusTests {
    private static let expiry = Date(timeIntervalSince1970: 1_798_341_300) // 2026-12-27T03:15:00Z

    private func person(_ json: String) throws -> Person {
        try JSONDecoder().decode(Person.self, from: Data(json.utf8))
    }

    @Test("Electric の行から、時だけの時差の期限を含めて読む")
    func decodesElectricRow() throws {
        let row = try person(#"{"id":"u1","user_name":"sakura","display_name":"さくら","is_bot":"f","status_text":"昼休み","status_emoji":"🍱","status_expires_at":"2026-12-27 03:15:00+00"}"#)
        #expect(row.status_text == "昼休み")
        #expect(row.status_emoji == "🍱")
        #expect(row.statusExpiresAt == Self.expiry)
        let precise = try person(#"{"id":"u1","user_name":"sakura","display_name":"さくら","is_bot":"f","status_text":"","status_emoji":":sakura:","status_expires_at":"2026-12-27 03:15:00.123456+00"}"#)
        let date = try #require(precise.statusExpiresAt)
        #expect(abs(date.timeIntervalSince(Self.expiry) - 0.123456) < 0.001)
    }

    @Test("REST の応答や、ステータスの列がない保存済みの名簿も読める")
    func decodesRestAndLegacyRows() throws {
        let rest = try person(#"{"id":"u1","user_name":"sakura","display_name":"さくら","is_bot":false,"status_text":"在宅","status_emoji":":@zoo:","status_expires_at":"2026-12-27T12:15:00+09:00"}"#)
        #expect(rest.statusExpiresAt == Self.expiry)
        #expect(rest.status_emoji == ":@zoo:")
        let legacy = try person(#"{"id":"u1","user_name":"sakura","display_name":"さくら","is_bot":false}"#)
        #expect(legacy.status_text.isEmpty && legacy.status_emoji.isEmpty && legacy.status_expires_at == nil)
        #expect(legacy.status(at: .now) == nil)
        // 読めない型のステータスでも、名簿の行は失わない。
        let broken = try person(#"{"id":"u1","user_name":"sakura","display_name":"さくら","is_bot":false,"status_text":1,"status_expires_at":null}"#)
        #expect(broken.status_text.isEmpty)
    }

    @Test("期限を過ぎたステータスは、サーバーが消す前でも表示しない")
    func hidesExpiredStatus() {
        let row = Person(id: "u1", user_name: "sakura", display_name: "さくら",
                         status_text: "昼休み", status_emoji: "🍱", status_expires_at: "2026-12-27 03:15:00+00")
        #expect(row.status(at: Self.expiry.addingTimeInterval(-1)) == UserStatus(emoji: "🍱", text: "昼休み", expiresAt: Self.expiry))
        #expect(row.status(at: Self.expiry) == nil)
        #expect(row.status(at: Self.expiry.addingTimeInterval(60)) == nil)
        var forever = row
        forever.status_expires_at = nil
        #expect(forever.status(at: .distantFuture)?.text == "昼休み")
        var unreadable = row
        unreadable.status_expires_at = "不明"
        #expect(unreadable.status(at: .distantPast) == nil)
        var empty = forever
        empty.status_text = ""
        empty.status_emoji = ""
        #expect(empty.status(at: .now) == nil)
    }

    @Test("保存は 3 つの値をそろえて送り、保存後のプロフィールから値を読む")
    func savesStatus() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        harness.stub { request in
            #expect(request.url?.path == "/api/users/me/profile")
            #expect(request.httpMethod == "PATCH")
            let payload = try JSONDecoder().decode([String: JSONValue].self, from: StubProtocol.body(request))
            #expect(payload == ["status_text": .string("昼休み"), "status_emoji": .string(":sakura:"),
                                "status_expires_at": .string("2026-12-27T03:15:00Z")])
            let body = #"{"id":"u1","display_name":"","status_text":"昼休み","status_emoji":":sakura:","status_expires_at":"2026-12-27T03:15:00+00:00","fields":{},"presence":"active"}"#
            return (200, [:], Data(body.utf8))
        }
        let saved = try await harness.client.updateStatus(UserStatus(emoji: ":sakura:", text: "昼休み", expiresAt: Self.expiry))
        #expect(saved == UserStatus(emoji: ":sakura:", text: "昼休み", expiresAt: Self.expiry))
    }

    @Test("解除は空文字と null を送る")
    func clearsStatus() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        harness.stub { request in
            let payload = try JSONDecoder().decode([String: JSONValue].self, from: StubProtocol.body(request))
            #expect(payload == ["status_text": .string(""), "status_emoji": .string(""), "status_expires_at": .null])
            return (200, [:], Data(#"{"id":"u1","status_text":"","status_emoji":"","status_expires_at":null}"#.utf8))
        }
        #expect(try await harness.client.updateStatus(.empty) == .empty)
    }

    @Test("過去の期限で拒否されたら、エラーとして返す")
    func rejectsPastExpiry() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        harness.stub { _ in (400, [:], Data(#"{"error":"Status expiry must be in the future"}"#.utf8)) }
        // 編集画面は、この拒否のときだけ期限の選び直しを案内する。
        do {
            _ = try await harness.client.updateStatus(UserStatus(emoji: "", text: "古い", expiresAt: Date(timeIntervalSince1970: 0)))
            Issue.record("過去の期限の保存が成功しました")
        } catch {
            #expect(UserStatus.isPastExpiryRejection(error))
        }
        #expect(!UserStatus.isPastExpiryRejection(ZooError.rejected(400, "Status text is too long")))
        #expect(!UserStatus.isPastExpiryRejection(ZooError.rejected(500, "")))
    }

    @Test("本文と絵文字は 100 Unicode スカラーまでで、NUL を含めない")
    func validatesLength() {
        #expect(UserStatus.isValid(text: String(repeating: "あ", count: 100), emoji: "🍱"))
        #expect(!UserStatus.isValid(text: String(repeating: "あ", count: 101), emoji: ""))
        #expect(!UserStatus.isValid(text: "a\0b", emoji: ""))
        #expect(!UserStatus.isValid(text: "", emoji: String(repeating: "a", count: 101)))
    }

    @Test("解除期限の選択肢から日時を求める")
    func expiryChoices() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "Asia/Tokyo"))
        let now = Self.expiry // 東京では 12:15
        let custom = now.addingTimeInterval(86_400)
        #expect(UserStatusExpiry.minutes30.date(now: now, current: nil, custom: custom, calendar: calendar) == now.addingTimeInterval(1800))
        #expect(UserStatusExpiry.hour1.date(now: now, current: nil, custom: custom, calendar: calendar) == now.addingTimeInterval(3600))
        // 東京の 12 月 28 日 0 時。
        #expect(UserStatusExpiry.endOfDay.date(now: now, current: nil, custom: custom, calendar: calendar) == Date(timeIntervalSince1970: 1_798_383_600))
        #expect(UserStatusExpiry.keep.date(now: now, current: Self.expiry, custom: custom, calendar: calendar) == Self.expiry)
        #expect(UserStatusExpiry.custom.date(now: now, current: nil, custom: custom, calendar: calendar) == custom)
        #expect(UserStatusExpiry.never.date(now: now, current: Self.expiry, custom: custom, calendar: calendar) == nil)
    }

    @Test("保存したステータスは、名簿の同期を待たずに本人の行へ反映する")
    func appliesOwnStatus() {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        let status = UserStatus(emoji: "🎧", text: "集中", expiresAt: Date(timeIntervalSince1970: 4_000_000_000))
        workspace.applyOwnStatus(status)
        #expect(workspace.selfPerson.status(at: .now) == status)
        workspace.applyOwnStatus(.empty)
        #expect(workspace.selfPerson.status(at: .now) == nil)
    }

    @Test("保存した値は、保存前の行の同期では消えず、新しい行が届くと置き換わる")
    func ownStatusSurvivesStaleSync() async throws {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        let initial = client.previewStatus.text
        await workspace.refresh()
        for _ in 0..<100 where workspace.selfPerson.status_text != initial { try await Task.sleep(for: .milliseconds(20)) }
        #expect(workspace.selfPerson.status_text == initial)
        let saved = UserStatus(emoji: "🍜", text: "外出", expiresAt: nil)
        workspace.applyOwnStatus(saved)
        // サーバーの名簿は、まだ保存前の行を返す。
        await workspace.refresh()
        try await Task.sleep(for: .milliseconds(300))
        #expect(workspace.selfPerson.status(at: .now) == saved)
        // 別の端末での変更など、保存前と違う行が届いたら、そちらを使う。
        client.previewStatus = UserStatus(emoji: "🏠", text: "帰宅", expiresAt: nil)
        await workspace.refresh()
        for _ in 0..<100 where workspace.selfPerson.status_text != "帰宅" { try await Task.sleep(for: .milliseconds(20)) }
        #expect(workspace.selfPerson.status(at: .now) == UserStatus(emoji: "🏠", text: "帰宅", expiresAt: nil))
    }

    @Test("未設定から保存した無期限のステータスは、保存後の行が届いた後に別の端末で解除されると、解除を表示する")
    func ownStatusFollowsLaterClear() async throws {
        let client = PreviewChatClient()
        client.previewStatus = .empty
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        let id = client.currentUser.id
        await workspace.refresh()
        for _ in 0..<100 where workspace.people[id] == nil { try await Task.sleep(for: .milliseconds(20)) }
        #expect(workspace.selfPerson.status(at: .now) == nil)
        let saved = UserStatus(emoji: "🍜", text: "外出", expiresAt: nil)
        _ = try await client.updateStatus(saved)
        workspace.applyOwnStatus(saved)
        // 保存後の行（重ねた値と同じ）が届く。
        await workspace.refresh()
        try await Task.sleep(for: .milliseconds(300))
        #expect(workspace.selfPerson.status(at: .now) == saved)
        // 別の端末で解除する。
        client.previewStatus = .empty
        await workspace.refresh()
        for _ in 0..<100 where workspace.selfPerson.status(at: .now) != nil { try await Task.sleep(for: .milliseconds(20)) }
        #expect(workspace.selfPerson.status(at: .now) == nil)
    }

    @Test("保存後の行が届いた後に解除したら、解除前の行の同期で巻き戻さない")
    func ownClearSurvivesStaleSync() async throws {
        let client = PreviewChatClient()
        client.previewStatus = .empty
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        let id = client.currentUser.id
        await workspace.refresh()
        for _ in 0..<100 where workspace.people[id] == nil { try await Task.sleep(for: .milliseconds(20)) }
        let saved = UserStatus(emoji: "🍜", text: "外出", expiresAt: nil)
        _ = try await client.updateStatus(saved)
        workspace.applyOwnStatus(saved)
        await workspace.refresh()
        try await Task.sleep(for: .milliseconds(300))
        // 解除を保存したが、サーバーの名簿はまだ解除前の行を返す。
        workspace.applyOwnStatus(.empty)
        await workspace.refresh()
        try await Task.sleep(for: .milliseconds(300))
        #expect(workspace.selfPerson.status(at: .now) == nil)
        // 解除後の行が届いた後に別の端末で設定したら、そちらを表示する。
        client.previewStatus = .empty
        await workspace.refresh()
        try await Task.sleep(for: .milliseconds(300))
        let other = UserStatus(emoji: "🏠", text: "帰宅", expiresAt: nil)
        client.previewStatus = other
        await workspace.refresh()
        for _ in 0..<100 where workspace.selfPerson.status_text != "帰宅" { try await Task.sleep(for: .milliseconds(20)) }
        #expect(workspace.selfPerson.status(at: .now) == other)
    }

    @Test("続けて保存したとき、先の保存が届いても後の保存を残し、最後の保存か別の端末の変更が届いたら捨てる")
    func overlaySettlesConsecutiveSaves() {
        func status(_ text: String) -> UserStatus { UserStatus(emoji: "", text: text, expiresAt: nil) }
        func row(_ text: String) -> UserStatusRow {
            UserStatusRow(Person(id: "u1", user_name: "sakura", display_name: "さくら", status_text: text))
        }
        var overlay = OwnStatusOverlay(before: row("A"), saved: status("B"))
        overlay.append(status("C"))
        // 保存前の行のままなら、すべて残す。
        #expect(overlay.settled(by: row("A")) == overlay)
        // 先の保存（B）が届いても、後の保存（C）を重ね続ける。
        let afterB = overlay.settled(by: row("B"))
        #expect(afterB?.latest == status("C"))
        #expect(afterB?.saved == [status("C")])
        #expect(afterB?.settled(by: row("B")) == afterB)
        // 最後の保存（C）が届いたら、重ねるのをやめる。
        #expect(afterB?.settled(by: row("C")) == nil)
        // 別の端末の変更（D）が届いたら、残りをすべて捨てる。
        #expect(overlay.settled(by: row("D")) == nil)
        #expect(afterB?.settled(by: row("D")) == nil)
    }

    @Test("A→B→C と続けて保存し、名簿に B、C、別の端末の D の順で届くと、C、C、D を表示する")
    func ownStatusKeepsLaterSave() async throws {
        let client = PreviewChatClient()
        func status(_ text: String) -> UserStatus { UserStatus(emoji: "", text: text, expiresAt: nil) }
        client.previewStatus = status("A")
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        await workspace.refresh()
        for _ in 0..<100 where workspace.selfPerson.status_text != "A" { try await Task.sleep(for: .milliseconds(20)) }
        #expect(workspace.selfPerson.status(at: .now) == status("A"))
        workspace.applyOwnStatus(status("B"))
        workspace.applyOwnStatus(status("C"))
        // 先の保存（B）だけが名簿に届いても、後の保存（C）を表示し続ける。
        client.previewStatus = status("B")
        await workspace.refresh()
        try await Task.sleep(for: .milliseconds(300))
        #expect(workspace.selfPerson.status(at: .now) == status("C"))
        client.previewStatus = status("C")
        await workspace.refresh()
        try await Task.sleep(for: .milliseconds(300))
        #expect(workspace.selfPerson.status(at: .now) == status("C"))
        // 別の端末の変更が届いたら、そちらを表示する。
        client.previewStatus = status("D")
        await workspace.refresh()
        for _ in 0..<100 where workspace.selfPerson.status_text != "D" { try await Task.sleep(for: .milliseconds(20)) }
        #expect(workspace.selfPerson.status(at: .now) == status("D"))
    }

    /// 条件を満たすまで、少しずつ待つ（上限 2 秒）。
    private func waitUntil(_ condition: () -> Bool) async throws {
        for _ in 0..<100 where !condition() { try await Task.sleep(for: .milliseconds(20)) }
    }

    /// 名簿の再取得を始め、共有ユーザーの取得を受けるまで待って、その受けた順番を返す。
    private func startPeopleFetch(_ client: PreviewChatClient, _ workspace: WorkspaceStore) async throws -> Int {
        let count = client.requests("people").count
        await workspace.refresh()
        try await waitUntil { client.requests("people").count > count }
        return try #require(client.requests("people").last)
    }

    @Test("B を保存してすぐ解除すると、B が遅れて届いても、解除が届いても、解除のまま表示する")
    func clearSurvivesLateEarlierSave() async throws {
        let client = PreviewChatClient()
        func status(_ text: String) -> UserStatus { UserStatus(emoji: "", text: text, expiresAt: nil) }
        client.previewStatus = status("A")
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        await workspace.refresh()
        try await waitUntil { workspace.selfPerson.status_text == "A" }
        // B を保存する。保存の後に始めた名簿の取得は B を読むが、応答が遅れる。
        client.previewStatus = status("B")
        workspace.applyOwnStatus(status("B"))
        client.heldKinds = ["people"]
        let late = try await startPeopleFetch(client, workspace)
        client.heldKinds = []
        // すぐに解除する。
        client.previewStatus = .empty
        workspace.applyOwnStatus(.empty)
        #expect(workspace.selfPerson.status(at: .now) == nil)
        // 遅れていた B が届いても、解除のまま。
        client.heldRequests.remove(late)
        try await Task.sleep(for: .milliseconds(300))
        #expect(workspace.selfPerson.status(at: .now) == nil)
        // 解除の後に始めた取得でも、名簿の反映が遅れて B が届くことがある。それでも解除のまま。
        client.previewStatus = status("B")
        await workspace.refresh()
        try await Task.sleep(for: .milliseconds(300))
        #expect(workspace.selfPerson.status(at: .now) == nil)
        // 解除が届く。
        client.previewStatus = .empty
        await workspace.refresh()
        try await Task.sleep(for: .milliseconds(300))
        #expect(workspace.selfPerson.status(at: .now) == nil)
        // 解除が届いた後は、保存した値を重ねない（別の端末の変更を表示する）。
        client.previewStatus = status("D")
        await workspace.refresh()
        try await waitUntil { workspace.selfPerson.status_text == "D" }
        #expect(workspace.selfPerson.status(at: .now) == status("D"))
    }

    @Test("全件名簿で保存を確認した後に、先に始めた共有ユーザーの取得から保存前の行が届いても、表示を戻さない")
    func staleSharedRowAfterDirectoryConfirmation() async throws {
        let client = PreviewChatClient()
        func status(_ text: String) -> UserStatus { UserStatus(emoji: "", text: text, expiresAt: nil) }
        client.previewStatus = status("A")
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        let id = client.currentUser.id
        await workspace.refresh()
        try await waitUntil { workspace.selfPerson.status_text == "A" }
        workspace.applyOwnStatus(status("B"))
        // 保存の後に始めた共有ユーザーの取得は、名簿の反映が遅れて A を読み、応答も遅れる。
        client.heldKinds = ["people"]
        let stale = try await startPeopleFetch(client, workspace)
        client.heldKinds = []
        // その後に始めた全件名簿の取得が、保存した B を確認する。
        client.previewStatus = status("B")
        await workspace.loadDirectory()
        #expect(workspace.selfPerson.status(at: .now) == status("B"))
        #expect(workspace.directory?[id]?.status(at: .now) == status("B"))
        // 先に始めた共有ユーザーの取得から A が届いても、B のまま。
        client.heldRequests.remove(stale)
        try await Task.sleep(for: .milliseconds(300))
        #expect(workspace.selfPerson.status(at: .now) == status("B"))
        #expect(workspace.directory?[id]?.status(at: .now) == status("B"))
        // 後に始めた取得で別の端末の変更が届けば、そちらを表示する。
        client.previewStatus = status("D")
        await workspace.refresh()
        try await waitUntil { workspace.selfPerson.status_text == "D" }
        #expect(workspace.selfPerson.status(at: .now) == status("D"))
    }

    @Test("共有ユーザーに本人がいないときだけ本人のプロフィールを読み、同時に開いても 1 回だけ送る")
    func loadsOwnStatusWhenAbsentFromRoster() async throws {
        let listed = PreviewChatClient()
        let listedWorkspace = WorkspaceStore(client: listed, user: listed.currentUser, recentEmojiDefaults: nil)
        await listedWorkspace.refresh()
        try await waitUntil { listedWorkspace.people[listed.currentUser.id] != nil }
        await listedWorkspace.loadOwnStatusIfMissing()
        #expect(listed.requests("ownProfile").isEmpty)

        let client = PreviewChatClient()
        client.listsCurrentUser = false
        let saved = UserStatus(emoji: "🏠", text: "在宅", expiresAt: nil)
        client.previewStatus = saved
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        // 共有ユーザーを取得する前は読まない。
        await workspace.loadOwnStatusIfMissing()
        #expect(client.requests("ownProfile").isEmpty)
        await workspace.refresh()
        try await waitUntil { workspace.ownRowMissing }
        #expect(workspace.ownRowMissing)
        // プロフィールと編集の入口から同時に読んでも、要求は 1 件にまとめる。
        client.heldKinds = ["ownProfile"]
        let profile = Task { await workspace.loadOwnStatusIfMissing() }
        let editor = Task { await workspace.loadOwnStatusIfMissing() }
        try await waitUntil { !client.requests("ownProfile").isEmpty }
        try await Task.sleep(for: .milliseconds(100))
        #expect(client.requests("ownProfile").count == 1)
        client.heldRequests.removeAll()
        await profile.value
        await editor.value
        #expect(workspace.selfPerson.status(at: .now) == saved)
        // 名簿を取り直しても表示を保ち、同じセッションでは読み直さない。
        await workspace.refresh()
        try await Task.sleep(for: .milliseconds(300))
        #expect(workspace.selfPerson.status(at: .now) == saved)
        await workspace.loadOwnStatusIfMissing()
        #expect(client.requests("ownProfile").count == 1)
    }

    @Test("絵文字の一覧は、応答が遅れても画面ごとに要求を重ねず、空の一覧も取得済みとして扱う")
    func sharesEmojiLoads() async throws {
        let client = PreviewChatClient()
        client.previewEmojiAccounts = []
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        client.heldKinds = ["emojis", "emojiAccounts"]
        // プロフィール・編集シート・会話が、応答の前に続けて読む。
        let profile = Task { await workspace.loadStatusEmojis() }
        let editor = Task { await workspace.loadStatusEmojis() }
        let conversation = Task { await workspace.loadEmojiAccounts() }
        try await waitUntil { !client.requests("emojis").isEmpty && !client.requests("emojiAccounts").isEmpty }
        try await Task.sleep(for: .milliseconds(100))
        #expect(client.requests("emojis").count == 1)
        #expect(client.requests("emojiAccounts").count == 1)
        client.heldRequests.removeAll()
        await profile.value
        await editor.value
        await conversation.value
        #expect(workspace.emojiAccounts.isEmpty && workspace.emojiAccountError == nil)
        // 空のアカウント一覧も取得済みなので、もう一度開いても取り直さない。
        await workspace.loadStatusEmojis()
        #expect(client.requests("emojis").count == 1)
        #expect(client.requests("emojiAccounts").count == 1)
    }

    @Test("届いた行が保存した値と同じかは、期限の表記によらず日時で比べる")
    func rowMatchesSavedStatus() {
        let row = UserStatusRow(Person(id: "u1", user_name: "sakura", display_name: "さくら",
                                       status_text: "昼休み", status_emoji: "🍱", status_expires_at: "2026-12-27 03:15:00+00"))
        #expect(row.matches(UserStatus(emoji: "🍱", text: "昼休み", expiresAt: Self.expiry)))
        #expect(!row.matches(UserStatus(emoji: "🍱", text: "昼休み", expiresAt: nil)))
        #expect(!row.matches(UserStatus(emoji: "🍱", text: "昼休み", expiresAt: Self.expiry.addingTimeInterval(60))))
        #expect(UserStatusRow(Person(id: "u1", user_name: "sakura", display_name: "さくら")).matches(.empty))
    }

    @Test("Web が保存する Emoji Kitchen のステータス（コードポイントの組）を読み、絵文字の組として示す")
    func kitchenStatus() throws {
        let row = try person(#"{"id":"u1","user_name":"sakura","display_name":"さくら","is_bot":"f","status_text":"","status_emoji":"kitchen:1f431_1f600","status_expires_at":null}"#)
        #expect(row.status(at: .now)?.emoji == "kitchen:1f431_1f600")
        #expect(ReactionEmoji.kitchenLabel("kitchen:1f431_1f600") == "🐱 + 😀")
        // 選択 UI が返す値も同じ形式になる。
        #expect(ReactionEmoji.key("kitchen:😀_🐱") == "kitchen:1f431_1f600")
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        #expect(ReactionGlyph(emoji: "kitchen:1f431_1f600", message: nil, workspace: workspace).label == "🐱 + 😀")
    }
}
