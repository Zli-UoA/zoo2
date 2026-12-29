import Foundation
import Testing
@testable import Zoo

private let start = Date(timeIntervalSince1970: 1_798_000_000)
private func at(_ seconds: TimeInterval) -> Date { start.addingTimeInterval(seconds) }

@Suite("自分の在席の送信の判定")
struct HeartbeatScheduleTests {
    @Test("開いたら直ちに送り、以後は 30 秒ごとに、無操作 60 分までの残り秒数を添える。60 分で止め、次の操作で直ちに再開する")
    func sendsUntilIdleLimit() {
        var schedule = HeartbeatSchedule()
        #expect(schedule.input(at: at(0)))
        var sent: [TimeInterval: Int] = [:]
        var now: TimeInterval = 0
        while let remaining = schedule.start(at: at(now)) {
            sent[now] = remaining
            schedule.finish(sentAt: at(now), ok: true)
            // 間隔の途中では送らない。
            #expect(schedule.start(at: at(now + 29)) == nil)
            now += 30
        }
        #expect(sent[0] == 3600)
        #expect(sent[30] == 3570)
        #expect(sent[3570] == 30)
        #expect(sent.count == 120)
        // 最終操作から 60 分で止め、時刻の判定も止める。
        #expect(now == 3600)
        #expect(schedule.halted)
        #expect(schedule.nextAttempt(after: at(3600)) == nil)
        #expect(schedule.input(at: at(4000)))
        #expect(schedule.start(at: at(4000)) == 3600)
    }

    @Test("最後の成功から 90 秒を過ぎたら（OS による停止やスリープ）、直前に操作していても、次の操作まで再開しない")
    func lapseNeedsNewOperation() {
        var short = HeartbeatSchedule()
        _ = short.input(at: at(0))
        _ = short.start(at: at(0))
        short.finish(sentAt: at(0), ok: true)
        #expect(!short.input(at: at(20)))
        // 90 秒以内に実行が戻れば、そのまま続ける。
        #expect(short.start(at: at(80)) == 3540)

        var long = HeartbeatSchedule()
        _ = long.input(at: at(0))
        _ = long.start(at: at(0))
        long.finish(sentAt: at(0), ok: true)
        #expect(!long.input(at: at(20)))
        #expect(long.start(at: at(120)) == nil)
        #expect(long.halted)
        #expect(long.input(at: at(125)))
        #expect(long.start(at: at(125)) == 3600)
    }

    @Test("送信の失敗が最後の成功から 90 秒を超えたら止める")
    func failuresLapse() {
        var schedule = HeartbeatSchedule()
        _ = schedule.input(at: at(0))
        _ = schedule.start(at: at(0))
        schedule.finish(sentAt: at(0), ok: true)
        for now in [30.0, 60, 90] {
            #expect(schedule.start(at: at(now)) != nil)
            schedule.finish(sentAt: at(now), ok: false)
        }
        #expect(schedule.start(at: at(120)) == nil)
        #expect(schedule.halted)
    }

    @Test("送信中に期限が切れて操作した後、古い送信の成功が届いても止めず、その操作から送り直す")
    func lateSuccessAfterNewOperation() {
        var schedule = HeartbeatSchedule()
        _ = schedule.input(at: at(0))
        _ = schedule.start(at: at(0))
        schedule.finish(sentAt: at(0), ok: true)
        #expect(schedule.start(at: at(30)) == 3570)
        // 応答を待つ間に期限が切れ、本人が操作する。
        #expect(schedule.input(at: at(125)))
        #expect(schedule.start(at: at(125)) == nil)
        schedule.finish(sentAt: at(30), ok: true)
        #expect(!schedule.lapsed(at: at(126)))
        #expect(schedule.start(at: at(126)) == 3599)
    }

    @Test("「アクティブに変更」は間隔を待たず、送信中ならその完了後に、その操作から数えた残り秒数で送る")
    func forcedSendAfterInFlight() {
        var schedule = HeartbeatSchedule()
        _ = schedule.input(at: at(0))
        #expect(schedule.start(at: at(0)) == 3600)
        schedule.wake(at: at(5))
        #expect(schedule.start(at: at(5)) == nil)
        schedule.finish(sentAt: at(0), ok: true)
        #expect(schedule.nextAttempt(after: at(6)) == at(6))
        #expect(schedule.start(at: at(6)) == 3599)
    }
}

