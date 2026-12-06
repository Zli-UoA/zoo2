import Foundation
import Synchronization
import Testing
@testable import Zoo

@MainActor
@Suite("チャンネルとスレッドの参加操作")
struct ChannelMembershipOperationsTests {
    private let user = Person(id: "33333333-3333-4333-8333-333333333333", user_name: "you", display_name: "あなた")
    private let other = Person(id: "44444444-4444-4444-8444-444444444444", user_name: "sakura", display_name: "さくら")
    private let rootID = "22222222-2222-4222-8222-222222222222"

    private func channel(creator: String? = "creator", isPrivate: Bool = false) -> Channel {
        Channel(id: "11111111-1111-4111-8111-111111111111", channel_name: "一般", description: nil,
                is_private: isPrivate, is_dm: false, created_user_id: creator, updated_at: "2026-11-20T00:00:00Z")
    }

    nonisolated private static func envelope(_ json: String) -> Data { Data(#"{"data":\#(json)}"#.utf8) }

    @Test("アーカイブ解除は、アーカイブ済みのチャンネルを作成者か管理者だけが行える", arguments: ["owner", "admin", "other", "dm", "active"])
    func unarchivePermission(kind: String) {
        var channel = channel(creator: kind == "owner" ? user.id : "creator")
        var user = user
        channel.archive_at = kind == "active" ? nil : "2026-11-20T00:00:00Z"
        channel.is_dm = kind == "dm"
        user.is_admin = kind == "admin"
        #expect(channel.canUnarchive(by: user) == (kind == "owner" || kind == "admin"))
    }

    @Test("退出できるのは、参加中の作成者以外だけ")
    func leavePermission() {
        #expect(channel().canLeave(by: user, isMember: true))
        #expect(!channel().canLeave(by: user, isMember: false))
        #expect(!channel(creator: user.id).canLeave(by: user, isMember: true))
        var archived = channel(); archived.archive_at = "2026-11-20T00:00:00Z"
        #expect(!archived.canLeave(by: user, isMember: true))
        var dm = channel(); dm.is_dm = true
        #expect(!dm.canLeave(by: user, isMember: true))
    }

    @Test("メンバーの追加は、管理者・作成者・公開チャンネルのメンバーが行える")
    func addPermission() {
        #expect(channel().canAddMember(by: user, isMember: true))
        #expect(!channel().canAddMember(by: user, isMember: false))
        #expect(!channel(isPrivate: true).canAddMember(by: user, isMember: true))
        #expect(channel(creator: user.id, isPrivate: true).canAddMember(by: user, isMember: true))
        var archived = channel(creator: user.id); archived.archive_at = "2026-11-20T00:00:00Z"
        #expect(!archived.canAddMember(by: user, isMember: true))
    }

    @Test("メンバーの削除は、管理できる人だけが、自分と作成者以外へ行える")
    func removePermission() {
        let owned = channel(creator: user.id)
        #expect(owned.canRemoveMember(other, by: user))
        #expect(!owned.canRemoveMember(user, by: user))
        #expect(!channel().canRemoveMember(other, by: user))
        var admin = user; admin.is_admin = true
        #expect(channel().canRemoveMember(other, by: admin))
        let creator = Person(id: "creator", user_name: "owner", display_name: "作成者")
        #expect(!channel().canRemoveMember(creator, by: admin))
    }

    @Test("スレッドの応答は、参加者がなくても読め、前の一覧を保てる")
    func threadDetailKeepsParticipants() throws {
        let full = try JSONDecoder().decode(ThreadDetail.self, from: Data(#"""
        {"membership":"joined","can_participate":true,"thread_archive_at":null,"participant_count":2,
         "participants":[{"id":"a","user_name":"a","display_name":"A","avatar_url":null},{"id":"b","user_name":"b","display_name":null,"avatar_url":null}]}
        """#.utf8))
        #expect(full.participants?.map(\.name) == ["A", "b"])
        let lean = try JSONDecoder().decode(ThreadDetail.self, from: Data(#"{"membership":"left","can_participate":true,"thread_archive_at":"2026-11-20T00:00:00Z"}"#.utf8))
        #expect(lean.participants == nil)
        let merged = lean.keepingParticipants(of: full)
        #expect(merged.participant_count == 2)
        #expect(merged.participants?.count == 2)
        #expect(!merged.joined && merged.archived)
    }

    @Test("スレッドの参加・退出・再開は対応する API を呼び、応答を状態にする")
    func threadOperations() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let calls = Mutex<[String]>([])
        harness.stub { request in
            calls.withLock { $0.append("\(request.httpMethod ?? "") \(request.url?.path ?? "")") }
            switch request.url?.path {
            case "/api/threads/\(rootID)":
                return (200, [:], Self.envelope(#"{"membership":"none","can_participate":true,"thread_archive_at":"2026-11-20T00:00:00Z","participant_count":1,"participants":[{"id":"a","user_name":"a","display_name":"A","avatar_url":null}]}"#))
            case "/api/threads/\(rootID)/unarchive":
                return (200, [:], Self.envelope(#"{"membership":"none","can_participate":true,"thread_archive_at":null}"#))
            case "/api/threads/\(rootID)/join":
                return (200, [:], Self.envelope(#"{"membership":"joined","can_participate":true,"thread_archive_at":null}"#))
            case "/api/threads/\(rootID)/leave":
                return (200, [:], Self.envelope(#"{"membership":"left","can_participate":true,"thread_archive_at":null}"#))
            default: Issue.record("想定外の通信です"); return (500, [:], Data())
            }
        }
        let model = ThreadMembershipModel(client: harness.client, channelID: channel().id, rootID: rootID)
        await model.refresh()
        #expect(model.detail?.archived == true)
        #expect(await model.perform(.unarchive))
        #expect(model.detail?.archived == false)
        #expect(model.detail?.participants?.count == 1)   // 応答に参加者がなければ、前の一覧を保つ
        #expect(await model.perform(.join))
        #expect(model.detail?.joined == true)
        #expect(await model.perform(.leave))
        #expect(model.detail?.membership == "left")
        #expect(calls.withLock { $0 } == [
            "GET /api/threads/\(rootID)", "POST /api/threads/\(rootID)/unarchive",
            "POST /api/threads/\(rootID)/join", "POST /api/threads/\(rootID)/leave",
        ])
    }

    @Test("アーカイブ済みスレッドへの参加が 409 のときは、再開を促す")
    func joinConflictMessage() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        harness.stub { _ in (409, [:], Data(#"{"error":"Reopen the thread before joining"}"#.utf8)) }
        let model = ThreadMembershipModel(client: harness.client, channelID: channel().id, rootID: rootID)
        #expect(await model.perform(.join) == false)
        #expect(model.error == "アーカイブ済みのスレッドです。先に再開してください。")
    }

    @Test("チャンネルの退出は、公開なら一覧に残し、非公開なら一覧から外す", arguments: [false, true])
    func leaveChannel(isPrivate: Bool) async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let initial = channel(isPrivate: isPrivate)
        let posted = Mutex<[String]>([])
        harness.stub { request in
            if request.httpMethod == "POST" {
                posted.withLock { $0.append(request.url?.path ?? "") }
                return (200, [:], Self.envelope(#"{"user_id":"x","channel_id":"y"}"#))
            }
            switch request.url?.path {
            case "/api/channels": return (200, [:], try JSONEncoder().encode([initial]))
            case "/api/channel-read-states": return (200, [:], Data("[]".utf8))
            case "/api/shapes/users":
                return (200, ["electric-handle": "users", "electric-offset": "0_1"], Data(#"[{"headers":{"control":"up-to-date"}}]"#.utf8))
            default: return (200, [:], try JSONEncoder().encode(initial))
            }
        }
        let workspace = WorkspaceStore(client: harness.client, user: user, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        workspace.addAndOpen(initial)
        try await workspace.leaveChannel(initial)
        #expect(posted.withLock { $0 } == ["/api/channels/\(initial.id)/leave"])
        #expect(!workspace.joinedChannelIDs.contains(initial.id))
        #expect(workspace.channels.contains { $0.id == initial.id } == !isPrivate)
    }

    @Test("作成者は退出の要求を出す前に断られる")
    func creatorCannotLeave() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let posted = Mutex(0)
        harness.stub { _ in posted.withLock { $0 += 1 }; return (200, [:], Data()) }
        let initial = channel(creator: user.id)
        let workspace = WorkspaceStore(client: harness.client, user: user, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        workspace.addAndOpen(initial)
        await #expect(throws: ZooError.self) { try await workspace.leaveChannel(initial) }
        #expect(posted.withLock { $0 } == 0)
    }
}
