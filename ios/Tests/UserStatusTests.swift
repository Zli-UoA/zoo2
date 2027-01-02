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

    @Test("本人のプロフィールの版は、Electric の文字列と REST の数値のどちらも読み、列がなければ nil にする")
    func decodesProfileRevision() throws {
        // #1150 の users Shape は bigint を文字列で送る（真偽値も "false"）。
        let electric = try person(#"{"app_id":null,"avatar_url":null,"bot_dm_enabled":"false","bot_mentionable":"false","created_at":"2026-12-29 04:54:47.054","display_name":"さくら","guest_kind":"none","id":"u1","is_bot":"false","is_deactivated":"false","is_guest":"false","profile_fields":"{}","profile_rev":"12","status_emoji":"","status_expires_at":null,"status_text":"","updated_at":null,"user_name":"sakura"}"#)
        #expect(electric.profile_rev == 12)
        let rest = try person(#"{"id":"u1","user_name":"sakura","display_name":"さくら","is_bot":false,"profile_rev":12}"#)
        #expect(rest.profile_rev == 12)
        // 旧サーバー・保存済みの名簿は列を持たない。
        let legacy = try person(#"{"id":"u1","user_name":"sakura","display_name":"さくら","is_bot":false}"#)
        #expect(legacy.profile_rev == nil)
        let profile = try JSONDecoder().decode(OwnProfile.self, from: Data(#"{"id":"u1","status_text":"在宅","status_emoji":"","status_expires_at":null,"profile_rev":3}"#.utf8))
        #expect(profile == OwnProfile(status: UserStatus(emoji: "", text: "在宅", expiresAt: nil), rev: 3))
        let old = try JSONDecoder().decode(OwnProfile.self, from: Data(#"{"id":"u1","status_text":"在宅","status_emoji":""}"#.utf8))
        #expect(old.rev == nil)
    }

    @Test("保存は 3 つの値と編集を開いた値の版をそろえて送り、保存後のプロフィールから値と版を読む")
    func savesStatus() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        harness.stub { request in
            #expect(request.url?.path == "/api/users/me/profile")
            #expect(request.httpMethod == "PATCH")
            let payload = try JSONDecoder().decode([String: JSONValue].self, from: StubProtocol.body(request))
            #expect(payload == ["status_text": .string("昼休み"), "status_emoji": .string(":sakura:"),
                                "status_expires_at": .string("2026-12-27T03:15:00Z"), "base_rev": .number(6)])
            let body = #"{"id":"u1","display_name":"","status_text":"昼休み","status_emoji":":sakura:","status_expires_at":"2026-12-27T03:15:00+00:00","fields":{},"presence":"active","profile_rev":7}"#
            return (200, [:], Data(body.utf8))
        }
        let saved = try await harness.client.updateStatus(UserStatus(emoji: ":sakura:", text: "昼休み", expiresAt: Self.expiry), baseRev: 6)
        // 応答の在席（`presence`）も本人のプロフィールとして読む。
        #expect(saved == OwnProfile(status: UserStatus(emoji: ":sakura:", text: "昼休み", expiresAt: Self.expiry), rev: 7, presence: .active))
    }

    @Test("名簿にいない人のステータスは、is_bot や profile_rev のない GET /api/users/{id}/profile の応答から読み、詳細の行に重ねる")
    func readsMemberProfile() async throws {
        // サーバーの id は UUID（クライアントは UUID 以外の id を送らない）。
        let id = "99999999-9999-4999-8999-999999999999"
        let harness = try ChatHarness()
        defer { harness.close() }
        harness.stub { request in
            #expect(request.url?.path == "/api/users/\(id)/profile")
            #expect(request.httpMethod == "GET")
            let body = #"{"id":"\#(id)","user_name":"aoi","display_name":"あおい","avatar_url":null,"status_text":"昼休み","status_emoji":":sakura:","status_expires_at":"2026-12-27T03:15:00+00:00","fields":{},"guest_kind":null,"presence":"away"}"#
            return (200, [:], Data(body.utf8))
        }
        let profile = try await harness.client.memberProfile(id: id)
        #expect(profile.id == id)
        // 詳細が持つ行（個別に取得した行）の表示名などは変えず、ステータスだけを重ねる。
        let row = Person(id: id, user_name: "aoi", display_name: "あおい（詳細）").applying(profile)
        #expect(row.display_name == "あおい（詳細）")
        #expect(row.status(at: Self.expiry.addingTimeInterval(-60)) == UserStatus(emoji: ":sakura:", text: "昼休み", expiresAt: Self.expiry))
        #expect(profile.time_zone == nil)
        // ステータスとタイムゾーンの項目がない応答（旧サーバー）は、未設定として読む。
        let bare = try JSONDecoder().decode(MemberProfile.self, from: Data(#"{"id":"u3","user_name":"x","display_name":"","presence":"away"}"#.utf8))
        #expect(bare == MemberProfile(id: "u3"))
        // タイムゾーンは全員に公開する（#1299）。
        let zoned = try JSONDecoder().decode(MemberProfile.self, from: Data(#"{"id":"u3","status_text":"","status_emoji":"","time_zone":"Asia/Kathmandu"}"#.utf8))
        #expect(zoned.time_zone == "Asia/Kathmandu")
        let unset = try JSONDecoder().decode(MemberProfile.self, from: Data(#"{"id":"u3","time_zone":null}"#.utf8))
        #expect(unset.time_zone == nil)
    }

    @Test("解除は空文字と null を送り、版が分からなければ base_rev を送らない")
    func clearsStatus() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        harness.stub { request in
            let payload = try JSONDecoder().decode([String: JSONValue].self, from: StubProtocol.body(request))
            #expect(payload == ["status_text": .string(""), "status_emoji": .string(""), "status_expires_at": .null])
            return (200, [:], Data(#"{"id":"u1","status_text":"","status_emoji":"","status_expires_at":null}"#.utf8))
        }
        #expect(try await harness.client.updateStatus(.empty, baseRev: nil) == OwnProfile(status: .empty, rev: nil))
    }

    @Test("古い版からの保存の 409 は、サーバーの今のプロフィールを持つ ProfileConflict として返す")
    func reportsProfileConflict() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        harness.stub { request in
            let payload = try JSONDecoder().decode([String: JSONValue].self, from: StubProtocol.body(request))
            #expect(payload["base_rev"] == .number(4))
            // #1150 のバックエンドが返す本文と同じ形（`code` と、本人のプロフィールのほかの項目を含む）。
            let body = #"{"code":"profile_conflict","error":"profile_conflict","profile":{"display_name":"","dnd_until":null,"fields":{},"guest_kind":"none","id":"u1","preferences":{},"presence":"away","presence_override":"auto","profile_rev":5,"status_emoji":"📅","status_expires_at":null,"status_text":"会議中"}}"#
            return (409, [:], Data(body.utf8))
        }
        do {
            _ = try await harness.client.updateStatus(UserStatus(emoji: "", text: "外出", expiresAt: nil), baseRev: 4)
            Issue.record("古い版からの保存が成功しました")
        } catch let conflict as ProfileConflict {
            #expect(conflict.profile == OwnProfile(status: UserStatus(emoji: "📅", text: "会議中", expiresAt: nil), rev: 5, presence: .away))
        }
        // profile_conflict でない 409 は、ほかの拒否と同じに扱う。
        harness.stub { _ in (409, [:], Data(#"{"error":"something else"}"#.utf8)) }
        do {
            _ = try await harness.client.updateStatus(.empty, baseRev: 4)
            Issue.record("409 の保存が成功しました")
        } catch {
            #expect(!(error is ProfileConflict))
            guard case ZooError.rejected(409, _) = error else { Issue.record("想定外のエラー: \(error)"); return }
        }
    }

    @Test("過去の期限で拒否されたら、エラーとして返す")
    func rejectsPastExpiry() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        harness.stub { _ in (400, [:], Data(#"{"error":"Status expiry must be in the future"}"#.utf8)) }
        // 編集画面は、この拒否のときだけ期限の選び直しを案内する。
        do {
            _ = try await harness.client.updateStatus(UserStatus(emoji: "", text: "古い", expiresAt: Date(timeIntervalSince1970: 0)), baseRev: nil)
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

    private func text(_ value: String) -> UserStatus { UserStatus(emoji: "", text: value, expiresAt: nil) }

    /// 条件を満たすまで、少しずつ待つ（上限 2 秒）。
    private func waitUntil(_ condition: () -> Bool) async throws {
        for _ in 0..<100 where !condition() { try await Task.sleep(for: .milliseconds(20)) }
    }

    /// 名簿を取り直し、届いた行を反映するまで待つ。
    private func sync(_ workspace: WorkspaceStore) async throws {
        await workspace.refresh()
        try await Task.sleep(for: .milliseconds(300))
    }

    /// 編集画面と同じく、分かっている最新の版を base_rev に送って保存し、応答を反映する。
    private func save(_ status: UserStatus, _ client: PreviewChatClient, _ workspace: WorkspaceStore) async throws {
        workspace.applyOwnStatus(try await client.updateStatus(status, baseRev: workspace.ownStatusRev))
    }

    /// 名簿の再取得を始め、共有ユーザーの取得を受けるまで待って、その受けた順番を返す。
    private func startPeopleFetch(_ client: PreviewChatClient, _ workspace: WorkspaceStore) async throws -> Int {
        let count = client.requests("people").count
        await workspace.refresh()
        try await waitUntil { client.requests("people").count > count }
        return try #require(client.requests("people").last)
    }

    /// 本人の行を `status` にして、名簿の初回の取得を終えたワークスペース。
    private func loadedWorkspace(_ client: PreviewChatClient, _ status: UserStatus) async throws -> WorkspaceStore {
        client.previewStatus = status
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        await workspace.refresh()
        try await waitUntil { workspace.ownStatusLoad == .known }
        #expect(workspace.ownStatusRev == client.previewRev)
        return workspace
    }

    @Test("保存したステータスは、名簿の同期を待たずに本人の行へ反映する")
    func appliesOwnStatus() {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        let status = UserStatus(emoji: "🎧", text: "集中", expiresAt: Date(timeIntervalSince1970: 4_000_000_000))
        workspace.applyOwnStatus(OwnProfile(status: status, rev: 5))
        #expect(workspace.selfPerson.status(at: .now) == status)
        #expect(workspace.ownStatusRev == 5)
        workspace.applyOwnStatus(OwnProfile(status: .empty, rev: 6))
        #expect(workspace.selfPerson.status(at: .now) == nil)
        #expect(workspace.ownStatusRev == 6)
    }

    @Test("通知を押したときだけ開いた操作に数え、行き先を開くまでの再試行は数えない")
    func notificationTapCountsOnlyOnce() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, text("A"))
        workspace.presence.sceneChanged(active: true)
        let launched = try #require(workspace.presence.lastActivity)
        let target = try #require(PushDestination(payload: ["user_id": client.currentUser.id,
                                                            "channel_id": "44444444-4444-4444-8444-444444444444"]))
        try await Task.sleep(for: .milliseconds(20))
        // 行き先を開く（接続の再開のたびの再試行を含む）だけでは、操作に数えない。
        _ = await workspace.open(target)
        _ = await workspace.open(target)
        #expect(workspace.presence.lastActivity == launched)
        // ほかのアカウントの通知を押しても数えない。
        let other = try #require(PushDestination(payload: ["user_id": "55555555-5555-4555-8555-555555555555",
                                                           "channel_id": "44444444-4444-4444-8444-444444444444"]))
        workspace.notificationTapped(other)
        #expect(workspace.presence.lastActivity == launched)
        // 本人の通知を押したら数える。
        workspace.notificationTapped(target)
        #expect(try #require(workspace.presence.lastActivity) > launched)
        workspace.shutdown()
    }

    @Test("遅れて届いた 409 の後は、その間に知った新しい版の値を示し、次の保存の版にする")
    func lateConflictUsesNewestKnown() {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        let newer = UserStatus(emoji: "🍱", text: "昼休み", expiresAt: nil)
        workspace.applyOwnStatus(OwnProfile(status: newer, rev: 6))
        // 版 5 の 409 が、版 6 を知った後に届いた。
        let late = OwnProfile(status: UserStatus(emoji: "🎧", text: "集中", expiresAt: nil), rev: 5, manualAway: true)
        workspace.adoptOwnProfile(late)
        let shown = workspace.newestOwnProfile(after: late)
        #expect(shown.rev == 6)
        #expect(shown.status == newer)
        #expect(shown.manualAway == true)
        #expect(workspace.ownStatusRev == 6)
        // 409 の方が新しければ、その値と版を使う。
        let fresh = OwnProfile(status: .empty, rev: 7)
        #expect(workspace.newestOwnProfile(after: fresh) == fresh)
    }

    @Test("届いた行は版だけで判定し、保存の版以上の行がその保存と前の保存を確認する。受け入れた版より古い行は使わない")
    func trackerSettlesByRevision() {
        func row(_ value: String, _ rev: Int64?) -> UserStatusRow { UserStatusRow(OwnProfile(status: text(value), rev: rev)) }
        var tracker = OwnStatusTracker()
        #expect(!tracker.known && tracker.shown == nil && tracker.rev == nil)
        let accepted1 = tracker.receive(row("A", 1))
        #expect(accepted1)
        tracker.saved(OwnProfile(status: text("B"), rev: 2))
        tracker.saved(OwnProfile(status: text("C"), rev: 3))
        #expect(tracker.shown == row("C", 3) && tracker.rev == 3)
        // 保存前の行が届いても、保存した値を重ね続ける。
        let accepted2 = tracker.receive(row("A", 1))
        #expect(accepted2)
        #expect(tracker.pending.map(\.rev) == [2, 3])
        // 先の保存（B）が届いても、後の保存（C）を重ね続ける。
        let accepted3 = tracker.receive(row("B", 2))
        #expect(accepted3)
        #expect(tracker.pending.map(\.rev) == [3] && tracker.shown == row("C", 3))
        // B の後に、遅れて保存前の行が届いても使わない。
        let accepted4 = tracker.receive(row("A", 1))
        #expect(!accepted4)
        #expect(tracker.server == row("B", 2) && tracker.shown == row("C", 3))
        // 最後の保存（C）が届いたら、重ねるのをやめる。
        let accepted5 = tracker.receive(row("C", 3))
        #expect(accepted5)
        #expect(tracker.pending.isEmpty && tracker.shown == row("C", 3))
        // 期限切れの片付けは版を進めないので、同じ版の行も受け取る。
        let accepted6 = tracker.receive(row("", 3))
        #expect(accepted6)
        #expect(tracker.shown == row("", 3))
        // 別の端末の変更（D）は版が進んでいるので受け取る。
        let accepted7 = tracker.receive(row("D", 4))
        #expect(accepted7)
        #expect(tracker.shown == row("D", 4))
        // 保存の応答より先に、同じか新しい版の行が届いていたら、保存した値を重ねない。
        tracker.saved(OwnProfile(status: text("E"), rev: 4))
        #expect(tracker.pending.isEmpty && tracker.shown == row("D", 4))
        // 版のある行の後に、版のない行（旧サーバー・古い保存済みの名簿）が届いても使わない。
        let accepted8 = tracker.receive(row("F", nil))
        #expect(!accepted8)
        #expect(tracker.shown == row("D", 4))
    }

    @Test("A→B→C と続けて保存し、届いた行の版で B、C を確認してから、別の端末の D を表示する")
    func ownStatusKeepsLaterSave() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, text("A"))
        let before = client.previewOwnProfile
        try await save(text("B"), client, workspace)
        let savedB = client.previewOwnProfile
        try await save(text("C"), client, workspace)
        #expect(workspace.selfPerson.status(at: .now) == text("C"))
        // 名簿の反映が遅れ、保存前の A が届いても C のまま。
        client.shapeOwnRow = before
        try await sync(workspace)
        #expect(workspace.selfPerson.status(at: .now) == text("C"))
        // 先の保存（B）だけが名簿に届いても、後の保存（C）を表示し続ける。
        client.shapeOwnRow = savedB
        try await sync(workspace)
        #expect(workspace.selfPerson.status(at: .now) == text("C"))
        client.shapeOwnRow = nil
        try await sync(workspace)
        #expect(workspace.selfPerson.status(at: .now) == text("C"))
        // 別の端末の変更が届いたら、そちらを表示する。
        client.previewStatus = text("D")
        await workspace.refresh()
        try await waitUntil { workspace.selfPerson.status_text == "D" }
        #expect(workspace.selfPerson.status(at: .now) == text("D"))
    }

    @Test("保存後の行が届いた後に解除したら、解除前の行の同期で巻き戻さず、その後の別の端末の変更は表示する")
    func ownClearSurvivesStaleSync() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, .empty)
        try await save(text("外出"), client, workspace)
        try await sync(workspace)
        #expect(workspace.selfPerson.status(at: .now) == text("外出"))
        // 解除を保存したが、サーバーの名簿はまだ解除前の行を返す。
        let saved = client.previewOwnProfile
        try await save(.empty, client, workspace)
        client.shapeOwnRow = saved
        try await sync(workspace)
        #expect(workspace.selfPerson.status(at: .now) == nil)
        // 解除が届いた後に別の端末で設定したら、そちらを表示する（保存前の値に戻っても、版が進んでいれば使う）。
        client.shapeOwnRow = nil
        try await sync(workspace)
        client.previewStatus = text("外出")
        await workspace.refresh()
        try await waitUntil { workspace.selfPerson.status_text == "外出" }
        #expect(workspace.selfPerson.status(at: .now) == text("外出"))
    }

    @Test("未設定から B を保存してすぐ解除すると、解除後に始めた取得が「保存前の未設定 → B → 解除後の未設定」の順に返しても、B を表示しない")
    func clearSurvivesLateEarlierSave() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, .empty)
        let unsetBefore = client.previewOwnProfile
        try await save(text("B"), client, workspace)
        let savedB = client.previewOwnProfile
        // 保存の後に始めた名簿の取得は B を読むが、応答が遅れる。
        client.heldKinds = ["people"]
        let late = try await startPeopleFetch(client, workspace)
        client.heldKinds = []
        // すぐに解除する。
        try await save(.empty, client, workspace)
        #expect(workspace.selfPerson.status(at: .now) == nil)
        // 解除の前に始めて遅れていた B が届いても、解除のまま。
        client.heldRequests.remove(late)
        try await Task.sleep(for: .milliseconds(300))
        #expect(workspace.selfPerson.status(at: .now) == nil)
        // 解除の後に始めた取得でも、Shape の反映が遅れて、保存前の未設定 → B → 解除後の未設定の順に届く。
        // 保存前の未設定と解除後の未設定は同じ値なので、値では区別できない。版で判定する。
        client.shapeOwnRow = unsetBefore
        try await sync(workspace)
        #expect(workspace.selfPerson.status(at: .now) == nil)
        client.shapeOwnRow = savedB
        try await sync(workspace)
        #expect(workspace.selfPerson.status(at: .now) == nil)
        client.shapeOwnRow = nil
        try await sync(workspace)
        #expect(workspace.selfPerson.status(at: .now) == nil)
        #expect(workspace.ownStatusRev == client.previewRev)
        // 解除が届いた後は、保存した値を重ねない（別の端末の変更を表示する）。
        client.previewStatus = text("D")
        await workspace.refresh()
        try await waitUntil { workspace.selfPerson.status_text == "D" }
        #expect(workspace.selfPerson.status(at: .now) == text("D"))
    }

    @Test("全件名簿で保存を確認した後に、先に始めた共有ユーザーの取得から保存前の行が届いても、表示を戻さない")
    func staleSharedRowAfterDirectoryConfirmation() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, text("A"))
        let id = client.currentUser.id
        let before = client.previewOwnProfile
        try await save(text("B"), client, workspace)
        // 保存の後に始めた共有ユーザーの取得は、名簿の反映が遅れて A を読み、応答も遅れる。
        client.shapeOwnRow = before
        client.heldKinds = ["people"]
        let stale = try await startPeopleFetch(client, workspace)
        client.heldKinds = []
        // その後に始めた全件名簿の取得が、保存した B を確認する。
        client.shapeOwnRow = nil
        await workspace.loadDirectory()
        #expect(workspace.selfPerson.status(at: .now) == text("B"))
        #expect(workspace.directory?[id]?.status(at: .now) == text("B"))
        // 先に始めた共有ユーザーの取得から A が届いても、B のまま。
        client.heldRequests.remove(stale)
        try await Task.sleep(for: .milliseconds(300))
        #expect(workspace.selfPerson.status(at: .now) == text("B"))
        #expect(workspace.directory?[id]?.status(at: .now) == text("B"))
        // 別の端末の変更が届けば、そちらを表示する。
        client.previewStatus = text("D")
        await workspace.refresh()
        try await waitUntil { workspace.selfPerson.status_text == "D" }
        #expect(workspace.selfPerson.status(at: .now) == text("D"))
    }

    @Test("版を返さない旧 API（#1295 より前の契約）では base_rev を送らず、通知の一時停止の応答が遅れて届いても、ステータスを古い値に戻さない")
    func presenceSaveKeepsStatus() async throws {
        let client = PreviewChatClient()
        // #1295 より前の旧 API: profile_rev を返さず、base_rev を未知の項目として拒否する。
        client.presenceWithoutRev = true
        client.previewStatus = text("A")
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        await workspace.refresh()
        try await waitUntil { workspace.ownStatusLoad == .known }
        await workspace.loadOwnProfile()
        #expect(workspace.ownStatusLoad == .known)
        #expect(workspace.ownStatusRev == nil)
        // 通知の一時停止を先に送るが、応答（ステータス A を含み、版はない）が遅れる。
        client.heldKinds = ["updateOwnPresence"]
        let pause = Task { await workspace.presence.pauseNotifications(.hour1) }
        try await waitUntil { !client.requests("updateOwnPresence").isEmpty }
        client.heldKinds = []
        try await save(text("B"), client, workspace)
        let rev = workspace.ownStatusRev
        #expect(workspace.selfPerson.status(at: .now) == text("B"))
        client.heldRequests.removeAll()
        // 版が分からないので base_rev を送らず、拒否されずに保存できる。
        #expect(await pause.value == .saved)
        // 在席の設定だけを反映し、ステータスと版は変えない。
        #expect(workspace.presence.own.dndUntil != nil)
        #expect(workspace.selfPerson.status(at: .now) == text("B"))
        #expect(workspace.ownStatusRev == rev)
        #expect(rev == nil)
        #expect(await workspace.presence.setManualAway(true) == .saved)
        #expect(client.previewManualAway)
    }

    @Test("名簿（Shape）で本人の版が進んだら、本人のプロフィールを 1 回読み、手動の離席・通知の設定と版をそろえる")
    func shapeRevReadsOwnProfile() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, text("A"))
        await workspace.loadOwnProfile()
        let reads = client.requests("ownStatus").count
        #expect(workspace.presence.own.dndUntil == nil)
        // 別の端末が通知を止めた。名簿には新しい版だけが届き、通知の設定は届かない。
        let farFuture = Date(timeIntervalSince1970: 4_070_928_600)
        client.previewDndUntil = farFuture
        client.previewRev += 1
        try await sync(workspace)
        try await waitUntil { workspace.presence.own.dndUntil == farFuture }
        #expect(workspace.presence.own.dndUntil == farFuture)
        #expect(workspace.presence.settingsRev == client.previewRev)
        #expect(client.requests("ownStatus").count == reads + 1)
        // 同じ版の行が届き直しても読み直さない。
        try await sync(workspace)
        #expect(client.requests("ownStatus").count == reads + 1)
        // 読んだ設定の版から保存できる。
        let result = await workspace.presence.pauseNotifications(nil)
        #expect(result == .saved)
    }

    @Test("セッションの最初の本人のプロフィールの取得中に名簿で新しい版が届いたら、その応答の後にもう 1 回読む")
    func shapeRevDuringFirstRead() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, text("A"))
        let reads = client.requests("ownStatus").count
        client.heldKinds = ["ownStatus"]
        let first = Task { await workspace.loadOwnProfile() }
        try await waitUntil { client.requests("ownStatus").count == reads + 1 }
        // 最初の取得の応答（読み始めた時点の版）が届く前に、別の端末が手動の離席にした。
        client.previewManualAway = true
        client.previewRev += 1
        try await sync(workspace)
        client.heldKinds = []
        client.heldRequests.removeAll()
        await first.value
        try await waitUntil { workspace.presence.settingsRev == client.previewRev }
        #expect(client.requests("ownStatus").count == reads + 2)
        #expect(workspace.presence.settingsRev == client.previewRev)
        #expect(workspace.presence.own.manualAway == true)
    }

    @Test("本人のプロフィールの取得は期限で失敗とし、応答を待たずに、待っている読み直しへ進む")
    func ownProfileReadTimesOut() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, text("A"))
        // 実際の期限は 15 秒。テストでは短くするが、下の名簿の同期（新しい版の通知）が期限より先に済む長さにする
        // （先に期限が来ると、読んでいる間の新しい版を受け取らず、読み直しを確かめられない）。
        workspace.ownProfileTimeout = .seconds(3)
        let reads = client.requests("ownStatus").count
        client.heldKinds = ["ownStatus"]
        let first = Task { await workspace.loadOwnProfile() }
        try await waitUntil { client.requests("ownStatus").count == reads + 1 }
        // 最初の取得の応答が返らないうちに、別の端末が手動の離席にした。
        client.previewManualAway = true
        client.previewRev += 1
        try await sync(workspace)
        // 最初の取得は返らないまま。次の取得からは応答する。
        client.heldKinds = []
        // 最初の取得はまだ期限前（読み直しはまだ送っていない）。
        #expect(client.requests("ownStatus").count == reads + 1)
        await first.value
        try await waitUntil { workspace.presence.settingsRev == client.previewRev }
        #expect(client.requests("ownStatus").count == reads + 2)
        #expect(workspace.presence.own.manualAway == true)
        #expect(!workspace.ownProfileFailed)
        client.heldRequests.removeAll()
    }

    @Test("名簿の新しい版による本人のプロフィールの読み直しに失敗しても、本人メニューから読み直せる")
    func failedRereadCanRetry() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, text("A"))
        await workspace.loadOwnProfile()
        #expect(!workspace.ownProfileFailed)
        // 別の端末が通知を止め、名簿に新しい版が届くが、読み直しに失敗する。
        let farFuture = Date(timeIntervalSince1970: 4_070_928_600)
        client.previewDndUntil = farFuture
        client.previewRev += 1
        client.failingKinds.insert("ownStatus")
        try await sync(workspace)
        try await waitUntil { workspace.ownProfileFailed }
        #expect(workspace.ownProfileFailed)
        #expect(workspace.presence.own.dndUntil == nil)
        // 本人メニュー（開いたとき・再読み込み）から読み直せる。
        client.failingKinds.remove("ownStatus")
        await workspace.loadOwnProfile()
        #expect(!workspace.ownProfileFailed)
        #expect(workspace.presence.own.dndUntil == farFuture)
        #expect(workspace.presence.settingsRev == client.previewRev)
    }

    @Test("設定を読めた後でも、名簿の新しい版による読み直しに失敗したら、回線が戻ったときに読み直す")
    func failedRereadRetriesOnReconnect() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, text("A"))
        await workspace.loadOwnProfile()
        #expect(workspace.presence.own.profileKnown)
        client.previewManualAway = true
        client.previewRev += 1
        client.failingKinds.insert("ownStatus")
        try await sync(workspace)
        try await waitUntil { workspace.ownProfileFailed }
        #expect(workspace.presence.own.manualAway == false)
        client.failingKinds.remove("ownStatus")
        let reads = client.requests("ownStatus").count
        workspace.connectionChanged(online: false)
        workspace.connectionChanged(online: true)
        try await waitUntil { workspace.presence.settingsRev == client.previewRev }
        #expect(client.requests("ownStatus").count == reads + 1)
        #expect(workspace.presence.own.manualAway == true)
        #expect(!workspace.ownProfileFailed)
    }

    @Test("本人の設定を読んでいる間に回線が戻り、その取得が失敗したら、取得の後にもう 1 回だけ読む")
    func reconnectDuringReadRetriesAfterFailure() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, text("A"))
        client.failingKinds.insert("ownStatus")
        await workspace.loadOwnProfile()
        #expect(workspace.ownProfileFailed)
        let reads = client.requests("ownStatus").count
        client.heldKinds = ["ownStatus"]
        let reading = Task { await workspace.reloadOwnProfileIfStale() }
        try await waitUntil { client.requests("ownStatus").count == reads + 1 }
        // 読んでいる間に回線が切れて戻った。その取得を待ち、ここでは重ねて読まない。
        workspace.connectionChanged(online: false)
        workspace.connectionChanged(online: true)
        #expect(client.requests("ownStatus").count == reads + 1)
        // 読んでいた取得が失敗した。回線は戻っているので、もう 1 回だけ読む。
        client.heldKinds = []
        client.heldRequests.removeAll()
        await reading.value
        try await waitUntil { client.requests("ownStatus").count == reads + 2 }
        try await waitUntil { workspace.ownProfileFailed }
        try await Task.sleep(for: .milliseconds(200))
        #expect(client.requests("ownStatus").count == reads + 2)
        client.failingKinds.remove("ownStatus")
    }

    @Test("本人の設定を読んでいる間に本人メニューを開き、その取得が失敗したら、取得の後にもう 1 回だけ読む")
    func menuDuringReadRetriesAfterFailure() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, text("A"))
        client.failingKinds.insert("ownStatus")
        await workspace.loadOwnProfile()
        #expect(workspace.ownProfileFailed)
        let reads = client.requests("ownStatus").count
        client.heldKinds = ["ownStatus"]
        let reading = Task { await workspace.reloadOwnProfileIfStale() }
        try await waitUntil { client.requests("ownStatus").count == reads + 1 }
        // 読んでいる間に本人メニューをもう一度開いた。その取得を待ち、ここでは重ねて読まない。
        let menu = Task { await workspace.reloadOwnProfileIfStale() }
        try await Task.sleep(for: .milliseconds(50))
        #expect(client.requests("ownStatus").count == reads + 1)
        // 読んでいた取得が失敗した。メニューを開いた後も読めていないので、もう 1 回だけ読む。
        client.heldKinds = []
        client.heldRequests.removeAll()
        await reading.value
        await menu.value
        try await waitUntil { client.requests("ownStatus").count == reads + 2 }
        try await waitUntil { workspace.ownProfileFailed }
        try await Task.sleep(for: .milliseconds(200))
        #expect(client.requests("ownStatus").count == reads + 2)
        client.failingKinds.remove("ownStatus")
    }

    @Test("設定を読めた後の、名簿の新しい版による読み直しの間に本人メニューを開き、その読み直しが失敗したら、もう 1 回だけ読む")
    func menuDuringRereadRetriesAfterFailure() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, text("A"))
        await workspace.loadOwnProfile()
        #expect(workspace.presence.own.profileKnown)
        let reads = client.requests("ownStatus").count
        client.failingKinds.insert("ownStatus")
        client.heldKinds = ["ownStatus"]
        client.previewManualAway = true
        client.previewRev += 1
        try await sync(workspace)
        try await waitUntil { client.requests("ownStatus").count == reads + 1 }
        // 読み直しの間に本人メニューを開いた。その取得を待ち、ここでは重ねて読まない。
        let menu = Task { await workspace.reloadOwnProfileIfStale() }
        try await Task.sleep(for: .milliseconds(50))
        #expect(client.requests("ownStatus").count == reads + 1)
        // 読み直しが失敗した。メニューを開いた後なので、もう 1 回だけ読む。
        client.heldKinds = []
        client.heldRequests.removeAll()
        await menu.value
        try await waitUntil { client.requests("ownStatus").count == reads + 2 }
        try await waitUntil { workspace.ownProfileFailed }
        try await Task.sleep(for: .milliseconds(200))
        #expect(client.requests("ownStatus").count == reads + 2)
        client.failingKinds.remove("ownStatus")
    }

    @Test("設定を読めた後の、名簿の新しい版による読み直しの間に回線が戻り、その読み直しが失敗したら、もう 1 回だけ読む")
    func reconnectDuringRereadRetriesAfterFailure() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, text("A"))
        await workspace.loadOwnProfile()
        #expect(workspace.presence.own.profileKnown)
        let reads = client.requests("ownStatus").count
        client.failingKinds.insert("ownStatus")
        client.heldKinds = ["ownStatus"]
        client.previewManualAway = true
        client.previewRev += 1
        try await sync(workspace)
        try await waitUntil { client.requests("ownStatus").count == reads + 1 }
        // 読み直しの間に回線が切れて戻った。その取得を待ち、ここでは重ねて読まない。
        workspace.connectionChanged(online: false)
        workspace.connectionChanged(online: true)
        #expect(client.requests("ownStatus").count == reads + 1)
        // 読み直しが失敗した。回線は戻っているので、もう 1 回だけ読む。
        client.heldKinds = []
        client.heldRequests.removeAll()
        try await waitUntil { client.requests("ownStatus").count == reads + 2 }
        try await waitUntil { workspace.ownProfileFailed }
        try await Task.sleep(for: .milliseconds(200))
        #expect(client.requests("ownStatus").count == reads + 2)
        client.failingKinds.remove("ownStatus")
    }

    @Test("最初の本人のプロフィールの取得に失敗した後も、名簿の新しい版と回線の復帰で読み直し、それまで通知は「確認中…」と示す")
    func firstReadFailureRereads() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, text("A"))
        client.failingKinds.insert("ownStatus")
        await workspace.loadOwnProfile()
        #expect(workspace.ownProfileFailed)
        #expect(workspace.presence.own.notifications == .unknown)
        #expect(workspace.presence.own.notifications.label(now: .now) == "確認中…")
        // 名簿で新しい版が届いたら、最初の取得が失敗していても読み直す。
        client.failingKinds.remove("ownStatus")
        let reads = client.requests("ownStatus").count
        client.previewManualAway = true
        client.previewRev += 1
        try await sync(workspace)
        try await waitUntil { workspace.presence.own.profileKnown }
        #expect(client.requests("ownStatus").count == reads + 1)
        #expect(workspace.presence.own.manualAway == true)
        #expect(workspace.presence.own.notifications == .on)
    }

    @Test("最初の本人のプロフィールの取得に失敗した後、回線が戻ったら読み直し、タイムゾーンの設定も受け取る")
    func reconnectRereadsOwnProfile() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, text("A"))
        client.failingKinds.insert("ownStatus")
        await workspace.loadOwnProfile()
        #expect(workspace.ownProfileFailed)
        #expect(workspace.timeZone.setting == nil)
        client.failingKinds.remove("ownStatus")
        let reads = client.requests("ownStatus").count
        workspace.connectionChanged(online: false)
        #expect(client.requests("ownStatus").count == reads)
        workspace.connectionChanged(online: true)
        try await waitUntil { workspace.presence.own.profileKnown }
        #expect(client.requests("ownStatus").count == reads + 1)
        #expect(!workspace.ownProfileFailed)
        #expect(workspace.timeZone.setting == OwnTimeZone(name: "Asia/Tokyo", automatic: true))
    }

    @Test("本人のプロフィールを読めなければ、在席・通知の一時停止を保存しない")
    func presenceSaveNeedsOwnProfile() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, text("A"))
        client.failingKinds.insert("ownStatus")
        await workspace.loadOwnProfile()
        #expect(workspace.ownProfileFailed)
        #expect(!workspace.presence.own.profileKnown)
        let result = await workspace.presence.pauseNotifications(.hour1)
        #expect(result == .failed)
        #expect(client.requests("updateOwnPresence").isEmpty)
        // 読み直せたら、その版を添えて保存できる。
        client.failingKinds.remove("ownStatus")
        await workspace.loadOwnProfile()
        #expect(workspace.presence.own.profileKnown)
        let saved = await workspace.presence.pauseNotifications(.hour1)
        #expect(saved == .saved)
    }

    @Test("本人のプロフィールを読んでいる間に名簿の版が何度進んでも、読み終えた後の 1 回にまとめる")
    func shapeRevReadsAreCoalesced() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, text("A"))
        await workspace.loadOwnProfile()
        let reads = client.requests("ownStatus").count
        client.heldKinds = ["ownStatus"]
        client.previewRev += 1
        try await sync(workspace)
        try await waitUntil { client.requests("ownStatus").count == reads + 1 }
        // 読んでいる間に、さらに 2 回進む。
        client.previewManualAway = true
        client.previewRev += 1
        try await sync(workspace)
        client.previewRev += 1
        try await sync(workspace)
        #expect(client.requests("ownStatus").count == reads + 1)
        client.heldKinds = []
        client.heldRequests.removeAll()
        try await waitUntil { client.requests("ownStatus").count == reads + 2 && workspace.presence.settingsRev == client.previewRev }
        try await Task.sleep(for: .milliseconds(200))
        #expect(client.requests("ownStatus").count == reads + 2)
        #expect(workspace.presence.settingsRev == client.previewRev)
        #expect(workspace.presence.own.manualAway == true)
    }

    @Test("設定を開いたら版によらず本人のプロフィールを読む。保存の応答を使わなかったときの読み直しは、読んでいる間ならその後に 1 回だけ読む")
    func rereadsOwnProfileForSettings() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, text("A"))
        await workspace.loadOwnProfile()
        let reads = client.requests("ownStatus").count
        // 別の端末がタイムゾーンだけを変えた（版は進まない）。
        client.previewTimeZone = OwnTimeZone(name: "Europe/London", automatic: false)
        workspace.reloadOwnProfileForSettings()
        try await waitUntil { workspace.timeZone.setting == OwnTimeZone(name: "Europe/London", automatic: false) }
        #expect(client.requests("ownStatus").count == reads + 1)
        // 読んでいる間に 2 回求めても、読み終えた後の 1 回にまとめる。
        client.heldKinds = ["ownStatus"]
        workspace.timeZone.onSuperseded?()
        try await waitUntil { client.requests("ownStatus").count == reads + 2 }
        client.previewTimeZone = OwnTimeZone(name: "Asia/Kathmandu", automatic: false)
        workspace.timeZone.onSuperseded?()
        workspace.timeZone.onSuperseded?()
        #expect(client.requests("ownStatus").count == reads + 2)
        client.heldKinds = []
        client.heldRequests.removeAll()
        try await waitUntil { workspace.timeZone.setting?.name == "Asia/Kathmandu" }
        try await Task.sleep(for: .milliseconds(200))
        #expect(client.requests("ownStatus").count == reads + 3)
    }

    @Test("本人メニューを開いたときの読み直しと設定を開いたときの読み直しは、どちらが先でも 1 件の取得を共有する")
    func settingsAndMenuShareOwnProfileRead() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, text("A"))
        // 最初の取得に失敗し、本人メニューを開くと読み直す状態にする。
        client.failingKinds.insert("ownStatus")
        await workspace.loadOwnProfile()
        #expect(workspace.ownProfileFailed)
        client.failingKinds.remove("ownStatus")
        let reads = client.requests("ownStatus").count
        // 本人メニューを開いて読んでいる間に、設定を開いた。
        client.heldKinds = ["ownStatus"]
        let menu = Task { await workspace.reloadOwnProfileIfStale() }
        try await waitUntil { client.requests("ownStatus").count == reads + 1 }
        workspace.reloadOwnProfileForSettings()
        client.heldKinds = []
        client.heldRequests.removeAll()
        await menu.value
        try await Task.sleep(for: .milliseconds(200))
        #expect(client.requests("ownStatus").count == reads + 1)
        #expect(workspace.timeZone.setting != nil)
        // 逆に、設定を開いて読んでいる間に本人メニューを開いても、取得を増やさない。
        client.failingKinds.insert("ownStatus")
        workspace.reloadOwnProfileForSettings()
        try await waitUntil { workspace.ownProfileFailed }
        client.failingKinds.remove("ownStatus")
        let before = client.requests("ownStatus").count
        client.heldKinds = ["ownStatus"]
        workspace.reloadOwnProfileForSettings()
        try await waitUntil { client.requests("ownStatus").count == before + 1 }
        let opened = Task { await workspace.reloadOwnProfileIfStale() }
        client.heldKinds = []
        client.heldRequests.removeAll()
        await opened.value
        try await Task.sleep(for: .milliseconds(200))
        #expect(client.requests("ownStatus").count == before + 1)
    }

    @Test("この端末でステータスを保存した後も、通知の一時停止は保存の応答の版から保存でき、409 にならない")
    func presenceSaveAfterOwnStatusSave() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, text("A"))
        await workspace.loadOwnProfile()
        try await save(text("B"), client, workspace)
        #expect(workspace.presence.settingsRev == client.previewRev)
        let result = await workspace.presence.pauseNotifications(.hour1)
        #expect(result == .saved)
        #expect(client.previewDndUntil != nil)
    }

    @Test("本人のプロフィールの行は、受け入れた行より版が新しいときだけ使い、同じ版なら名簿の行を優先する")
    func receivesNewerProfileRows() {
        var tracker = OwnStatusTracker()
        let shape = UserStatusRow(OwnProfile(status: text("A"), rev: 3))
        tracker.receive(shape)
        // 同じ版の本人のプロフィールでは、名簿の行を保つ。
        let tie = tracker.receiveProfile(UserStatusRow(OwnProfile(status: text("A2"), rev: 3)))
        #expect(!tie)
        #expect(tracker.shown == shape)
        // 古い版・版のない応答（旧 API）は使わない。
        let older = tracker.receiveProfile(UserStatusRow(OwnProfile(status: text("Z"), rev: 2)))
        let legacy = tracker.receiveProfile(UserStatusRow(OwnProfile(status: text("Z"), rev: nil)))
        #expect(!older && !legacy)
        #expect(tracker.shown == shape && tracker.rev == 3)
        // 新しい版（ほかの端末のステータスを含む在席の保存の応答など）は、その値と版を使う。
        let newer = UserStatusRow(OwnProfile(status: text("B"), rev: 5))
        let accepted = tracker.receiveProfile(newer)
        #expect(accepted)
        #expect(tracker.shown == newer && tracker.rev == 5)
        // まだ名簿に届いていない、より新しい保存は表示を保つ。
        let saved = OwnProfile(status: text("C"), rev: 7)
        tracker.saved(saved)
        let between = tracker.receiveProfile(UserStatusRow(OwnProfile(status: text("B"), rev: 6)))
        #expect(between)
        #expect(tracker.shown == UserStatusRow(saved) && tracker.rev == 7)
    }

    @Test("開いた後に別の端末で変わっていたら、保存は 409 になり、サーバーの今の値を使い、その版から保存し直せる")
    func adoptsConflictingProfile() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, text("A"))
        // 編集を開いた時点の版。
        let baseRev = workspace.ownStatusRev
        let before = client.previewOwnProfile
        // 別の端末で D を保存したが、名簿にはまだ届かない。
        client.previewStatus = text("D")
        client.shapeOwnRow = before
        do {
            _ = try await client.updateStatus(text("B"), baseRev: baseRev)
            Issue.record("古い版からの保存が成功しました")
        } catch let conflict as ProfileConflict {
            // サーバーは上書きしない。
            #expect(client.previewStatus == text("D"))
            #expect(conflict.profile == client.previewOwnProfile)
            // 編集画面は、この値を入力と並べて示す。
            #expect(conflict.profile.status(at: .now) == text("D"))
            workspace.adoptOwnProfile(conflict.profile)
        }
        #expect(workspace.selfPerson.status(at: .now) == text("D"))
        #expect(workspace.ownStatusRev == client.previewRev)
        // 古い行が名簿に届いても、受け取った D のまま。
        try await sync(workspace)
        #expect(workspace.selfPerson.status(at: .now) == text("D"))
        // 確認した後、受け取った版から保存し直すと保存できる。
        try await save(text("B"), client, workspace)
        #expect(client.previewStatus == text("B"))
        #expect(workspace.selfPerson.status(at: .now) == text("B"))
        #expect(ProfileConflict.message.contains("もう一度保存"))
    }

    @Test("版のない保存済みの名簿の本人の行は表示にだけ使い、サーバーから本人の行が届くまで編集を開かない")
    func cachedRowIsDisplayOnly() async throws {
        let client = PreviewChatClient()
        client.previewStatus = text("D")
        // アプリ更新前に保存した名簿（版の列がない）には、別の端末で変える前の A が残っている。
        client.peopleFromCache = true
        client.shapeOwnRow = OwnProfile(status: text("A"), rev: nil)
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        await workspace.refresh()
        try await waitUntil { workspace.selfPerson.status_text == "A" }
        #expect(workspace.selfPerson.status(at: .now) == text("A"))
        #expect(workspace.ownStatusLoad != .known)
        #expect(workspace.ownStatusRev == nil)
        // サーバーから本人の行が届いたら、その値と版で編集を開ける。
        client.peopleFromCache = false
        client.shapeOwnRow = nil
        await workspace.retryOwnStatus()
        try await waitUntil { workspace.ownStatusLoad == .known }
        #expect(workspace.ownStatusLoad == .known)
        #expect(workspace.ownStatusRev == client.previewRev)
        #expect(workspace.selfPerson.status(at: .now) == text("D"))
    }

    @Test("409 で受け取った今のプロフィールは、未設定・期限切れを除いて編集画面に示す")
    func conflictProfileStatus() {
        let now = Self.expiry
        #expect(OwnProfile(status: text("会議中"), rev: 5).status(at: now) == text("会議中"))
        let later = UserStatus(emoji: "📅", text: "", expiresAt: now.addingTimeInterval(60))
        #expect(OwnProfile(status: later, rev: 5).status(at: now) == later)
        #expect(OwnProfile(status: UserStatus(emoji: "📅", text: "会議中", expiresAt: now), rev: 5).status(at: now) == nil)
        #expect(OwnProfile(status: .empty, rev: 5).status(at: now) == nil)
    }

    @Test("409 の今の値を入力に写すときは、押した時点で期限を判定し、期限切れなら未設定として写す")
    func conflictInputUsesPressTime() {
        let received = Self.expiry
        let profile = OwnProfile(status: UserStatus(emoji: "📅", text: "会議中", expiresAt: received.addingTimeInterval(60)), rev: 5)
        // 409 を受けた時点では期限内なので、本文・絵文字と「現在の期限を維持」を写す。
        #expect(UserStatusInput(profile.status(at: received)) == UserStatusInput(profile.status))
        #expect(UserStatusInput(profile.status(at: received)).expiry == .keep)
        // シートを開いたまま期限を過ぎてから押すと、競合欄と同じく未設定として写す。
        let pressed = received.addingTimeInterval(120)
        #expect(profile.status(at: pressed) == nil)
        let input = UserStatusInput(profile.status(at: pressed))
        #expect(input == UserStatusInput(nil))
        #expect(input.emoji.isEmpty && input.text.isEmpty && input.expiry == .never)
    }

    @Test("共有ユーザーに本人がいないときだけ本人のプロフィールを読み、同時に開いても 1 回だけ送る")
    func loadsOwnStatusWhenAbsentFromRoster() async throws {
        let listed = PreviewChatClient()
        let listedWorkspace = WorkspaceStore(client: listed, user: listed.currentUser, recentEmojiDefaults: nil)
        await listedWorkspace.refresh()
        try await waitUntil { listedWorkspace.people[listed.currentUser.id] != nil }
        await listedWorkspace.loadOwnStatusIfMissing()
        #expect(listed.requests("ownStatus").isEmpty)

        let client = PreviewChatClient()
        client.listsCurrentUser = false
        let saved = UserStatus(emoji: "🏠", text: "在宅", expiresAt: nil)
        client.previewStatus = saved
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        // 共有ユーザーを取得する前は読まず、本人の値は読み込み中（未設定ではない）として編集を開かない。
        await workspace.loadOwnStatusIfMissing()
        #expect(client.requests("ownStatus").isEmpty)
        #expect(workspace.ownStatusLoad == .loading)
        await workspace.refresh()
        try await waitUntil { workspace.ownRowMissing }
        #expect(workspace.ownRowMissing)
        #expect(workspace.ownStatusLoad == .loading)
        // プロフィールと編集の入口から同時に読んでも、要求は 1 件にまとめる。
        client.heldKinds = ["ownStatus"]
        let profile = Task { await workspace.loadOwnStatusIfMissing() }
        let editor = Task { await workspace.loadOwnStatusIfMissing() }
        try await waitUntil { !client.requests("ownStatus").isEmpty }
        try await Task.sleep(for: .milliseconds(100))
        #expect(client.requests("ownStatus").count == 1)
        #expect(workspace.ownStatusLoad == .loading)
        client.heldRequests.removeAll()
        await profile.value
        await editor.value
        #expect(workspace.ownStatusLoad == .known)
        #expect(workspace.selfPerson.status(at: .now) == saved)
        #expect(workspace.ownStatusRev == client.previewRev)
        // 名簿を取り直しても表示を保ち、同じセッションでは読み直さない。
        try await sync(workspace)
        #expect(workspace.selfPerson.status(at: .now) == saved)
        await workspace.loadOwnStatusIfMissing()
        #expect(client.requests("ownStatus").count == 1)
    }

    @Test("名簿に本人の行がない間は、設定を読めた後でも、本人メニューを開いたときと回線が戻ったときに読み直す")
    func ownRowMissingRereadsOnMenuAndReconnect() async throws {
        let client = PreviewChatClient()
        client.listsCurrentUser = false
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        await workspace.refresh()
        try await waitUntil { workspace.ownRowMissing }
        await workspace.loadOwnProfile()
        #expect(workspace.presence.own.profileKnown)
        let reads = client.requests("ownStatus").count
        // 別の端末が手動の離席にした。名簿に本人の行がないので、版では知れない。
        client.previewManualAway = true
        client.previewRev += 1
        await workspace.reloadOwnProfileIfStale()
        #expect(client.requests("ownStatus").count == reads + 1)
        #expect(workspace.presence.own.manualAway == true)
        client.previewManualAway = false
        client.previewRev += 1
        workspace.connectionChanged(online: false)
        workspace.connectionChanged(online: true)
        try await waitUntil { workspace.presence.own.manualAway == false }
        #expect(client.requests("ownStatus").count == reads + 2)
        // 名簿に本人の行があれば、設定が分かっている間は読み直さない（名簿の版で知る）。
        let listed = PreviewChatClient()
        let listedWorkspace = try await loadedWorkspace(listed, text("A"))
        await listedWorkspace.loadOwnProfile()
        let listedReads = listed.requests("ownStatus").count
        await listedWorkspace.reloadOwnProfileIfStale()
        listedWorkspace.connectionChanged(online: false)
        listedWorkspace.connectionChanged(online: true)
        try await Task.sleep(for: .milliseconds(100))
        #expect(listed.requests("ownStatus").count == listedReads)
    }

    @Test("名簿に本人の行があって設定を読めた後に、本人の行がなくなったら（最後のチャンネルを抜けた）、本人メニューを開いたときに読み直す")
    func ownRowDisappearedRereads() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, text("A"))
        await workspace.loadOwnProfile()
        #expect(!workspace.ownRowMissing)
        let reads = client.requests("ownStatus").count
        // 名簿にある間は、設定が分かっていれば読み直さない（名簿の版で知る）。
        await workspace.reloadOwnProfileIfStale()
        #expect(client.requests("ownStatus").count == reads)
        // 最後のチャンネルを抜けて、名簿から本人の行がなくなった。その後に別の端末が手動の離席にした。
        client.listsCurrentUser = false
        try await sync(workspace)
        try await waitUntil { workspace.ownRowMissing }
        client.previewManualAway = true
        client.previewRev += 1
        await workspace.reloadOwnProfileIfStale()
        #expect(client.requests("ownStatus").count == reads + 1)
        #expect(workspace.presence.own.manualAway == true)
    }

    @Test("本人のプロフィールを読めなければ、未設定ではなく失敗として編集を開かず、再読み込みで読み直す")
    func ownStatusFailureOffersRetry() async throws {
        let client = PreviewChatClient()
        client.listsCurrentUser = false
        let saved = UserStatus(emoji: "🏠", text: "在宅", expiresAt: nil)
        client.previewStatus = saved
        client.failingKinds = ["ownStatus"]
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        await workspace.refresh()
        try await waitUntil { workspace.ownRowMissing }
        await workspace.loadOwnStatusIfMissing()
        #expect(workspace.ownStatusLoad == .failed)
        #expect(workspace.ownStatusRev == nil)
        client.failingKinds = []
        await workspace.retryOwnStatus()
        #expect(workspace.ownStatusLoad == .known)
        #expect(workspace.selfPerson.status(at: .now) == saved)
        #expect(client.requests("ownStatus").count == 2)
    }

    @Test("共有ユーザーを読めず本人の値が分からなければ失敗として示し、再読み込みで名簿を読み直す")
    func rosterFailureOffersRetry() async throws {
        let client = PreviewChatClient()
        let saved = UserStatus(emoji: "🏠", text: "在宅", expiresAt: nil)
        client.previewStatus = saved
        client.failingKinds = ["people"]
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        await workspace.refresh()
        try await waitUntil { workspace.ownStatusLoad == .failed }
        #expect(workspace.ownStatusLoad == .failed)
        client.failingKinds = []
        await workspace.retryOwnStatus()
        try await waitUntil { workspace.ownStatusLoad == .known }
        #expect(workspace.ownStatusLoad == .known)
        #expect(workspace.selfPerson.status(at: .now) == saved)
        // 共有ユーザーに本人がいるので、本人のプロフィールは読まない。
        #expect(client.requests("ownStatus").isEmpty)
    }

    @Test("共有ユーザーの取得を引き渡す前に同期が失敗し、本人の値が分からなければ失敗として示し、再読み込みで読み直す")
    func syncFailureBeforeRosterOffersRetry() async throws {
        let client = PreviewChatClient()
        client.previewStatus = text("A")
        client.failingKinds = ["channels"]
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        await workspace.refresh()
        #expect(workspace.ownStatusLoad == .failed)
        client.failingKinds = []
        await workspace.retryOwnStatus()
        try await waitUntil { workspace.ownStatusLoad == .known }
        #expect(workspace.ownStatusLoad == .known)
        #expect(workspace.selfPerson.status(at: .now) == text("A"))
    }

    @Test("全件名簿が新しい版を返し、後から始めた共有ユーザーの取得が古い版を先に返しても、全件名簿の版を失わない")
    func directoryKeepsNewerOwnRevision() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, text("A"))
        let id = client.currentUser.id
        let before = client.previewOwnProfile
        // 別の端末で D を保存した。全件名簿の取得は D を読むが、応答が遅れる。
        client.previewStatus = text("D")
        client.heldKinds = ["directory"]
        let directory = Task { await workspace.loadDirectory() }
        try await waitUntil { !client.requests("directory").isEmpty }
        let held = try #require(client.requests("directory").last)
        client.heldKinds = []
        // その後に始めた共有ユーザーの取得は、Shape の反映が遅れて A を先に返す。
        client.shapeOwnRow = before
        try await sync(workspace)
        #expect(workspace.selfPerson.status(at: .now) == text("A"))
        // 全件名簿の D が後から届いたら、共有ユーザーの A を重ねても D を使う。
        client.heldRequests.remove(held)
        await directory.value
        #expect(workspace.selfPerson.status(at: .now) == text("D"))
        #expect(workspace.directory?[id]?.status(at: .now) == text("D"))
        #expect(workspace.ownStatusRev == client.previewRev)
    }

    @Test("名簿にいない人は、名簿の初回の同期までは読まずに待ち、同期の後も名簿にいなければプロフィールを 1 回読む。失敗したら再読み込みで読み直す")
    func memberOutsideRosterReadsProfile() async throws {
        let client = PreviewChatClient()
        let aoi = "99999999-9999-4999-8999-999999999999"
        client.hiddenFromShared = [aoi]
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        // 共通のチャンネルを離れた人の、個別に取得した行（ステータスの項目はない）。
        let fetched = Person(id: aoi, user_name: "aoi", display_name: "あおい")
        // 名簿の初回の同期の前は、読み込み中として何も読まない。
        #expect(workspace.memberStatusLoad(fetched) == .loading)
        #expect(!workspace.memberNeedsProfile(fetched))
        await workspace.loadMemberProfile(fetched)
        #expect(client.requests("memberProfile").isEmpty)
        // 同期の後も名簿にいないので、読む。失敗したら失敗として示し、自動では読み直さない。
        await workspace.refresh()
        try await waitUntil { workspace.peopleSynced }
        #expect(workspace.memberNeedsProfile(fetched))
        client.failingKinds = ["memberProfile"]
        await workspace.loadMemberProfile(fetched)
        #expect(workspace.memberStatusLoad(fetched) == .failed)
        #expect(!workspace.memberNeedsProfile(fetched))
        await workspace.loadMemberProfile(fetched)
        #expect(client.requests("memberProfile").count == 1)
        // 再読み込みで読み直し、読めた値で補う。読めた後は読まない。
        client.failingKinds = []
        await workspace.loadMemberProfile(fetched, retry: true)
        #expect(workspace.memberStatusLoad(fetched) == .known)
        #expect(workspace.statusRow(fetched).status_text == "在宅勤務")
        #expect(workspace.statusRow(fetched).display_name == "あおい")
        await workspace.loadMemberProfile(fetched)
        #expect(client.requests("memberProfile").count == 2)
        // 全件名簿は読まない。閉じたら読んだ値を捨てる。
        #expect(client.requests("directory").isEmpty)
        workspace.forgetMemberProfile(id: aoi)
        #expect(workspace.memberStatusLoad(fetched) == .loading)
    }

    @Test("名簿の初回の同期に失敗したら、名簿にいない人の詳細は失敗を示し、再読み込みで名簿を取り直してからプロフィールを読む")
    func memberDetailRetriesFailedFirstSync() async throws {
        let client = PreviewChatClient()
        let aoi = "99999999-9999-4999-8999-999999999999"
        client.hiddenFromShared = [aoi]
        client.failingKinds = ["people"]
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        let fetched = Person(id: aoi, user_name: "aoi", display_name: "あおい")
        await workspace.refresh()
        try await waitUntil { workspace.memberStatusLoad(fetched) == .failed }
        #expect(workspace.memberStatusLoad(fetched) == .failed)
        #expect(!workspace.memberNeedsProfile(fetched))
        #expect(client.requests("memberProfile").isEmpty)
        // 再読み込みは、共有ユーザーの取得をやり直す。同期の後も名簿にいないので、詳細の取得のキーが変わり、プロフィールを読む。
        client.failingKinds = []
        let fetches = client.requests("people").count
        await workspace.retryMemberStatus(fetched)
        try await waitUntil { workspace.peopleSynced }
        #expect(client.requests("people").count == fetches + 1)
        #expect(workspace.memberNeedsProfile(fetched))
        await workspace.loadMemberProfile(fetched)
        #expect(workspace.memberStatusLoad(fetched) == .known)
        #expect(workspace.statusRow(fetched).status_text == "在宅勤務")
    }

    @Test("名簿の取得に失敗した更新がグループ DM のメンバーを待つ間に再読み込みを押したら、その更新の後に名簿を 1 回だけ取り直す")
    func retryDuringRefreshRunsAfterIt() async throws {
        let client = PreviewChatClient()
        let sakura = "44444444-4444-4444-8444-444444444444"
        let aoi = "99999999-9999-4999-8999-999999999999"
        _ = try await client.directMessage(userIDs: [sakura, aoi], encrypted: false)
        client.hiddenFromShared = [aoi]
        client.failingKinds = ["people"]
        client.heldKinds = ["dmMemberships"]
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        let fetched = Person(id: aoi, user_name: "aoi", display_name: "あおい")
        let first = Task { await workspace.refresh() }
        try await waitUntil { workspace.memberStatusLoad(fetched) == .failed && !client.requests("dmMemberships").isEmpty }
        #expect(workspace.memberStatusLoad(fetched) == .failed)
        #expect(workspace.loading)
        // 更新はまだグループ DM のメンバーを待っている。ここで押しても名簿は取得せず、失敗の表示も残す。
        client.failingKinds = []
        client.heldKinds = []
        let fetches = client.requests("people").count
        await workspace.retryMemberStatus(fetched)
        #expect(client.requests("people").count == fetches)
        #expect(workspace.memberStatusLoad(fetched) == .failed)
        // 応答が届いて更新が終わったら、名簿を 1 回だけ取り直す。
        client.heldRequests.removeAll()
        await first.value
        try await waitUntil { workspace.peopleSynced }
        #expect(workspace.peopleSynced)
        try await Task.sleep(for: .milliseconds(300))
        #expect(client.requests("people").count == fetches + 1)
        #expect(workspace.memberNeedsProfile(fetched))
    }

    @Test("投稿の作者として補った行（ステータスなし）しかない人は、共有ユーザーの行として扱わず、プロフィールを読んでそのステータスを示す")
    func authorRowStillReadsProfile() async throws {
        let client = PreviewChatClient()
        let aoi = "99999999-9999-4999-8999-999999999999"
        client.hiddenFromShared = [aoi]
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        await workspace.refresh()
        try await waitUntil { workspace.peopleSynced }
        // 共通のチャンネルを離れた人の投稿を表示し、作者を `GET /api/users/{id}` で補った。
        let message = Message(id: UUID().uuidString, user_id: aoi, channel_id: "c", content: "こんにちは", created_at: "2026-11-18 09:00:00")
        await workspace.resolveAuthors(in: [message])
        let author = try #require(workspace.people[aoi])
        #expect(author.status_text.isEmpty)
        #expect(workspace.sharedPerson(aoi) == nil)
        #expect(workspace.memberNeedsProfile(author))
        await workspace.loadMemberProfile(author)
        #expect(client.requests("memberProfile").count == 1)
        #expect(workspace.memberStatusLoad(author) == .known)
        #expect(workspace.statusRow(author).status_text == "在宅勤務")
        #expect(workspace.statusRow(author).display_name == "あおい")
    }

    @Test("詳細を開いた時点で共有ユーザーにいた人の取得に失敗し、表示中に共有ユーザーから外れたら、名簿にいない相手として読み直し、失敗なら再読み込みを示す")
    func memberLeavingSharedRosterReadsProfile() async throws {
        let client = PreviewChatClient()
        let sakura = "44444444-4444-4444-8444-444444444444"
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        await workspace.refresh()
        try await waitUntil { workspace.people[sakura] != nil }
        let shown = Person(id: sakura, user_name: "sakura", display_name: "さくら")
        // 開いた時点では共有ユーザーにいる。タイムゾーンのために読むが失敗した。ステータスは名簿の値を示す。
        client.failingKinds = ["memberProfile"]
        await workspace.loadMemberProfile(shown)
        #expect(workspace.memberStatusLoad(shown) == .known)
        #expect(workspace.memberTimeZoneLoad(shown) == .failed)
        #expect(!workspace.memberNeedsProfile(shown))
        // 表示中に共有ユーザーから外れた。名簿にいない相手として読み直すが失敗し、ステータスも分からないので再読み込みを示す。
        client.hiddenFromShared = [sakura]
        try await sync(workspace)
        #expect(workspace.people[sakura] == nil)
        try await waitUntil { client.requests("memberProfile").count == 2 && workspace.memberStatusLoad(shown) == .failed }
        client.failingKinds = []
        await workspace.retryMemberStatus(shown)
        #expect(!workspace.memberNeedsProfile(shown))
        #expect(client.requests("memberProfile").count == 3)
        #expect(workspace.statusRow(shown).status_text == "昼休み")
        #expect(workspace.memberTimeZone(shown) == "Asia/Tokyo")
    }

    @Test("名簿にいる間に読んだ相手が表示中に名簿から外れたら、読んだ値を捨てて読み直し、閲覧できなければ失敗と示す")
    func memberLeavingRosterDropsReadProfile() async throws {
        let client = PreviewChatClient()
        let sakura = "44444444-4444-4444-8444-444444444444"
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        await workspace.refresh()
        try await waitUntil { workspace.people[sakura] != nil }
        let shown = Person(id: sakura, user_name: "sakura", display_name: "さくら")
        await workspace.loadMemberProfile(shown)
        #expect(workspace.memberTimeZone(shown) == "Asia/Tokyo")
        // 最後の共通チャンネルを離れ、閲覧できなくなった。
        client.failingKinds = ["memberProfile"]
        client.hiddenFromShared = [sakura]
        try await sync(workspace)
        try await waitUntil { client.requests("memberProfile").count == 2 && workspace.memberStatusLoad(shown) == .failed }
        #expect(workspace.memberTimeZone(shown) == nil)
    }

    @Test("全件名簿を読んだ後でも、詳細の相手が共有名簿から外れたら古い全件名簿の行を使わず読み直し、閲覧できなければステータスも現地時刻も示さない。開き直しても、全件名簿を取り直すまで使わない")
    func memberLeavingRosterIgnoresStaleDirectory() async throws {
        let client = PreviewChatClient()
        let sakura = "44444444-4444-4444-8444-444444444444"
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        await workspace.refresh()
        try await waitUntil { workspace.people[sakura] != nil }
        // 「新しい DM」で全件名簿を読んだ。
        await workspace.loadDirectory()
        let shown = Person(id: sakura, user_name: "sakura", display_name: "さくら")
        await workspace.loadMemberProfile(shown)
        #expect(workspace.memberTimeZone(shown) == "Asia/Tokyo")
        // 最後の共通チャンネルを離れ、閲覧できなくなった。全件名簿は取り直していないので、さくらの行が残っている。
        client.failingKinds = ["memberProfile"]
        client.hiddenFromShared = [sakura]
        try await sync(workspace)
        try await waitUntil { client.requests("memberProfile").count == 2 && workspace.memberStatusLoad(shown) == .failed }
        #expect(workspace.memberTimeZone(shown) == nil)
        #expect(workspace.statusRow(shown).status_text.isEmpty)
        // 閉じて開き直しても、古い全件名簿の行は使わない。読み直しが拒否されたら失敗と示す。
        workspace.forgetMemberProfile(id: sakura)
        #expect(workspace.memberStatusLoad(shown) != .known)
        await workspace.loadMemberProfile(shown)
        #expect(client.requests("memberProfile").count == 3)
        #expect(workspace.memberStatusLoad(shown) == .failed)
        #expect(workspace.statusRow(shown).status_text.isEmpty)
        // 取り直した全件名簿にいれば、閲覧できると確かめたので、全件名簿の行を使う。
        workspace.forgetMemberProfile(id: sakura)
        await workspace.loadDirectory()
        #expect(workspace.memberStatusLoad(shown) == .known)
    }

    @Test("詳細を閉じている間に相手が共有名簿から外れても、開いたときに古い全件名簿の行を使わず、閲覧できなければステータスを示さない")
    func memberLeavingWhileClosedIgnoresStaleDirectory() async throws {
        let client = PreviewChatClient()
        let sakura = "44444444-4444-4444-8444-444444444444"
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        await workspace.refresh()
        try await waitUntil { workspace.people[sakura] != nil }
        await workspace.loadDirectory()
        // メンバー一覧が持っている行（ステータスつき）。
        let held = try #require(workspace.people[sakura])
        #expect(!held.status_text.isEmpty)
        // 詳細を開かないまま、最後の共通チャンネルを離れ、閲覧できなくなった。
        client.failingKinds = ["memberProfile"]
        client.hiddenFromShared = [sakura]
        try await sync(workspace)
        #expect(client.requests("memberProfile").isEmpty)
        #expect(workspace.statusRow(held).status_text.isEmpty)
        #expect(workspace.memberStatusLoad(held) != .known)
        await workspace.loadMemberProfile(held)
        #expect(workspace.memberStatusLoad(held) == .failed)
        #expect(workspace.statusRow(held).status_text.isEmpty)
    }

    @Test("詳細を閉じた後は、相手が共有名簿に戻ってまた外れても読み直さない")
    func closedDetailDoesNotRereadAfterRejoin() async throws {
        let client = PreviewChatClient()
        let sakura = "44444444-4444-4444-8444-444444444444"
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        await workspace.refresh()
        try await waitUntil { workspace.people[sakura] != nil }
        let shown = Person(id: sakura, user_name: "sakura", display_name: "さくら")
        await workspace.loadMemberProfile(shown)
        client.hiddenFromShared = [sakura]
        try await sync(workspace)
        try await waitUntil { client.requests("memberProfile").count == 2 }
        workspace.forgetMemberProfile(id: sakura)
        // 戻って、また外れた。詳細は閉じているので読まない。
        client.hiddenFromShared = []
        try await sync(workspace)
        client.hiddenFromShared = [sakura]
        try await sync(workspace)
        #expect(client.requests("memberProfile").count == 2)
        // 次に開いたときは、新しく読む。
        #expect(workspace.memberNeedsProfile(shown))
    }

    @Test("名簿から外れた相手の読み直しは同期的に始め、直後に詳細を閉じたら取り消して値を残さない")
    func closingDetailCancelsLeftMemberReread() async throws {
        let client = PreviewChatClient()
        let sakura = "44444444-4444-4444-8444-444444444444"
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        await workspace.refresh()
        try await waitUntil { workspace.people[sakura] != nil }
        let shown = Person(id: sakura, user_name: "sakura", display_name: "さくら")
        await workspace.loadMemberProfile(shown)
        #expect(client.requests("memberProfile").count == 1)
        // 名簿から外れた変化を反映した直後（読み直しを始めた直後）に、詳細を閉じた。
        var closed = false
        workspace.onPeopleChanged = { [weak workspace] in
            guard let workspace, !closed, workspace.people[sakura] == nil else { return }
            closed = true
            workspace.forgetMemberProfile(id: sakura)
        }
        client.hiddenFromShared = [sakura]
        try await sync(workspace)
        #expect(closed)
        #expect(workspace.memberTimeZone(shown) == nil)
        #expect(workspace.memberNeedsProfile(shown))
    }

    @Test("解除がサーバーで確定した後に解除を再試行して 409 になったら、解除済みと示す。別の値が保存されていたら共通の文言にする")
    func clearRetryConflict() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, text("A"))
        let baseRev = workspace.ownStatusRev
        // 1 回目の解除はサーバーで確定したが、応答が期限に間に合わなかった。
        _ = try await client.updateStatus(.empty, baseRev: baseRev)
        do {
            _ = try await client.updateStatus(.empty, baseRev: baseRev)
            Issue.record("同じ版の解除が成功しました")
        } catch let conflict as ProfileConflict {
            let server = conflict.profile.status(at: .now)
            #expect(server == nil)
            #expect(UserStatusSaveMessage.conflictText(request: .empty, server: server) == UserStatusSaveMessage.alreadyCleared)
        }
        // 別の端末で D が保存されていたら、解除済みとは示さない。通常の編集の 409 も共通の文言にする。
        #expect(UserStatusSaveMessage.conflictText(request: .empty, server: text("D")) == ProfileConflict.message)
        #expect(UserStatusSaveMessage.conflictText(request: text("B"), server: nil) == ProfileConflict.message)
        // 解除を送って 409 になった後の入力は空にする（解除前の A を新しい版で保存し直さない）。
        #expect(UserStatusInput.afterConflict(request: .empty) == UserStatusInput(nil))
        #expect(UserStatusInput.afterConflict(request: text("B")) == nil)
    }

    /// 取り消しに応じない処理を、テストが解放するまで止めておく。解放した後に待ち始めた処理は止めない。
    @MainActor private final class Gate {
        private var continuation: CheckedContinuation<Void, Never>?
        private(set) var waiting = false
        private(set) var released = false
        var finished = false

        func wait() async {
            guard !released else { return }
            waiting = true
            await withCheckedContinuation { continuation = $0 }
        }

        func release() {
            released = true
            continuation?.resume()
            continuation = nil
        }
    }

    private enum DeadlineOutcome: Sendable {
        case returned((any Error)?)
        case testTimedOut
    }

    @Test("保存の待ちは期限で打ち切り、処理が取り消しに応じなくても期限で戻る")
    func saveDeadline() async throws {
        #expect(NativeChatClient.statusSaveTimeout == .seconds(15))
        let gate = Gate()
        let run = Task { @MainActor () -> (any Error)? in
            do {
                _ = try await RequestDeadline.run(.milliseconds(200)) { () async throws -> Int in
                    // 共有のトークン更新を待つ場合のように、取り消しに応じない処理。テストが解放するまで止まる。
                    await gate.wait()
                    gate.finished = true
                    return 1
                }
                return nil
            } catch {
                return error
            }
        }
        // テスト側にも独立した期限を置く。RequestDeadline が処理の終わりを待つよう壊れても、処理を解放してから失敗にする。
        let outcome = await withTaskGroup(of: DeadlineOutcome.self) { group in
            group.addTask { .returned(await run.value) }
            group.addTask {
                try? await Task.sleep(for: .seconds(3))
                return .testTimedOut
            }
            let first = await group.next() ?? .testTimedOut
            if case .returned = first {
                // 期限で戻った時点で、処理はまだ止まったまま。
                #expect(gate.waiting)
                #expect(!gate.finished)
            }
            // どちらの経路でも処理を解放し、残りの子タスクを終える。
            gate.release()
            group.cancelAll()
            return first
        }
        switch outcome {
        case .returned(let error):
            #expect((error as? URLError)?.code == .timedOut)
        case .testTimedOut:
            Issue.record("RequestDeadline が期限で戻りませんでした")
        }
        try await waitUntil { gate.finished }
        #expect(gate.finished)
        // 期限内に終われば、その結果を返す。
        #expect(try await RequestDeadline.run(.seconds(5)) { 7 } == 7)
    }

    @Test("ステータスの編集は、本人の値が分かってから、開いた時点の値と版でルートのシートとして開く")
    func opensEditorAtWorkspaceLevel() async throws {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        workspace.openStatusEditor(current: nil)
        let closed = workspace.presentedSheet == nil
        #expect(closed)
        await workspace.refresh()
        try await waitUntil { workspace.ownStatusLoad == .known }
        let current = workspace.selfPerson.status(at: .now)
        workspace.openStatusEditor(current: current)
        guard case .userStatus(let opened, let baseRev)? = workspace.presentedSheet else {
            Issue.record("編集が開きませんでした")
            return
        }
        #expect(opened == client.previewStatus)
        #expect(baseRev == client.previewRev)
        #expect(workspace.presentedSheet?.id == "user-status")
    }

    @Test("名簿の外の行も、表示している間はその期限で共有タイマーが判定し直し、外したら数えない")
    func timerCoversRowsOutsideRoster() async throws {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        func outsider(expiring at: Date) -> Person {
            Person(id: "outside", user_name: "outside", display_name: "外の人", status_text: "会議中",
                   status_expires_at: Date.ISO8601FormatStyle(includingFractionalSeconds: true).format(at))
        }
        let shown = UUID()
        let expiry = Date.now.addingTimeInterval(0.4)
        let row = outsider(expiring: expiry)
        #expect(row.status(at: workspace.statusNow) != nil)
        workspace.showStatusRows([row], id: shown)
        try await waitUntil { workspace.statusNow >= expiry }
        #expect(row.status(at: workspace.statusNow) == nil)
        workspace.hideStatusRows(id: shown)
        // 外した行の期限では起こさない。
        let hidden = UUID()
        let before = workspace.statusNow
        workspace.showStatusRows([outsider(expiring: Date.now.addingTimeInterval(0.3))], id: hidden)
        workspace.hideStatusRows(id: hidden)
        try await Task.sleep(for: .milliseconds(600))
        #expect(workspace.statusNow == before)
    }

    @Test("名簿の外の行を表示するか、名簿の行を表示するかは、画面と期限の監視で同じ順（共有名簿、全件名簿）で決める")
    func watcherFollowsDisplayedRow() async throws {
        let client = PreviewChatClient()
        // 本人は共有名簿にいないが、全件名簿にはいる。
        client.listsCurrentUser = false
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        let id = client.currentUser.id
        await workspace.refresh()
        try await waitUntil { workspace.ownRowMissing }
        // 全件名簿の取得前は、メンバー一覧の行を表示し、その期限を監視する。
        var listed = Person(id: id, user_name: "you", display_name: "あなた", status_text: "移動中",
                            status_expires_at: Date.ISO8601FormatStyle(includingFractionalSeconds: true).format(Date.now.addingTimeInterval(0.3)))
        #expect(workspace.statusRow(listed) == listed)
        let list = UUID()
        workspace.showStatusRows([listed], id: list)
        let expiry = try #require(listed.statusExpiresAt)
        try await waitUntil { workspace.statusNow >= expiry }
        #expect(workspace.statusNow >= expiry)
        workspace.hideStatusRows(id: list)
        // 全件名簿が届いたら、画面は名簿の行を表示し、監視もメンバー一覧の行では起こさない。
        await workspace.loadDirectory()
        #expect(workspace.directory?[id] != nil)
        listed.status_expires_at = Date.ISO8601FormatStyle(includingFractionalSeconds: true).format(Date.now.addingTimeInterval(0.3))
        // 名簿の行（期限は 2099 年）を表示する。
        #expect(workspace.statusRow(listed).status_expires_at != listed.status_expires_at)
        #expect(workspace.statusRow(listed).status(at: .now) == client.previewStatus)
        let before = workspace.statusNow
        workspace.showStatusRows([listed], id: list)
        try await Task.sleep(for: .milliseconds(600))
        #expect(workspace.statusNow == before)
        workspace.hideStatusRows(id: list)
    }

    @Test("全件名簿にだけいる人は、表示名などは取得したメンバーの行を使い、ステータスだけを全件名簿から補う")
    func statusRowKeepsFetchedMemberFields() async throws {
        let client = PreviewChatClient()
        let aoi = "99999999-9999-4999-8999-999999999999"
        client.hiddenFromShared = [aoi]
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        await workspace.refresh()
        await workspace.loadDirectory()
        let listed = try #require(workspace.directory?[aoi])
        #expect(workspace.people[aoi] == nil)
        // 全件名簿を読んだ後に表示名が変わり、チャンネル詳細で個別に取り直した行（ステータスの項目はない）。
        let fetched = Person(id: aoi, user_name: "aoi", display_name: "あおい（新）")
        let shown = workspace.statusRow(fetched)
        #expect(shown.display_name == "あおい（新）")
        #expect(shown.status_text == listed.status_text && shown.status_emoji == listed.status_emoji)
        #expect(shown.status_expires_at == listed.status_expires_at && shown.profile_rev == listed.profile_rev)
        // 共有名簿にいる人は、共有名簿の行をそのまま使う。
        let sakura = "44444444-4444-4444-8444-444444444444"
        let shared = try #require(workspace.people[sakura])
        #expect(workspace.statusRow(Person(id: sakura, user_name: "sakura", display_name: "古い名前")) == shared)
        // どちらにもいない人は、持っている行のまま。
        let outsider = Person(id: "outside", user_name: "outside", display_name: "外の人", status_text: "会議中")
        #expect(workspace.statusRow(outsider) == outsider)
    }

    @Test("期限切れ → オフラインの失敗 → 409 と続いても、409 では更新の原因を断定しない")
    func saveFailureMessages() async throws {
        let client = PreviewChatClient()
        let workspace = try await loadedWorkspace(client, .empty)
        let baseRev = workspace.ownStatusRev
        // 1 回目の保存はサーバーで確定したが、応答が期限に間に合わなかった。
        _ = try await client.updateStatus(text("B"), baseRev: baseRev)
        #expect(UserStatusSaveMessage.text(for: URLError(.timedOut)) == UserStatusSaveMessage.timedOut)
        #expect(UserStatusSaveMessage.timedOut.contains("保存されているかもしれません"))
        // 再試行はオフラインで失敗した。
        #expect(UserStatusSaveMessage.text(for: URLError(.notConnectedToInternet)) == UserStatusSaveMessage.failed)
        // 接続が戻り、同じ版で保存すると 409 になる。届いていたのは自分の先の保存だけでも、原因は断定しない。
        do {
            _ = try await client.updateStatus(text("B"), baseRev: baseRev)
            Issue.record("同じ版の保存が成功しました")
        } catch {
            let message = UserStatusSaveMessage.text(for: error)
            #expect(error is ProfileConflict)
            #expect(message == ProfileConflict.message)
            #expect(message == "保存されているプロフィールが、この編集で読み込んだものより新しくなっていました。現在の値を確かめて、もう一度保存してください。")
            #expect(message?.contains("別の") == false)
            #expect(message?.contains("編集中に") == false)
        }
        #expect(UserStatusSaveMessage.text(for: ZooError.rejected(400, "Status expiry must be in the future")) == UserStatusSaveMessage.pastExpiry)
        #expect(UserStatusSaveMessage.text(for: ZooError.expiredSession) == nil)
    }

    @Test("編集中に維持する期限が来たら、「現在の期限を維持」を選択肢から外し、「30分後」で保存する")
    func keepFallsBackWhenItPasses() {
        let keep = Self.expiry
        let before = keep.addingTimeInterval(-1)
        #expect(UserStatusExpiry.options(keep: keep, now: before).first == .keep)
        #expect(UserStatusExpiry.keep.effective(keep: keep, now: before) == .keep)
        #expect(!UserStatusExpiry.options(keep: keep, now: keep).contains(.keep))
        #expect(UserStatusExpiry.keep.effective(keep: keep, now: keep) == .minutes30)
        #expect(!UserStatusExpiry.options(keep: nil, now: before).contains(.keep))
        // ほかの選択肢は変えない。
        #expect(UserStatusExpiry.never.effective(keep: keep, now: keep) == .never)
        #expect(UserStatusExpiry.custom.effective(keep: nil, now: keep) == .custom)
    }

    @Test("開いた時点では期限内でも、最初に描くまでに期限が来ていたら、「現在の期限を維持」を選択肢にも選択にも残さない")
    func keepPassedBeforeFirstRender() {
        let opened = Self.expiry.addingTimeInterval(-1)
        let status = UserStatus(emoji: "", text: "会議中", expiresAt: Self.expiry)
        // 開いた時点の入力は「現在の期限を維持」。
        let input = UserStatusInput(status)
        #expect(input.expiry == .keep)
        #expect(UserStatusExpiry.options(keep: Self.expiry, now: opened).contains(.keep))
        // 最初の描画（`onChange(initial: true)`）の時点では期限が来ており、選択を選択肢にあるものにそろえる。
        let rendered = Self.expiry.addingTimeInterval(1)
        let normalized = input.expiry.effective(keep: Self.expiry, now: rendered)
        #expect(normalized == .minutes30)
        #expect(UserStatusExpiry.options(keep: Self.expiry, now: rendered).contains(normalized))
        #expect(!UserStatusExpiry.options(keep: Self.expiry, now: rendered).contains(.keep))
        // 期限内なら変えない。
        #expect(input.expiry.effective(keep: Self.expiry, now: opened) == .keep)
    }

    @Test("編集画面が登録した期限は、名簿の行になくても共有タイマーが判定し直し、閉じたら数えない")
    func timerCoversEditorDeadlines() async throws {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        // 別の端末が無期限で保存し、名簿には維持する期限も 409 の期限もない。
        let keep = Date.now.addingTimeInterval(0.3)
        let conflict = Date.now.addingTimeInterval(0.6)
        let sheet = UUID()
        workspace.showStatusDeadlines([keep, conflict], id: sheet)
        try await waitUntil { workspace.statusNow >= keep }
        #expect(workspace.statusNow >= keep)
        try await waitUntil { workspace.statusNow >= conflict }
        #expect(workspace.statusNow >= conflict)
        #expect(OwnProfile(status: UserStatus(emoji: "", text: "会議中", expiresAt: conflict), rev: 2).status(at: workspace.statusNow) == nil)
        workspace.hideStatusDeadlines(id: sheet)
        // 閉じた後の期限では起こさない。
        let closed = UUID()
        let before = workspace.statusNow
        workspace.showStatusDeadlines([Date.now.addingTimeInterval(0.3)], id: closed)
        workspace.hideStatusDeadlines(id: closed)
        try await Task.sleep(for: .milliseconds(600))
        #expect(workspace.statusNow == before)
    }

    @Test("表示中の一覧でも、名簿にいる人の行は名簿の値で数え、一覧が持つ古い行の期限では起こさない")
    func timerSkipsRowsTheRosterProvides() async throws {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        await workspace.refresh()
        let colleague = "44444444-4444-4444-8444-444444444444"
        try await waitUntil { workspace.people[colleague] != nil }
        // 一覧が持つ行は、名簿（期限は 2099 年）より古い、すぐに切れる期限を持つ。
        var stale = try #require(workspace.people[colleague])
        stale.status_expires_at = Date.ISO8601FormatStyle(includingFractionalSeconds: true).format(Date.now.addingTimeInterval(0.3))
        let list = UUID()
        let before = workspace.statusNow
        workspace.showStatusRows([stale], id: list)
        try await Task.sleep(for: .milliseconds(600))
        #expect(workspace.statusNow == before)
        workspace.hideStatusRows(id: list)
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

    @Test("ステータスの絵文字選択でも、共有のアカウント一覧からアカウントのスタンプを検索でき、検索で取得を増やさない")
    func searchesAccountStamps() async throws {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        // 編集画面を開くと、共有の一覧を 1 回だけ読む。
        await workspace.loadStatusEmojis()
        #expect(client.requests("emojiAccounts").count == 1)
        let accounts = workspace.emojiAccounts
        #expect(ReactionPicker.accounts(accounts, matching: "saku").map(\.username) == ["sakura"])
        #expect(ReactionPicker.accounts(accounts, matching: ":@zoo").map(\.username) == ["zoo"])
        #expect(ReactionPicker.accounts(accounts, matching: "動物").map(\.username) == ["zoo"])
        #expect(ReactionPicker.accounts(accounts, matching: "").count == accounts.count)
        // もう一度開いても取り直さない。
        await workspace.loadStatusEmojis()
        #expect(client.requests("emojiAccounts").count == 1)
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