@Suite("相手の在席の照会の予定")
struct PresenceQueryScheduleTests {
    private let one = [PresenceTarget(userID: "a", channelID: nil)]
    private let two = [PresenceTarget(userID: "a", channelID: nil), PresenceTarget(userID: "b", channelID: "c")]

    @Test("同じ相手は 30 秒ごと、相手が増えたときの追加の照会は前回から 5 秒に 1 回まで")
    func intervalAndChangeGap() throws {
        var schedule = PresenceQuerySchedule()
        let first = try #require(schedule.start(at: at(0), targets: one))
        // 応答を待つ間は重ねない。
        #expect(schedule.start(at: at(1), targets: two) == nil)
        #expect(schedule.finish(at: at(1), sequence: first, ok: true))
        #expect(schedule.start(at: at(2), targets: one) == nil)
        #expect(schedule.due(for: one) == at(31))
        #expect(schedule.due(for: two) == at(5))
        #expect(schedule.start(at: at(4), targets: two) == nil)
        let second = try #require(schedule.start(at: at(5), targets: two))
        #expect(schedule.finish(at: at(6), sequence: second, ok: true))
        #expect(schedule.due(for: two) == at(36))
        // 前面へ戻ったら待たずに読む。
        schedule.wake()
        let due = try #require(schedule.due(for: two))
        #expect(due <= at(6))
    }

    @Test("取り消した照会の応答は捨て、失敗に数えず、復帰後は待たずに読み直す")
    func abortDiscardsAnswer() throws {
        var schedule = PresenceQuerySchedule()
        let first = try #require(schedule.start(at: at(0), targets: one))
        schedule.abort()
        #expect(!schedule.finish(at: at(1), sequence: first, ok: true))
        #expect(schedule.delay == PresenceQuerySchedule.interval)
        schedule.wake()
        let due = try #require(schedule.due(for: one))
        #expect(due <= at(1))
    }

    @Test("失敗したら間隔を倍にして 5 分まで延ばし、その間は相手が増えても前面に戻っても待つ。成功で 30 秒に戻る")
    func backoff() throws {
        var schedule = PresenceQuerySchedule()
        var now: TimeInterval = 0
        var delays: [TimeInterval] = []
        for _ in 0..<5 {
            let sequence = try #require(schedule.start(at: at(now), targets: one))
            #expect(schedule.finish(at: at(now), sequence: sequence, ok: false))
            let due = try #require(schedule.due(for: one))
            delays.append(due.timeIntervalSince(at(now)))
            now = due.timeIntervalSince(start)
        }
        #expect(delays == [60, 120, 240, 300, 300])
        #expect(schedule.due(for: two) == at(now))
        schedule.wake()
        #expect(schedule.due(for: one) == at(now))
        let sequence = try #require(schedule.start(at: at(now), targets: one))
        #expect(schedule.finish(at: at(now), sequence: sequence, ok: true))
        #expect(schedule.due(for: one) == at(now + 30))
    }
}

@MainActor
private final class PresenceStub: PresenceClient {
    var heartbeats: [Int] = []
    var queries: [[PresenceTarget]] = []
    var patches: [[String: JSONValue]] = []
    var presences: [String: Presence] = [:]
    var heartbeatError: (any Error)?
    /// 真の間は応答を返さない（取り消されたら失敗する）。heartbeat は送った順に `releasedHeartbeats` 件目までを返す。
    var holdHeartbeat = false
    var releasedHeartbeats = 0
    var holdQuery = false
    var holdPatch = false
    /// ほかの端末で手動の離席にしたときなど、サーバーの手動の離席。
    var manualAway = false
    private var dndUntil: Date?

    func sendHeartbeat(remainingSeconds: Int) async throws -> Presence? {
        heartbeats.append(remainingSeconds)
        let index = heartbeats.count - 1
        while holdHeartbeat, index >= releasedHeartbeats { try await Task.sleep(for: .milliseconds(10)) }
        if let heartbeatError { throw heartbeatError }
        return manualAway ? .away : .active
    }

    func queryPresence(_ targets: [PresenceTarget]) async throws -> [String: Presence] {
        queries.append(targets)
        while holdQuery { try await Task.sleep(for: .milliseconds(10)) }
        let ids = Set(targets.map(\.userID))
        return presences.filter { ids.contains($0.key) }
    }

    func updateOwnPresence(_ body: [String: JSONValue]) async throws -> OwnProfile {
        patches.append(body)
        while holdPatch { try await Task.sleep(for: .milliseconds(10)) }
        if case .string(let presence)? = body["presence"] { manualAway = presence == "away" }
        switch body["dnd_until"] {
        case .string(let raw)?: dndUntil = ZooDate.parse(raw)
        case .null?: dndUntil = nil
        default: break
        }
        return OwnProfile(status: .empty, presence: manualAway ? .away : .active, manualAway: manualAway, dndUntil: dndUntil)
    }
}

@MainActor
@Suite("在席の共有処理", .timeLimit(.minutes(1)))
struct PresenceStoreTests {
    private func until(seconds: Int = 5, _ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(seconds))
        while !condition(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        try #require(condition(), "期待する状態に遷移する")
    }

    @Test("手動の離席は操作しても続き、「アクティブに変更」は自動判定に戻して、30 秒を待たずに送る")
    func manualAway() async throws {
        let client = PresenceStub()
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        try await until { store.own.presence == .active }
        #expect(client.heartbeats == [3600])

        #expect(await store.setManualAway(true) == .saved)
        #expect(client.patches == [["presence": .string("away")]])
        #expect(store.presence(of: "me") == .away)
        store.recordActivity()
        #expect(store.presence(of: "me") == .away)

        #expect(await store.setManualAway(false) == .saved)
        #expect(client.patches.last == ["presence": .string("auto")])
        #expect(client.heartbeats.count == 2)
        #expect(store.own == OwnPresence(presence: .active, manualAway: false, dndUntil: nil, profileKnown: true))

        // 自動判定には戻したが、この端末から在席を送れなかったときは、そのことを分けて返す。
        _ = await store.setManualAway(true)
        client.heartbeatError = ZooError.invalidResponse
        #expect(await store.setManualAway(false) == .savedWithoutReport)
        #expect(store.own.manualAway == false)
    }

    @Test("通知の一時停止は期限を送り、再開は null を送る。在席は変えない")
    func pausesNotifications() async throws {
        let client = PresenceStub()
        let store = PresenceStore(client: client, userID: "me", now: { start })
        defer { store.shutdown() }
        #expect(await store.pauseNotifications(.hour1))
        #expect(client.patches == [["dnd_until": .string("2026-12-23T05:26:40Z")]])
        #expect(store.own.dndUntil == at(3600))
        #expect(await store.pauseNotifications(nil))
        #expect(client.patches.last == ["dnd_until": .null])
        #expect(store.own.dndUntil == nil)
        #expect(client.patches.allSatisfy { $0["presence"] == nil })
    }

    @Test("表示中の相手を 1 回の照会にまとめ、共有のチャンネルを添える。背面では照会しない")
    func batchesVisibleTargets() async throws {
        let client = PresenceStub()
        client.presences = ["a": .active, "b": .away]
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        store.retain("a", channelID: "c1")
        store.retain("b", channelID: nil)
        store.retain("me", channelID: nil)
        try await until { store.presence(of: "b") != nil }
        #expect(client.queries.count == 1)
        #expect(Set(client.queries[0]) == [PresenceTarget(userID: "a", channelID: "c1"), PresenceTarget(userID: "b", channelID: nil)])
        #expect(store.presence(of: "a") == .active)
        #expect(store.presence(of: "b") == .away)
        // 表示を終えた相手は不明にする。
        store.release("a", channelID: "c1")
        #expect(store.presence(of: "a") == nil)

        store.sceneChanged(active: false)
        store.retain("c", channelID: nil)
        try await Task.sleep(for: .milliseconds(600))
        #expect(client.queries.count == 1)
    }

    @Test("同じ相手を別のチャンネルで表示し、片方を閉じたら、残った表示のチャンネルで読み直す")
    func channelPerRegistration() async throws {
        let client = PresenceStub()
        client.presences = ["a": .active]
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        store.retain("a", channelID: "c1")
        store.retain("a", channelID: "c2")
        try await until { store.presence(of: "a") != nil }
        #expect(client.queries.last == [PresenceTarget(userID: "a", channelID: "c2")])
        store.release("a", channelID: "c2")
        #expect(store.presence(of: "a") == nil)
        try await until(seconds: 8) { store.presence(of: "a") != nil }
        #expect(client.queries.last == [PresenceTarget(userID: "a", channelID: "c1")])
        store.release("a", channelID: "c1")
        #expect(store.presence(of: "a") == nil)
    }

    @Test("非表示にしたら進行中の照会を取り消して応答を使わず、前面に戻ったら読み直す")
    func backgroundAbortsQuery() async throws {
        let client = PresenceStub()
        client.presences = ["a": .active]
        client.holdQuery = true
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        store.retain("a", channelID: nil)
        try await until { client.queries.count == 1 }
        store.sceneChanged(active: false)
        client.holdQuery = false
        try await Task.sleep(for: .milliseconds(200))
        #expect(store.presence(of: "a") == nil)
        store.sceneChanged(active: true)
        try await until { store.presence(of: "a") == .active }
        #expect(client.queries.count == 2)
    }

    @Test("本人のプロフィールを読むまでは通知の状態を不明とし、読み始めた後に受けた heartbeat の手動の離席を古い値で戻さない")
    func profileAfterHeartbeat() async throws {
        let client = PresenceStub()
        client.manualAway = true
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        let read = store.beginProfileRead()
        store.sceneChanged(active: true)
        try await until { store.own.manualAway == true }
        #expect(!store.own.profileKnown)
        // 手動の離席が分かっても、通知はほかの端末で止めているかもしれないので「オン」と示さない。
        #expect(store.own.notifications == .unknown)
        #expect(store.own.notifications.label(now: .now) == "不明")
        let pausedUntil = Date.now.addingTimeInterval(3600)
        store.receive(OwnProfile(status: .empty, presence: .active, manualAway: false, dndUntil: pausedUntil), from: read)
        #expect(store.own.profileKnown)
        #expect(store.own.notifications == .paused(pausedUntil))
        #expect(store.presence(of: "me") == .away)
    }

    @Test("「アクティブに変更」の送信待ちで最後のシーンが切れたら、待ちを終え、切断前の送信の応答を使わない")
    func disconnectEndsForcedWait() async throws {
        let client = PresenceStub()
        client.holdHeartbeat = true
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 }
        let change = Task { await store.setManualAway(false) }
        try await until { !client.patches.isEmpty }
        try await Task.sleep(for: .milliseconds(50))
        store.sceneDisconnected()
        #expect(await change.value == .savedWithoutReport)
        client.holdHeartbeat = false
        try await Task.sleep(for: .milliseconds(200))
        #expect(store.presence(of: "me") == nil)
        #expect(client.heartbeats.count == 1)
    }

    @Test("「アクティブに変更」の保存中に最後のシーンが切れたら、保存後も操作しても送らず、次に前面へ来たら送る")
    func disconnectDuringSaveKeepsStopped() async throws {
        let client = PresenceStub()
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        try await until { store.own.presence == .active }
        #expect(await store.setManualAway(true) == .saved)
        client.holdPatch = true
        let change = Task { await store.setManualAway(false) }
        try await until { client.patches.count == 2 }
        store.sceneDisconnected()
        client.holdPatch = false
        #expect(await change.value == .savedWithoutReport)
        store.recordActivity()
        try await Task.sleep(for: .milliseconds(200))
        #expect(client.heartbeats.count == 1)
        #expect(store.own.manualAway == false)
        #expect(store.presence(of: "me") == nil)
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 2 && store.presence(of: "me") == .active }
    }

    @Test("送信から 90 秒を過ぎて届いた成功では、アクティブに戻さず、次の操作まで送らない")
    func lateSuccessIsIgnored() async throws {
        let client = PresenceStub()
        client.holdHeartbeat = true
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 }
        clock = at(100)
        client.releasedHeartbeats = 1
        try await Task.sleep(for: .milliseconds(300))
        #expect(store.presence(of: "me") == nil)
        #expect(client.heartbeats.count == 1)
        // 次の操作で、その操作から数え直して送る。
        store.recordActivity()
        try await until { client.heartbeats.count == 2 }
        #expect(client.heartbeats.last == 3600)
    }

    @Test("システムの割り込みで .inactive から戻っただけでは操作に数えず、バックグラウンドからの復帰は数える")
    func onlyReopeningCountsAsOperation() async throws {
        let client = PresenceStub()
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        try await until { store.own.presence == .active }
        // 無操作 60 分を過ぎた後に、通知センターなどの割り込みから戻る。
        clock = at(4000)
        store.sceneChanged(active: false)
        store.sceneChanged(active: true)
        try await Task.sleep(for: .milliseconds(200))
        #expect(client.heartbeats.count == 1)
        // バックグラウンドから開き直すのは操作に数え、直ちに送る。
        store.sceneChanged(active: false, background: true)
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 2 }
        #expect(client.heartbeats.last == 3600)
    }

    @Test("回線が切れたら照会を取り消して応答を使わず（失敗に数えない）、送信も止める。戻ったら直ちに読み直す")
    func offlineStopsAndOnlineRequeries() async throws {
        let client = PresenceStub()
        client.presences = ["a": .active]
        client.holdQuery = true
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        store.retain("a", channelID: nil)
        try await until { client.queries.count == 1 && client.heartbeats.count == 1 }
        store.connectionChanged(online: false)
        client.holdQuery = false
        store.recordActivity()
        try await Task.sleep(for: .milliseconds(300))
        #expect(store.presence(of: "a") == nil)
        #expect(client.queries.count == 1)
        #expect(client.heartbeats.count == 1)
        // 失敗として間隔を延ばしていないので、回線が戻ったら待たずに読み直す。
        store.connectionChanged(online: true)
        try await until { store.presence(of: "a") == .active }
        #expect(client.queries.count == 2)
    }

    @Test("101 人以上を表示しても、最近表示した 100 人だけを照会する")
    func limitsTargets() async throws {
        let client = PresenceStub()
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        for index in 0...100 { store.retain("u\(index)", channelID: nil) }
        try await until { !client.queries.isEmpty }
        let asked = Set(client.queries[0].map(\.userID))
        #expect(asked.count == 100)
        #expect(!asked.contains("u0"))
        #expect(asked.contains("u100"))
    }
}

@MainActor
@Suite("在席の通信", .timeLimit(.minutes(1)))
struct PresenceAPITests {
    @Test("heartbeat は残り秒数を送り、照会はゲスト用のチャンネルを添え、知らない値は不明として読む")
    func requests() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        harness.stub { request in
            let body = try JSONDecoder().decode([String: JSONValue].self, from: StubProtocol.body(request))
            #expect(request.httpMethod == "POST")
            // 遅い応答で次の送信・照会を長く止めない。
            #expect(request.timeoutInterval == 15)
            switch request.url?.path {
            case "/api/presence/heartbeat":
                #expect(body == ["remaining_seconds": .number(3540)])
                return (200, [:], Data(#"{"id":"me","presence":"active","presence_override":"auto"}"#.utf8))
            case "/api/presence/query":
                #expect(body == ["users": .array([.object(["user_id": .string("a"), "channel_id": .string("c1")]),
                                                  .object(["user_id": .string("b")])])])
                return (200, [:], Data(#"{"users":[{"user_id":"a","presence":"away"},{"user_id":"b","presence":"busy"}]}"#.utf8))
            default:
                Issue.record("想定外の要求")
                return (404, [:], Data())
            }
        }
        #expect(try await harness.client.sendHeartbeat(remainingSeconds: 3540) == .active)
        let result = try await harness.client.queryPresence([PresenceTarget(userID: "a", channelID: "c1"), PresenceTarget(userID: "b", channelID: nil)])
        #expect(result == ["a": .away])
    }

    @Test("本人のプロフィールから、手動の離席と通知の一時停止の期限を読む")
    func decodesOwnProfile() throws {
        let json = #"{"id":"me","display_name":"","status_text":"昼休み","status_emoji":"🍱","status_expires_at":null,"fields":{},"presence":"away","presence_override":"away","dnd_until":"2026-12-23T05:26:40+00:00"}"#
        let profile = try JSONDecoder().decode(OwnProfile.self, from: Data(json.utf8))
        #expect(profile.status == UserStatus(emoji: "🍱", text: "昼休み", expiresAt: nil))
        #expect(profile.presence == .away)
        #expect(profile.manualAway)
        #expect(profile.dndUntil == at(3600))
        let plain = try JSONDecoder().decode(OwnProfile.self, from: Data(#"{"id":"me","presence_override":"auto","dnd_until":null}"#.utf8))
        #expect(!plain.manualAway && plain.dndUntil == nil && plain.presence == nil)
    }
}
