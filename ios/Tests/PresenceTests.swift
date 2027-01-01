import Foundation
import Synchronization
import Observation
import Testing
@testable import Zoo

private let start = Date(timeIntervalSince1970: 1_798_000_000)
private func at(_ seconds: TimeInterval) -> Date { start.addingTimeInterval(seconds) }

@Suite("自分の在席の送信の判定")
struct HeartbeatScheduleTests {
    @Test("開いたら直ちに送り、以後は 30 秒ごとに、無操作 60 分までの残り秒数を添える。60 分で止め、次の操作で直ちに再開する")
    func sendsUntilIdleLimit() {
        var schedule = HeartbeatSchedule()
        let r13 = schedule.input(at: at(0))
        #expect(r13)
        var sent: [TimeInterval: Int] = [:]
        var now: TimeInterval = 0
        while let remaining = schedule.start(at: at(now)) {
            sent[now] = remaining
            schedule.finish(sentAt: at(now), ok: true)
            // 間隔の途中では送らない。
            let r20 = schedule.start(at: at(now + 29))
            #expect(r20 == nil)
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
        let r31 = schedule.input(at: at(4000))
        #expect(r31)
        let r32 = schedule.start(at: at(4000))
        #expect(r32 == 3600)
    }

    @Test("最後の成功から 90 秒を過ぎたら（OS による停止やスリープ）、直前に操作していても、次の操作まで再開しない")
    func lapseNeedsNewOperation() {
        var short = HeartbeatSchedule()
        _ = short.input(at: at(0))
        _ = short.start(at: at(0))
        short.finish(sentAt: at(0), ok: true)
        let r41 = short.input(at: at(20))
        #expect(!r41)
        // 90 秒以内に実行が戻れば、そのまま続ける。
        let r43 = short.start(at: at(80))
        #expect(r43 == 3540)

        var long = HeartbeatSchedule()
        _ = long.input(at: at(0))
        _ = long.start(at: at(0))
        long.finish(sentAt: at(0), ok: true)
        let r49 = long.input(at: at(20))
        #expect(!r49)
        let r50 = long.start(at: at(120))
        #expect(r50 == nil)
        #expect(long.halted)
        let r52 = long.input(at: at(125))
        #expect(r52)
        let r53 = long.start(at: at(125))
        #expect(r53 == 3600)
    }

    @Test("認証を待ってから送った成功では、次の定期の送信を実際に送った時刻から 30 秒で数える")
    func intervalCountsFromActualSend() {
        var schedule = HeartbeatSchedule()
        _ = schedule.input(at: at(0))
        #expect(schedule.start(at: at(0)) != nil)
        // アクセストークンの更新を 20 秒待ってから送り、成功した。
        schedule.finish(sentAt: at(20), ok: true)
        #expect(schedule.nextAttempt(after: at(21)) == at(50))
        #expect(schedule.start(at: at(40)) == nil)
        #expect(schedule.start(at: at(50)) != nil)
    }

    @Test("送信の失敗が最後の成功から 90 秒を超えたら止める")
    func failuresLapse() {
        var schedule = HeartbeatSchedule()
        _ = schedule.input(at: at(0))
        _ = schedule.start(at: at(0))
        schedule.finish(sentAt: at(0), ok: true)
        for now in [30.0, 60, 90] {
            let r63 = schedule.start(at: at(now))
            #expect(r63 != nil)
            schedule.finish(sentAt: at(now), ok: false)
        }
        let r66 = schedule.start(at: at(120))
        #expect(r66 == nil)
        #expect(schedule.halted)
    }

    @Test("送信中に期限が切れて操作した後、古い送信の成功が届いても止めず、その操作から送り直す")
    func lateSuccessAfterNewOperation() {
        var schedule = HeartbeatSchedule()
        _ = schedule.input(at: at(0))
        _ = schedule.start(at: at(0))
        schedule.finish(sentAt: at(0), ok: true)
        let r76 = schedule.start(at: at(30))
        #expect(r76 == 3570)
        // 応答を待つ間に期限が切れ、本人が操作する。
        let r78 = schedule.input(at: at(125))
        #expect(r78)
        let r79 = schedule.start(at: at(125))
        #expect(r79 == nil)
        schedule.finish(sentAt: at(30), ok: true)
        #expect(!schedule.lapsed(at: at(126)))
        let r82 = schedule.start(at: at(126))
        #expect(r82 == 3599)
    }

    @Test("まだ成功していなくても、最初の送信から 90 秒を過ぎたら、次の操作まで送らない")
    func firstAttemptLapses() {
        var schedule = HeartbeatSchedule()
        _ = schedule.input(at: at(0))
        let r89 = schedule.start(at: at(0))
        #expect(r89 == 3600)
        schedule.finish(sentAt: at(0), ok: false)
        let r91 = schedule.start(at: at(30))
        #expect(r91 == 3570)
        schedule.finish(sentAt: at(30), ok: false)
        let r93 = schedule.start(at: at(120))
        #expect(r93 == nil)
        #expect(schedule.halted)
        let r95 = schedule.input(at: at(125))
        #expect(r95)
        let r96 = schedule.start(at: at(125))
        #expect(r96 == 3600)
    }

    @Test("「アクティブに変更」の即時送信は要求の時刻で期限を判定し、送信中の要求を待つ間に切れても送る。要求の時点で切れていたら予約しない")
    func forcedSendJudgedAtRequest() {
        var schedule = HeartbeatSchedule()
        _ = schedule.input(at: at(0))
        _ = schedule.start(at: at(0))
        schedule.finish(sentAt: at(0), ok: true)
        let r105 = schedule.start(at: at(30))
        #expect(r105 == 3570)
        _ = schedule.input(at: at(35))
        let f40 = schedule.forceIfRunning(at: at(40))
        #expect(f40)
        // 重ねて頼んだら、最も新しい要求の時刻を使う。
        let f60 = schedule.forceIfRunning(at: at(60))
        #expect(f60)
        #expect(schedule.forcedAt == at(60))
        // 30 秒の送信の応答が、最後の成功から 90 秒を過ぎて届く。頼んだのは期限の前なので送り、
        // 認証を待つ間に前の成功から 90 秒を過ぎても送る。
        schedule.finish(sentAt: at(30), ok: false)
        let s130 = schedule.start(at: at(130))
        #expect(s130 != nil)
        #expect(!schedule.halted)
        #expect(schedule.mayStillSend(at: at(140)))
        // 定期の送信は、送る直前に期限が切れていれば送らない。
        schedule.finish(sentAt: at(130), ok: true)
        let s160 = schedule.start(at: at(160))
        #expect(s160 != nil)
        #expect(!schedule.mayStillSend(at: at(225)))
        // 要求の時点で期限が切れていたら（保存を待つ間に切れた）、予約しない。
        schedule.finish(sentAt: at(160), ok: false)
        let f225 = schedule.forceIfRunning(at: at(225))
        #expect(!f225)
        #expect(!schedule.forced)
    }

    @Test("時計が戻った後の操作は、戻った後の時刻で記録し、無操作 60 分をその時刻から数える")
    func clockSetBackRecordsNow() {
        var schedule = HeartbeatSchedule()
        _ = schedule.input(at: at(0))
        _ = schedule.start(at: at(0))
        schedule.finish(sentAt: at(0), ok: true)
        _ = schedule.input(at: at(1000))
        // 時計を 10 分戻した直後に操作する。
        _ = schedule.input(at: at(400))
        #expect(schedule.lastInput == at(400))
        #expect(schedule.lapsed(at: at(4000)))
    }

    @Test("即時送信でも、無操作 60 分は今の時刻で判定し、送り始めにも認証を待った後にも、過ぎていたら送らない")
    func forcedSendRespectsIdleLimit() {
        var schedule = HeartbeatSchedule()
        _ = schedule.input(at: at(0))
        _ = schedule.start(at: at(0))
        schedule.finish(sentAt: at(0), ok: true)
        _ = schedule.input(at: at(10))
        let forced = schedule.forceIfRunning(at: at(10))
        #expect(forced)
        // 頼んだ後に中断し、60 分を過ぎて背面で再開した。送り始めない。
        let late = schedule.start(at: at(10 + 3600))
        #expect(late == nil)
        #expect(schedule.halted)
        // 送り始めた後、認証を待つ間に 60 分を過ぎたら送らない。
        _ = schedule.input(at: at(5000))
        schedule.finish(sentAt: at(5000), ok: true)
        let again = schedule.forceIfRunning(at: at(5001))
        #expect(again)
        let started = schedule.start(at: at(5001))
        #expect(started != nil)
        #expect(schedule.mayStillSend(at: at(5001 + 60)))
        #expect(!schedule.mayStillSend(at: at(5000 + 3600)))
    }

    @Test("期限の後の操作から始める送信は、数え直す前から送信中だった古い送信の成功で止めず、認証を待つ間に 90 秒を過ぎても送る")
    func restartIgnoresOlderInFlightSuccess() {
        var schedule = HeartbeatSchedule()
        _ = schedule.input(at: at(0))
        _ = schedule.start(at: at(0))
        schedule.finish(sentAt: at(0), ok: true)
        let periodic = schedule.start(at: at(30))
        #expect(periodic != nil)
        // 最後の成功から 90 秒を過ぎて操作した（30 秒の送信はまだ送信中）。
        let restarted = schedule.input(at: at(95))
        #expect(restarted)
        // 30 秒に送った送信の成功が遅れて届いても、その操作から始める送信を止めない。
        schedule.finish(sentAt: at(30), ok: true)
        #expect(schedule.restartedAt == nil)
        let resumed = schedule.start(at: at(100))
        #expect(resumed != nil)
        #expect(!schedule.halted)
        #expect(schedule.mayStillSend(at: at(121)))
    }

    @Test("認証を待った後に送って失敗した送信も、次の定期の送信を実際に送った時刻から 30 秒で数える")
    func failedSendCountsIntervalFromSend() {
        var schedule = HeartbeatSchedule()
        _ = schedule.input(at: at(0))
        _ = schedule.start(at: at(0))
        schedule.finish(sentAt: at(0), ok: true)
        let periodic = schedule.start(at: at(30))
        #expect(periodic != nil)
        // 認証を 10 秒待って 40 秒に送り、失敗した。
        schedule.finish(sentAt: at(40), ok: false)
        #expect(schedule.lastSuccess == at(0))
        #expect(schedule.nextAttempt(after: at(41)) == at(70))
    }

    @Test("後から始めた操作があれば、先の操作の結果のメッセージを出さない")
    func olderOperationMessageIgnored() {
        var message = OperationMessage()
        let first = message.begin()
        let second = message.begin()
        message.finish(first, "先の操作の失敗")
        #expect(message.text == nil)
        message.finish(second, "後の操作の失敗")
        #expect(message.text == "後の操作の失敗")
        _ = message.begin()
        #expect(message.text == nil)
    }

    @Test("送信中でないときの数え直しは古い送信の基準を残さず、時計が戻った後に送れた成功も期限に使う")
    func restartWithoutSendKeepsLaterSuccess() {
        var schedule = HeartbeatSchedule()
        let restarted = schedule.input(at: at(1000))
        #expect(restarted)
        #expect(schedule.restartedAt == nil)
        _ = schedule.start(at: at(1000))
        // 送信中に時計が 1 秒戻り、送った時刻が数え直した時刻より前になった。
        schedule.finish(sentAt: at(999), ok: true)
        #expect(schedule.lastSuccess == at(999))
    }

    @Test("認証を待つ間に本人が操作したら、送る残り秒数をその操作から数え直す（送信を始めた時刻の小さな残りで送らない）")
    func remainingRecountedBeforeSend() {
        var schedule = HeartbeatSchedule()
        _ = schedule.input(at: at(0))
        _ = schedule.start(at: at(0))
        schedule.finish(sentAt: at(0), ok: true)
        _ = schedule.input(at: at(3500))
        _ = schedule.start(at: at(3570))
        schedule.finish(sentAt: at(3570), ok: true)
        let periodic = schedule.start(at: at(3600))
        #expect(periodic == 3500)
        // 送信を始めた後、認証を待つ間に操作した。
        _ = schedule.input(at: at(3610))
        #expect(schedule.remainingBeforeSend(at: at(3612)) == 3598)
    }

    @Test("期限の後の操作の後に実際に送れた成功は、次の定期の送信をその時刻から 30 秒で数え、その操作のための即時送信を重ねない")
    func restartSatisfiedByLaterSend() {
        var schedule = HeartbeatSchedule()
        _ = schedule.input(at: at(0))
        _ = schedule.start(at: at(0))
        schedule.finish(sentAt: at(0), ok: true)
        let periodic = schedule.start(at: at(30))
        #expect(periodic != nil)
        let restarted = schedule.input(at: at(95))
        #expect(restarted)
        // 30 秒の送信は認証を待っていて、操作の後の 96 秒に実際に送って成功した。
        schedule.finish(sentAt: at(96), ok: true)
        #expect(!schedule.forced)
        #expect(schedule.nextAttempt(after: at(96)) == at(126))
        let again = schedule.start(at: at(96))
        #expect(again == nil)
    }

    @Test("止めた後に頼んだ即時送信は、時計が戻って要求の時刻が期限の前に見えても予約しない")
    func haltedForceNotOverriddenByClock() {
        var schedule = HeartbeatSchedule()
        _ = schedule.input(at: at(0))
        _ = schedule.start(at: at(0))
        schedule.finish(sentAt: at(0), ok: true)
        _ = schedule.input(at: at(80))
        let stopped = schedule.start(at: at(91))
        #expect(stopped == nil)
        #expect(schedule.halted)
        let forced = schedule.forceIfRunning(at: at(85))
        #expect(!forced)
        #expect(schedule.halted)
    }

    @Test("止まった後は、即時送信を予約しない")
    func noForceWhenHalted() {
        var schedule = HeartbeatSchedule()
        _ = schedule.input(at: at(0))
        _ = schedule.start(at: at(0))
        schedule.finish(sentAt: at(0), ok: true)
        _ = schedule.input(at: at(80))
        let r135 = schedule.start(at: at(91))
        #expect(r135 == nil)
        #expect(schedule.halted)
        let r137 = schedule.forceIfRunning(at: at(91))
        #expect(!r137)
        #expect(!schedule.forced)
        let r139 = schedule.start(at: at(92))
        #expect(r139 == nil)
    }

    @Test("回線の切断で送信中と即時送信の予約を取り消し、戻ったら保った時刻で期限を判定する")
    func abortKeepsTimes() {
        var schedule = HeartbeatSchedule()
        _ = schedule.input(at: at(0))
        _ = schedule.start(at: at(0))
        schedule.finish(sentAt: at(0), ok: true)
        let r148 = schedule.start(at: at(30))
        #expect(r148 == 3570)
        _ = schedule.input(at: at(35))
        let r150 = schedule.forceIfRunning(at: at(35))
        #expect(r150)
        // 30 秒の送信中に回線が切れる。応答は待たない。
        schedule.abort()
        #expect(!schedule.inFlight && !schedule.forced)
        #expect(schedule.lastSuccess == at(0) && schedule.lastInput == at(35))
        // 期限内に戻れば、間隔を待ってから送る（予約で間隔を飛ばさない）。
        let r156 = schedule.start(at: at(40))
        #expect(r156 == nil)
        #expect(!schedule.halted)
        // 最後の成功から 90 秒を過ぎて戻ったら、次の操作まで送らない。
        let r159 = schedule.start(at: at(130))
        #expect(r159 == nil)
        #expect(schedule.halted)
    }

    @Test("「アクティブに変更」は間隔を待たず、送信中ならその完了後に、その操作から数えた残り秒数で送る")
    func forcedSendAfterInFlight() {
        var schedule = HeartbeatSchedule()
        _ = schedule.input(at: at(0))
        let r167 = schedule.start(at: at(0))
        #expect(r167 == 3600)
        _ = schedule.input(at: at(5))
        let r169 = schedule.forceIfRunning(at: at(5))
        #expect(r169)
        let r170 = schedule.start(at: at(5))
        #expect(r170 == nil)
        schedule.finish(sentAt: at(0), ok: true)
        #expect(schedule.nextAttempt(after: at(6)) == at(6))
        let r173 = schedule.start(at: at(6))
        #expect(r173 == 3599)
    }
}

@Suite("相手の在席の照会の予定")
struct PresenceQueryScheduleTests {
    private let one = [PresenceTarget(userID: "a", channelID: nil)]
    private let two = [PresenceTarget(userID: "a", channelID: nil), PresenceTarget(userID: "b", channelID: "c")]

    @Test("表示が外れた相手を照会済みから外し、再び表示したら前回の開始から 5 秒後に照会できる")
    func forgetAllowsRequery() {
        var schedule = PresenceQuerySchedule()
        let a = PresenceTarget(userID: "a", channelID: nil)
        let started = schedule.start(at: at(0), targets: [a])
        #expect(started != nil)
        _ = schedule.finish(at: at(1), sequence: started ?? 0, ok: true)
        // 照会済みのままなら、次の定期照会（30 秒後）まで待つ。
        #expect(schedule.due(for: [a]) == at(31))
        schedule.forget("a")
        #expect(schedule.due(for: [a]) == at(5))
    }

    @Test("同じ相手は 30 秒ごと、相手が増えたときの追加の照会は前回から 5 秒に 1 回まで")
    func intervalAndChangeGap() throws {
        var schedule = PresenceQuerySchedule()
        let r185 = schedule.start(at: at(0), targets: one)
        let first = try #require(r185)
        // 応答を待つ間は重ねない。
        let r187 = schedule.start(at: at(1), targets: two)
        #expect(r187 == nil)
        let r188 = schedule.finish(at: at(1), sequence: first, ok: true)
        #expect(r188)
        let r189 = schedule.start(at: at(2), targets: one)
        #expect(r189 == nil)
        #expect(schedule.due(for: one) == at(31))
        #expect(schedule.due(for: two) == at(5))
        let r192 = schedule.start(at: at(4), targets: two)
        #expect(r192 == nil)
        let r193 = schedule.start(at: at(5), targets: two)
        let second = try #require(r193)
        let r194 = schedule.finish(at: at(6), sequence: second, ok: true)
        #expect(r194)
        #expect(schedule.due(for: two) == at(36))
        // 前面へ戻ったら 30 秒を待たずに読み直す（前回の照会から 5 秒は空ける）。
        schedule.wake()
        #expect(schedule.due(for: two) == at(10))
    }

    @Test("回線が戻ったら、失敗で延ばした待ちも打ち切り、前回から 5 秒の間隔を守って読み直す")
    func reconnectedSkipsBackoff() throws {
        var schedule = PresenceQuerySchedule()
        let r204 = schedule.start(at: at(0), targets: one)
        let first = try #require(r204)
        let r205 = schedule.finish(at: at(1), sequence: first, ok: false)
        #expect(r205)
        #expect(schedule.due(for: one) == at(61))
        // 前面への復帰だけでは、延ばした待ちは保つ。
        schedule.wake()
        #expect(schedule.due(for: one) == at(61))
        schedule.reconnected()
        #expect(schedule.due(for: one) == at(5))
        #expect(schedule.delay == PresenceQuerySchedule.interval)
    }

    @Test("回線の復帰に続けて前面へ戻っても、前回の照会から 5 秒の間隔を守る")
    func reconnectThenWakeKeepsGap() throws {
        var schedule = PresenceQuerySchedule()
        let r218 = schedule.start(at: at(0), targets: one)
        let first = try #require(r218)
        schedule.abort()
        // 照会の直後に非表示になり、その間に回線が戻り、5 秒たつ前に前面へ戻る。
        schedule.reconnected()
        schedule.wake()
        #expect(schedule.due(for: one) == at(5))
        let r224 = schedule.start(at: at(3), targets: one)
        #expect(r224 == nil)
        let r225 = schedule.start(at: at(5), targets: one)
        let second = try #require(r225)
        #expect(second > first)
        // 前面への復帰に続けて回線が戻っても同じ。
        let r228 = schedule.finish(at: at(6), sequence: second, ok: true)
        #expect(r228)
        schedule.wake()
        schedule.reconnected()
        #expect(schedule.due(for: one) == at(10))
    }

    @Test("取り消した照会の直後に前面へ戻っても、前回の照会の開始から 5 秒は空ける")
    func cancelledQueryKeepsGap() throws {
        var schedule = PresenceQuerySchedule()
        let r237 = schedule.start(at: at(0), targets: one)
        let first = try #require(r237)
        let r238 = schedule.finish(at: at(0), sequence: first, ok: true)
        #expect(r238)
        // 30 秒の定期の照会を 31 秒に画面を離れて取り消し、32 秒に戻る。
        let r240 = schedule.start(at: at(30), targets: one)
        _ = try #require(r240)
        schedule.abort()
        schedule.wake()
        #expect(schedule.due(for: one) == at(35))
        let r244 = schedule.start(at: at(32), targets: one)
        #expect(r244 == nil)
        let r245 = schedule.start(at: at(35), targets: one)
        #expect(r245 != nil)
    }

    @Test("取り消した照会の応答は捨て、失敗に数えず、復帰後は待たずに読み直す")
    func abortDiscardsAnswer() throws {
        var schedule = PresenceQuerySchedule()
        let r251 = schedule.start(at: at(0), targets: one)
        let first = try #require(r251)
        schedule.abort()
        let r253 = schedule.finish(at: at(1), sequence: first, ok: true)
        #expect(!r253)
        #expect(schedule.delay == PresenceQuerySchedule.interval)
        schedule.wake()
        #expect(schedule.due(for: one) == at(5))
    }

    @Test("失敗したら間隔を倍にして 5 分まで延ばし、その間は相手が増えても前面に戻っても待つ。成功で 30 秒に戻る")
    func backoff() throws {
        var schedule = PresenceQuerySchedule()
        var now: TimeInterval = 0
        var delays: [TimeInterval] = []
        for _ in 0..<5 {
            let r265 = schedule.start(at: at(now), targets: one)
            let sequence = try #require(r265)
            let r266 = schedule.finish(at: at(now), sequence: sequence, ok: false)
            #expect(r266)
            let due = try #require(schedule.due(for: one))
            delays.append(due.timeIntervalSince(at(now)))
            now = due.timeIntervalSince(start)
        }
        #expect(delays == [60, 120, 240, 300, 300])
        #expect(schedule.due(for: two) == at(now))
        schedule.wake()
        #expect(schedule.due(for: one) == at(now))
        let r275 = schedule.start(at: at(now), targets: one)
        let sequence = try #require(r275)
        let r276 = schedule.finish(at: at(now), sequence: sequence, ok: true)
        #expect(r276)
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
    var queryError: (any Error)?
    /// heartbeat の応答に添える、要求を実際に送った時刻（認証を待った後）。`nil` は添えない。
    var heartbeatSentAt: Date?
    /// 真の間は、認証を待つ（要求を送る前）。
    var holdAuth = false
    /// 認証を待った後に、実際に送った heartbeat の数。
    var sentHeartbeats = 0
    /// 相手ごとの、もう共有していないチャンネル。そのチャンネルで照会すると、相手を省いて返す。
    var unshared: [String: Set<String>] = [:]
    var holdPatch = false
    /// 真の間は、確定した保存（または 409）の応答を返さない。
    var holdResponse = false
    /// 真なら、次の保存はサーバーで確定させたうえで、期限切れ（`URLError(.timedOut)`）で失敗させる。
    var timeoutAfterCommit = false
    /// ほかの端末で手動の離席にしたときなど、サーバーの手動の離席。
    var manualAway = false
    /// heartbeat の応答の `effective_presence`。`nil` は返さない旧サーバー。
    var effectivePresence: Presence?
    /// 手動の離席でないときの、本人のプロフィールの実効の在席（延長が切れていれば away）。`nil` は active。
    var profilePresence: Presence?
    private var dndUntil: Date?
    /// サーバーの本人のプロフィールの版。保存のたびに進め、`base_rev` が違えば 409 にする。
    var rev: Int64 = 1
    /// 在席・通知の一時停止だけの保存でも版を進めるか。#1295 の契約では進める。`false` は進めない API（#1295 の初期の版）。
    var bumpsRev = true

    func sendHeartbeat(remainingSeconds: @escaping @MainActor @Sendable () -> Int?) async throws -> HeartbeatReply {
        // 認証を待つ間は 0 にしておき、送る直前に数え直した残り秒数で置き換える。
        heartbeats.append(0)
        let index = heartbeats.count - 1
        // 認証（アクセストークンの更新）の待ち。
        while holdAuth { try await Task.sleep(for: .milliseconds(10)) }
        guard let remaining = remainingSeconds() else { throw HeartbeatSkipped() }
        heartbeats[index] = remaining
        sentHeartbeats += 1
        while holdHeartbeat, index >= releasedHeartbeats { try await Task.sleep(for: .milliseconds(10)) }
        if let heartbeatError { throw heartbeatError }
        return HeartbeatReply(presence: manualAway ? .away : .active, effectivePresence: effectivePresence, sentAt: heartbeatSentAt)
    }

    func queryPresence(_ targets: [PresenceTarget]) async throws -> [String: Presence] {
        queries.append(targets)
        while holdQuery { try await Task.sleep(for: .milliseconds(10)) }
        if let queryError { throw queryError }
        // もう共有していないチャンネルで照会された相手は省く（サーバーと同じ）。
        let ids = Set(targets.filter { target in
            target.channelID.map { !(unshared[target.userID] ?? []).contains($0) } ?? true
        }.map(\.userID))
        return presences.filter { ids.contains($0.key) }
    }

    func updateOwnPresence(_ body: [String: JSONValue]) async throws -> OwnProfile {
        patches.append(body)
        while holdPatch { try await Task.sleep(for: .milliseconds(10)) }
        let outcome = Result { try commit(body) }
        // サーバーでは確定したが、応答が期限（15 秒）までに届かなかった。
        if timeoutAfterCommit {
            timeoutAfterCommit = false
            throw URLError(.timedOut)
        }
        // サーバーで確定（または 409 と判定）した後、応答だけが遅れる。
        while holdResponse { try await Task.sleep(for: .milliseconds(10)) }
        return try outcome.get()
    }

    private func commit(_ body: [String: JSONValue]) throws -> OwnProfile {
        if case .number(let base)? = body["base_rev"], Int64(base) != rev { throw ProfileConflict(profile: profile) }
        if case .string(let presence)? = body["presence"] { manualAway = presence == "away" }
        switch body["dnd_until"] {
        case .string(let raw)?: dndUntil = ZooDate.parse(raw)
        case .null?: dndUntil = nil
        default: break
        }
        if bumpsRev { rev += 1 }
        return profile
    }

    private var profile: OwnProfile {
        OwnProfile(status: .empty, rev: rev, presence: manualAway ? .away : profilePresence ?? .active, manualAway: manualAway,
                   dndUntil: dndUntil)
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
        // 保存は本人のプロフィールを読んだ後にだけ送る（版を返さない旧 API の応答として読む）。
        store.receive(OwnProfile(status: .empty), from: store.beginProfileRead())
        store.sceneChanged(active: true)
        try await until { store.own.presence == .active }
        #expect(client.heartbeats == [3600])

        #expect(await store.setManualAway(true) == .saved)
        #expect(client.patches == [["presence": .string("away")]])
        #expect(store.presence(of: "me") == .away)
        store.recordActivity()
        #expect(store.presence(of: "me") == .away)

        #expect(await store.setManualAway(false) == .saved)
        // 前の保存の応答で表示した設定の版（2）を base_rev に送る。
        #expect(client.patches.last == ["presence": .string("auto"), "base_rev": .number(2)])
        #expect(client.heartbeats.count == 2)
        #expect(store.own == OwnPresence(presence: .active, manualAway: false, dndUntil: nil, profileKnown: true))

        // 自動判定には戻したが、この端末から在席を送れなかったときは、そのことを分けて返す。
        _ = await store.setManualAway(true)
        client.heartbeatError = ZooError.invalidResponse
        #expect(await store.setManualAway(false) == .savedWithoutReport)
        #expect(store.own.manualAway == false)
    }

    @Test("heartbeat の応答は、手動の離席を presence だけで、本人のランプを effective_presence（ない旧サーバーでは presence）で読む")
    func heartbeatEffectivePresence() async throws {
        // （サーバーの手動の離席, effective_presence, ランプ）。effective_presence だけの away は、行ロックを待つ間に
        // 延長が切れた自動の離席なので、手動の離席にしない（本人メニューを「アクティブに変更」にしない）。
        let cases: [(Bool, Presence?, Presence)] = [
            (false, .away, .away),
            (false, .active, .active),
            (true, .away, .away),
            (false, nil, .active),
            (true, nil, .away),
        ]
        for (manual, effective, lamp) in cases {
            let client = PresenceStub()
            client.manualAway = manual
            client.effectivePresence = effective
            let store = PresenceStore(client: client, userID: "me")
            defer { store.shutdown() }
            store.sceneChanged(active: true)
            try await until { client.heartbeats.count == 1 && store.own.manualAway != nil }
            #expect(store.own.manualAway == manual)
            #expect(store.own.presence == lamp)
            #expect(store.presence(of: "me") == lamp)
        }
    }

    @Test("送信が期限で止まった後の「アクティブに変更」は、保存の前には送らず、保存に成功した後に 1 回だけ送る")
    func resumeAfterHaltSendsOnce() async throws {
        let client = PresenceStub()
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        // 保存は本人のプロフィールを読んだ後にだけ送る（版を返さない旧 API の応答として読む）。
        store.receive(OwnProfile(status: .empty), from: store.beginProfileRead())
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 && store.own.presence == .active }
        // 最後の成功から 90 秒を過ぎ、送信が止まっている。
        clock = at(200)
        client.holdPatch = true
        let change = Task { await store.setManualAway(false) }
        try await until { client.patches.count == 1 }
        try await Task.sleep(for: .milliseconds(100))
        #expect(client.heartbeats.count == 1)
        client.holdPatch = false
        let result = await change.value
        #expect(result == .saved)
        #expect(client.heartbeats.count == 2)
        try await Task.sleep(for: .milliseconds(200))
        #expect(client.heartbeats.count == 2)
        #expect(store.presence(of: "me") == .active)
    }

    @Test("保存が期限切れなら結果を確かめられなかったと伝え、409 は前の失敗によらず原因を決めつけない設定の文言で伝える（Web・TUI・Android の本人メニューと同じ）")
    func timedOutSaveThenConflict() async throws {
        let client = PresenceStub()
        client.rev = 3
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        store.receive(OwnProfile(status: .empty, rev: 3), from: store.beginProfileRead())

        // サーバーでは版 4 で一時停止が確定したが、応答が期限までに届かない。
        client.timeoutAfterCommit = true
        let first = await store.pauseNotifications(.hour1)
        #expect(first == .timedOut)
        #expect(first.message == UserStatusSaveMessage.timedOut)
        #expect(client.rev == 4)
        #expect(store.settingsRev == 3)

        // 同じ操作をやり直すと 409 になる。先の保存が届いていたのか、別の変更があったのかは決めつけない。
        let retry = await store.pauseNotifications(.hour1)
        #expect(retry == .conflict)
        #expect(retry.message == PresenceStore.SaveResult.conflictMessage)
        #expect(store.settingsRev == 4)
        #expect(store.own.dndUntil != nil)

        // 期限切れの後でなくても、409 は同じ文言で伝える。
        let resumed = await store.pauseNotifications(nil)
        #expect(resumed == .saved)
        client.rev += 1
        let stale = await store.pauseNotifications(.hour1)
        #expect(stale == .conflict)
        #expect(stale.message == PresenceStore.SaveResult.conflictMessage)
        #expect(PresenceStore.SaveResult.failed.message == nil)
    }

    @Test("送信が止まった状態で「アクティブに変更」をタップすると、触れた時点の操作から保存の完了までに heartbeat を 1 回だけ送る")
    func tapOnResumeSendsOnce() async throws {
        let client = PresenceStub()
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        // 保存は本人のプロフィールを読んだ後にだけ送る（版を返さない旧 API の応答として読む）。
        store.receive(OwnProfile(status: .empty), from: store.beginProfileRead())
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 && store.own.presence == .active }
        #expect(await store.setManualAway(true) == .saved)
        // 最後の成功から 90 秒を過ぎ、送信が止まっている。
        clock = at(200)

        // 1 回目: 触れた時点の操作（画面の操作の検知）が送信を再開し、その応答が保存より先に届く。
        store.recordActivity()
        try await until { client.heartbeats.count == 2 }
        let first = await store.setManualAway(false)
        #expect(first == .saved)
        try await Task.sleep(for: .milliseconds(200))
        #expect(client.heartbeats.count == 2)
        #expect(store.presence(of: "me") == .active)

        // 2 回目: 再び止まった後、触れた時点の送信の応答が、保存の後まで届かない。
        #expect(await store.setManualAway(true) == .saved)
        clock = at(400)
        client.holdHeartbeat = true
        client.releasedHeartbeats = 2
        store.recordActivity()
        try await until { client.heartbeats.count == 3 }
        let change = Task { await store.setManualAway(false) }
        try await until { client.patches.count == 4 }
        try await Task.sleep(for: .milliseconds(100))
        client.releasedHeartbeats = 3
        let second = await change.value
        #expect(second == .saved)
        try await Task.sleep(for: .milliseconds(200))
        #expect(client.heartbeats.count == 3)
        #expect(store.presence(of: "me") == .active)
        #expect(store.own.manualAway == false)
    }

    @Test("「アクティブに変更」の後、触れた時点の heartbeat を待つ間に取り込んだ新しい手動の離席を、待った後に書き戻さない")
    func waitKeepsNewerManualAway() async throws {
        let client = PresenceStub()
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        store.receive(OwnProfile(status: .empty), from: store.beginProfileRead())
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 && store.own.presence == .active }
        #expect(await store.setManualAway(true) == .saved)
        clock = at(200)
        client.holdHeartbeat = true
        client.releasedHeartbeats = 1
        // 触れた時点の操作が止まっていた送信を再開し、その応答が保存の後まで届かない。
        store.recordActivity()
        try await until { client.heartbeats.count == 2 }
        let change = Task { await store.setManualAway(false) }
        try await until { client.patches.count == 2 && !store.saving }
        // 待つ間に、ほかの端末の手動の離席を本人のプロフィールから取り込む（名簿の新しい版による読み直し）。
        store.receive(OwnProfile(status: .empty, rev: 9, presence: .away, manualAway: true), from: store.beginProfileRead())
        #expect(store.own.manualAway == true)
        client.releasedHeartbeats = 2
        let result = await change.value
        #expect(result == .saved)
        #expect(client.heartbeats.count == 2)
        #expect(store.own.manualAway == true)
        #expect(store.presence(of: "me") == .away)
        #expect(store.settingsRev == 9)
    }

    @Test("「アクティブに変更」の保存の応答より先に新しい手動の離席を取り込んでいたら、保存の後に書き戻さない")
    func newerProfileBeforeSaveResponse() async throws {
        let client = PresenceStub()
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        store.receive(OwnProfile(status: .empty), from: store.beginProfileRead())
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 && store.own.presence == .active }
        #expect(await store.setManualAway(true) == .saved)
        clock = at(200)
        // 触れた時点の操作が止まっていた送信を再開し、その heartbeat は成功する。
        store.recordActivity()
        try await until { client.heartbeats.count == 2 && !client.heartbeats.isEmpty }
        try await Task.sleep(for: .milliseconds(50))
        // 「アクティブに変更」はサーバーで確定したが、応答が遅れる。
        client.holdResponse = true
        let change = Task { await store.setManualAway(false) }
        try await until { client.patches.count == 2 }
        // その応答より先に、ほかの端末の手動の離席（より新しい版）を取り込む。
        store.receive(OwnProfile(status: .empty, rev: 9, presence: .away, manualAway: true), from: store.beginProfileRead())
        client.holdResponse = false
        let result = await change.value
        #expect(result == .saved)
        #expect(client.heartbeats.count == 2)
        #expect(store.settingsRev == 9)
        #expect(store.own.manualAway == true)
        #expect(store.presence(of: "me") == .away)
    }

    @Test("新しい手動の離席を取得で取り込んだ後に、古い「アクティブに変更」の保存の応答と、触れた時点の heartbeat の応答が届いても書き戻さない")
    func newerProfileBeforeSaveAndHeartbeat() async throws {
        let client = PresenceStub()
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        store.receive(OwnProfile(status: .empty), from: store.beginProfileRead())
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 && store.own.presence == .active }
        #expect(await store.setManualAway(true) == .saved)
        clock = at(200)
        // 触れた時点の操作が止まっていた送信を再開する。その heartbeat の応答は保留する。
        client.holdHeartbeat = true
        client.releasedHeartbeats = 1
        store.recordActivity()
        try await until { client.heartbeats.count == 2 }
        // 「アクティブに変更」はサーバーで確定したが、応答は保留する。
        client.holdResponse = true
        let change = Task { await store.setManualAway(false) }
        try await until { client.patches.count == 2 }
        // 1. ほかの端末の手動の離席（より新しい版）を取得で取り込む。
        store.receive(OwnProfile(status: .empty, rev: 9, presence: .away, manualAway: true), from: store.beginProfileRead())
        #expect(store.own.manualAway == true)
        // 2. 古い版の保存の応答が届く（採用しない）。
        client.holdResponse = false
        try await Task.sleep(for: .milliseconds(100))
        #expect(store.own.manualAway == true)
        // 3. 触れた時点の heartbeat の応答（active）が届く。
        client.releasedHeartbeats = 2
        let result = await change.value
        #expect(result == .saved)
        #expect(client.heartbeats.count == 2)
        #expect(store.settingsRev == 9)
        #expect(store.own.manualAway == true)
        #expect(store.presence(of: "me") == .away)
    }

    @Test("自動の離席から始め、最初の取得が heartbeat の書き込み前の離席を先に返しても、その後の heartbeat のアクティブをランプに出す")
    func firstReadBeforeHeartbeatKeepsLamp() async throws {
        let client = PresenceStub()
        client.effectivePresence = .active
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        let read = store.beginProfileRead()
        client.holdHeartbeat = true
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 }
        // 最初の取得は heartbeat の書き込みの前に読んだ自動の離席を先に返す。
        store.receive(OwnProfile(status: .empty, rev: 3, presence: .away, manualAway: false), from: read)
        #expect(store.own.manualAway == false)
        #expect(store.own.presence == .away)
        // その後に heartbeat がアクティブを返す。
        client.releasedHeartbeats = 1
        try await until { store.own.presence == .active }
        #expect(store.own.manualAway == false)
        #expect(store.presence(of: "me") == .active)
        #expect(store.settingsRev == 3)
    }

    @Test("残りの短い heartbeat の延長が切れた後に読んだ自動の離席を、遅れて届いたその heartbeat のアクティブで上書きしない")
    func expiredHeartbeatKeepsLaterAway() async throws {
        let client = PresenceStub()
        client.effectivePresence = .active
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 && store.own.presence == .active }
        // 最後の操作を、次の送信（30 秒）の時点で無操作 59 分 55 秒になる時刻にする（時計が戻った後の操作として記録する）。
        clock = at(-3565)
        store.recordActivity()
        // 次の heartbeat は残り 5 秒で送り、その応答は保留する（サーバーでは成功している）。
        client.holdHeartbeat = true
        client.releasedHeartbeats = 1
        clock = at(30)
        store.connectionChanged(online: false)
        store.connectionChanged(online: true)
        try await until { client.heartbeats.count == 2 }
        #expect(client.heartbeats.last == 5)
        // 送った直後に本人が操作する。延びるのは端末の無操作の期限だけで、サーバーの延長は 5 秒のまま。
        clock = at(31)
        store.recordActivity()
        // 5 秒の延長が切れた後（送信から 8 秒後）に読んだ取得が、自動の離席を先に返す。
        clock = at(38)
        store.receive(OwnProfile(status: .empty, rev: 3, presence: .away, manualAway: false), from: store.beginProfileRead())
        #expect(store.own.presence == .away)
        // その後に、先の heartbeat のアクティブが届く（90 秒以内だが、送った延長は切れている）。
        client.releasedHeartbeats = 2
        try await Task.sleep(for: .milliseconds(200))
        #expect(store.own.presence == .away)
        #expect(store.own.manualAway == false)
        #expect(store.presence(of: "me") == .away)
    }

    @Test("タイムゾーンの保存の応答が新しい版で手動の設定を変えていたら、それより前に送った heartbeat の応答は使わない")
    func zoneSaveWithNewerManualDropsHeartbeat() async throws {
        let client = PresenceStub()
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        store.receive(OwnProfile(status: .empty, rev: 1), from: store.beginProfileRead())
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 && store.own.presence == .active }
        // 次の heartbeat を送り、その応答は保留する（古い設定からの答え: 手動の離席ではない）。
        client.holdHeartbeat = true
        client.releasedHeartbeats = 1
        clock = at(30)
        store.connectionChanged(online: false)
        store.connectionChanged(online: true)
        try await until { client.heartbeats.count == 2 }
        // その間にほかの端末が手動の離席にし、タイムゾーンの保存の応答がそれを新しい版で運んだ。
        store.adoptZoneSave(OwnProfile(status: .empty, rev: 2, presence: .away, manualAway: true))
        #expect(store.own.manualAway == true)
        #expect(store.settingsRev == 2)
        client.releasedHeartbeats = 2
        try await Task.sleep(for: .milliseconds(200))
        #expect(store.own.manualAway == true)
        #expect(store.presence(of: "me") == .away)
    }

    @Test("タイムゾーンだけの保存の応答で手動の設定が変わらなければ、送っている heartbeat の応答を使う")
    func zoneOnlySaveKeepsHeartbeat() async throws {
        let client = PresenceStub()
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        store.receive(OwnProfile(status: .empty, rev: 1), from: store.beginProfileRead())
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 && store.own.presence == .active }
        client.holdHeartbeat = true
        client.releasedHeartbeats = 1
        client.effectivePresence = .away
        clock = at(30)
        store.connectionChanged(online: false)
        store.connectionChanged(online: true)
        try await until { client.heartbeats.count == 2 }
        // 同じ手動の設定の、新しい版の応答（ステータスなどをほかの端末で保存した）。
        store.adoptZoneSave(OwnProfile(status: .empty, rev: 2, presence: .active, manualAway: false))
        #expect(store.settingsRev == 2)
        client.releasedHeartbeats = 2
        try await until { store.own.presence == .away }
        #expect(store.own.manualAway == false)
    }

    @Test("表示に使わなかった heartbeat の応答の後に届いた取得は、その在席と手動の離席を使う")
    func unusedHeartbeatKeepsLaterRead() async throws {
        let client = PresenceStub()
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        store.receive(OwnProfile(status: .empty), from: store.beginProfileRead())
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 && store.own.presence == .active }
        // 次の heartbeat を送り、その応答は保留する。
        client.holdHeartbeat = true
        client.releasedHeartbeats = 1
        clock = at(30)
        store.connectionChanged(online: false)
        store.connectionChanged(online: true)
        try await until { client.heartbeats.count == 2 }
        // 送った後に本人の設定を保存したので、その heartbeat の応答は表示に使わない。
        #expect(await store.pauseNotifications(.hour1) == .saved)
        // 保存の後に読み始めた取得。
        let read = store.beginProfileRead()
        client.releasedHeartbeats = 2
        try await Task.sleep(for: .milliseconds(200))
        #expect(store.own.manualAway == false)
        // 取得は、ほかの端末の手動の離席（より新しい版）を返す。使わなかった応答のために捨てない。
        store.receive(OwnProfile(status: .empty, rev: 10, presence: .away, manualAway: true), from: read)
        #expect(store.settingsRev == 10)
        #expect(store.own.manualAway == true)
        #expect(store.presence(of: "me") == .away)
    }

    @Test("本人の設定の保存は 1 件ずつ送り、応答を待つ間の次の操作は送らない（メニューを閉じて開き直しても同じ共有の処理）")
    func savesOneAtATime() async throws {
        let client = PresenceStub()
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        // 保存は本人のプロフィールを読んだ後にだけ送る（版を返さない旧 API の応答として読む）。
        store.receive(OwnProfile(status: .empty), from: store.beginProfileRead())
        client.holdPatch = true
        let pausing = Task { await store.pauseNotifications(.hour1) }
        try await until { client.patches.count == 1 && store.saving }
        // 開き直したメニューは同じ store を見るので、保存中は操作できず、呼ばれても送らない。
        let second = await store.setManualAway(true)
        #expect(second == .failed)
        #expect(client.patches.count == 1)
        client.holdPatch = false
        let first = await pausing.value
        #expect(first == .saved)
        #expect(!store.saving)
        let next = await store.setManualAway(true)
        #expect(next == .saved)
        #expect(client.patches.count == 2)
    }

    @Test("本人のプロフィールを読むまでは、手動の離席・通知の一時停止を保存しない（base_rev を添えられないため）")
    func savesOnlyAfterProfileRead() async throws {
        let client = PresenceStub()
        client.rev = 4
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        let away = await store.setManualAway(true)
        let paused = await store.pauseNotifications(.hour1)
        #expect(away == .failed && paused == .failed)
        #expect(client.patches.isEmpty)
        // 読んだ後は、その版を添えて保存する。
        store.receive(OwnProfile(status: .empty, rev: 4), from: store.beginProfileRead())
        let saved = await store.pauseNotifications(.hour1)
        #expect(saved == .saved)
        #expect(client.patches.count == 1)
        #expect(client.patches.last?["base_rev"] == .number(4))
    }

    @Test("通知の一時停止は期限を送り、再開は null を送る。在席は変えない")
    func pausesNotifications() async throws {
        let client = PresenceStub()
        let store = PresenceStore(client: client, userID: "me", now: { start })
        defer { store.shutdown() }
        // 保存は本人のプロフィールを読んだ後にだけ送る（版を返さない旧 API の応答として読む）。
        store.receive(OwnProfile(status: .empty), from: store.beginProfileRead())
        #expect(await store.pauseNotifications(.hour1) == .saved)
        #expect(client.patches == [["dnd_until": .string("2026-12-23T05:26:40Z")]])
        #expect(store.own.dndUntil == at(3600))
        #expect(await store.pauseNotifications(nil) == .saved)
        #expect(client.patches.last == ["dnd_until": .null, "base_rev": .number(2)])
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

    @Test("同じ相手の表示を閉じて開き直したら、次の定期照会を待たずに（前回から 5 秒空けて）読み直す")
    func reopenRequeries() async throws {
        let client = PresenceStub()
        client.presences = ["a": .active]
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        store.retain("a", channelID: "c1")
        try await until { store.presence(of: "a") == .active }
        store.release("a", channelID: "c1")
        #expect(store.presence(of: "a") == nil)
        store.retain("a", channelID: "c1")
        try await until(seconds: 8) { store.presence(of: "a") == .active }
        #expect(client.queries.count == 2)
    }

    @Test("在席と通知の一時停止が同じまま版だけが進んでも、画面が示す設定の版の変化として通知する（離席のボタンが新しい版で保存する）")
    func revOnlyChangeIsObserved() async throws {
        let client = PresenceStub()
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        store.receive(OwnProfile(status: .empty, rev: 3, presence: .active, manualAway: false), from: store.beginProfileRead())
        final class Flag: @unchecked Sendable { var changed = false }
        let flag = Flag()
        let before = withObservationTracking { store.shownSettings() } onChange: { flag.changed = true }
        // ステータスだけを保存した応答。在席・手動の離席・通知の一時停止は同じで、版だけが進む。
        store.adopt(OwnProfile(status: .empty, rev: 4, presence: .active, manualAway: false))
        #expect(flag.changed)
        #expect(store.shownSettings() != before)
    }

    @Test("起動して最初に前面へ来る前に届いた本人のプロフィールでは、自動判定の点を示さず、送信も始めない（手動の離席は示す）")
    func backgroundLaunchHidesOwnLamp() async throws {
        let client = PresenceStub()
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        // 背面で起動し、前面に来る前に本人のプロフィールが届いた。
        store.sceneChanged(active: false, background: true)
        store.receive(OwnProfile(status: .empty, rev: 1, presence: .active, manualAway: false), from: store.beginProfileRead())
        #expect(store.own.presence == nil)
        store.recordActivity()
        try await Task.sleep(for: .milliseconds(200))
        #expect(client.heartbeats.isEmpty)
        store.receive(OwnProfile(status: .empty, rev: 2, presence: .away, manualAway: true), from: store.beginProfileRead())
        #expect(store.presence(of: "me") == .away)
        // 前面に来たら送信を始める。
        store.receive(OwnProfile(status: .empty, rev: 3, presence: .active, manualAway: false), from: store.beginProfileRead())
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 && store.own.presence == .active }
    }

    @Test("回線が切れたら相手の在席も不明にし、戻ったら読み直す")
    func offlineForgetsOthers() async throws {
        let client = PresenceStub()
        client.presences = ["a": .active]
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        store.retain("a", channelID: nil)
        try await until { store.presence(of: "a") == .active }
        store.connectionChanged(online: false)
        #expect(store.presence(of: "a") == nil)
        store.connectionChanged(online: true)
        try await until(seconds: 8) { store.presence(of: "a") == .active }
    }

    @Test("回線のない間は、照会の間隔が過ぎても、表示する相手が増えても照会せず、回線が戻ったら読み直す")
    func offlineSkipsQueries() async throws {
        let client = PresenceStub()
        client.presences = ["a": .active, "b": .away]
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        store.retain("a", channelID: nil)
        try await until { store.presence(of: "a") == .active }
        let queries = client.queries.count
        store.connectionChanged(online: false)
        // 定期照会の間隔（30 秒）が過ぎ、表示する相手も増える。
        clock = at(60)
        store.retain("b", channelID: nil)
        try await Task.sleep(for: .milliseconds(800))
        #expect(client.queries.count == queries)
        #expect(store.presence(of: "a") == nil)
        #expect(store.presence(of: "b") == nil)
        store.connectionChanged(online: true)
        try await until { store.presence(of: "a") == .active && store.presence(of: "b") == .away }
        #expect(client.queries.count == queries + 1)
    }

    @Test("回線が切れてランプを消した後に、その前に読み始めた取得が届いても、古い自動判定の在席でランプを戻さない（手動の設定は使う）")
    func offlineKeepsLampFromOlderRead() async throws {
        let client = PresenceStub()
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        store.receive(OwnProfile(status: .empty), from: store.beginProfileRead())
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 && store.own.presence == .active }
        // 回線が切れる前に読み始めた取得（アクティブを読む）。
        let before = store.beginProfileRead()
        client.holdHeartbeat = true
        client.releasedHeartbeats = 1
        store.connectionChanged(online: false)
        #expect(store.presence(of: "me") == nil)
        // 回線のない間に届いても、ランプは不明のまま。
        store.receive(OwnProfile(status: .empty, rev: 4, presence: .active, manualAway: false), from: before)
        #expect(store.presence(of: "me") == nil)
        #expect(store.own.manualAway == false)
        #expect(store.settingsRev == 4)
        // 回線が戻った後（heartbeat の応答の前）に、切れる前に読み始めた別の取得が届いても同じ。手動の設定は使う。
        store.connectionChanged(online: true)
        store.receive(OwnProfile(status: .empty, rev: 5, presence: .active, manualAway: false), from: before)
        #expect(store.own.presence == nil)
        #expect(store.settingsRev == 5)
        store.receive(OwnProfile(status: .empty, rev: 6, presence: .away, manualAway: true), from: before)
        #expect(store.own.manualAway == true)
        #expect(store.presence(of: "me") == .away)
    }

    @Test("heartbeat が失敗したら自動判定のランプを消し、その前に読み始めた取得のアクティブで戻さない（手動の離席は使う）")
    func failedHeartbeatClearsLamp() async throws {
        let client = PresenceStub()
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        store.receive(OwnProfile(status: .empty), from: store.beginProfileRead())
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 && store.own.presence == .active }
        // 失敗の前に読み始めた取得（アクティブを読む）。
        let before = store.beginProfileRead()
        // 回線はあるまま、次の heartbeat が失敗する（期限切れなど）。
        client.heartbeatError = URLError(.timedOut)
        clock = at(100)
        store.recordActivity()
        try await until { client.heartbeats.count == 2 && store.own.presence == nil }
        #expect(store.presence(of: "me") == nil)
        store.receive(OwnProfile(status: .empty, rev: 4, presence: .active, manualAway: false), from: before)
        #expect(store.own.presence == nil)
        #expect(store.settingsRev == 4)
        store.receive(OwnProfile(status: .empty, rev: 5, presence: .away, manualAway: true), from: before)
        #expect(store.presence(of: "me") == .away)
    }

    @Test("最後のシーンの切断でランプを消した後に、その前に読み始めた取得が届いても、再開した後のランプを古いアクティブで戻さない")
    func sceneClearKeepsLampFromOlderRead() async throws {
        let client = PresenceStub()
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        store.receive(OwnProfile(status: .empty), from: store.beginProfileRead())
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 && store.own.presence == .active }
        let before = store.beginProfileRead()
        // 最後のシーンが切れてランプを消し、再び開いて送信を再開する（その heartbeat の応答は保留する）。
        store.sceneDisconnected()
        #expect(store.own.presence == nil)
        client.holdHeartbeat = true
        client.releasedHeartbeats = 1
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 2 }
        // 切れる前に読み始めた取得のアクティブでは、ランプを戻さない。手動の設定と通知の一時停止は使う。
        let until = Date.now.addingTimeInterval(3600)
        store.receive(OwnProfile(status: .empty, rev: 4, presence: .active, manualAway: false, dndUntil: until), from: before)
        #expect(store.own.presence == nil)
        #expect(store.own.notifications == .paused(until))
        store.receive(OwnProfile(status: .empty, rev: 5, presence: .away, manualAway: true), from: before)
        #expect(store.presence(of: "me") == .away)
    }

    @Test("メニューを開いた後に別の端末の一時停止の変更を読み直しても、開いた時点の版を送り、409 なら新しい一時停止を保つ")
    func menuSendsRevAtOpen() async throws {
        let client = PresenceStub()
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        // 30 分の一時停止（版 4）を表示して、メニューを開く。
        client.rev = 3
        let thirty = try await client.updateOwnPresence(["dnd_until": .string(Date.now.addingTimeInterval(1800).ISO8601Format())])
        store.receive(thirty, from: store.beginProfileRead())
        #expect(store.settingsRev == 4)
        let opened = store.shownSettings()
        // 別の端末が 2 時間に変え（版 5）、この端末も読み直す。
        let twoHours = Date.now.addingTimeInterval(7200)
        let changed = try await client.updateOwnPresence(["dnd_until": .string(twoHours.ISO8601Format())])
        store.receive(changed, from: store.beginProfileRead())
        #expect(store.settingsRev == 5)
        // 開いたメニューの「通知を再開」は、開いた時点の版 4 を送る。409 になり、2 時間の一時停止を保つ。
        let result = await store.pauseNotifications(nil, shown: opened)
        #expect(result == .conflict)
        #expect(client.patches.last?["base_rev"] == .number(4))
        let pausedUntil = try #require(store.own.notifications.pausedUntil)
        #expect(abs(pausedUntil.timeIntervalSince(twoHours)) < 1)
        #expect(store.settingsRev == 5)
        // 手動の離席の切替も、示していた版を送る。
        let toggle = await store.setManualAway(true, shown: opened)
        #expect(toggle == .conflict)
        #expect(client.patches.last?["base_rev"] == .number(4))
        #expect(store.own.manualAway == false)
    }

    @Test("取得を挟まなくても、送った短い延長が切れた後に届いた heartbeat のアクティブはランプに出さず、不明にする")
    func expiredHeartbeatWithoutRead() async throws {
        let client = PresenceStub()
        client.effectivePresence = .active
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        store.receive(OwnProfile(status: .empty), from: store.beginProfileRead())
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 && store.own.presence == .active }
        // 次の送信（30 秒）の時点で無操作 59 分 55 秒になる操作の時刻にする（時計が戻った後の操作として記録する）。
        clock = at(-3565)
        store.recordActivity()
        client.holdHeartbeat = true
        client.releasedHeartbeats = 1
        clock = at(30)
        store.connectionChanged(online: false)
        store.connectionChanged(online: true)
        try await until { client.heartbeats.count == 2 }
        #expect(client.heartbeats.last == 5)
        // 送った直後に本人が操作する（端末の無操作の期限だけが延びる）。延長が切れた後（8 秒後）に応答が届く。
        clock = at(31)
        store.recordActivity()
        clock = at(38)
        client.releasedHeartbeats = 2
        try await Task.sleep(for: .milliseconds(200))
        #expect(store.own.presence == nil)
        #expect(store.own.manualAway == false)
    }

    @Test("照会したチャンネルで相手が省かれたら、表示中のほかの共有チャンネルで読み直し、ほかになければ残ったチャンネルで照会する")
    func unsharedChannelAsksThroughAnother() async throws {
        let client = PresenceStub()
        client.presences = ["a": .active]
        // c2 は相手が退出したチャンネル（過去の投稿の表示）。
        client.unshared = ["a": ["c2"]]
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        store.retain("a", channelID: "c1")
        store.retain("a", channelID: "c2")
        try await until { client.queries.count == 1 && store.presence(of: "a") == nil }
        #expect(client.queries[0] == [PresenceTarget(userID: "a", channelID: "c2")])
        // 次の定期照会（30 秒）を待たず、前回から 5 秒後に c1 で読み直す。
        try await until(seconds: 8) { store.presence(of: "a") == .active }
        #expect(client.queries.last == [PresenceTarget(userID: "a", channelID: "c1")])
        // c1 の表示が外れたら、ほかにないので残った c2 で照会する。
        store.release("a", channelID: "c1")
        #expect(store.presence(of: "a") == nil)
        try await until(seconds: 8) { client.queries.last == [PresenceTarget(userID: "a", channelID: "c2")] }
    }

    @Test("新しい版が手動の設定を変えたら、それより前に送った heartbeat の応答（古い設定からの答え）を使わない")
    func heartbeatBeforeNewerManualIsIgnored() async throws {
        // 手動の離席を、別の端末が終えた。
        do {
            let client = PresenceStub()
            client.manualAway = true
            client.effectivePresence = .away
            client.holdHeartbeat = true
            let store = PresenceStore(client: client, userID: "me")
            defer { store.shutdown() }
            store.receive(OwnProfile(status: .empty, rev: 3, presence: .away, manualAway: true), from: store.beginProfileRead())
            store.sceneChanged(active: true)
            try await until { client.heartbeats.count == 1 }
            store.receive(OwnProfile(status: .empty, rev: 4, presence: .active, manualAway: false), from: store.beginProfileRead())
            client.releasedHeartbeats = 1
            try await Task.sleep(for: .milliseconds(200))
            #expect(store.own.manualAway == false)
            #expect(store.presence(of: "me") == .active)
        }
        // 別の端末が手動の離席にした。
        do {
            let client = PresenceStub()
            client.effectivePresence = .active
            client.holdHeartbeat = true
            let store = PresenceStore(client: client, userID: "me")
            defer { store.shutdown() }
            store.receive(OwnProfile(status: .empty, rev: 3, presence: .active, manualAway: false), from: store.beginProfileRead())
            store.sceneChanged(active: true)
            try await until { client.heartbeats.count == 1 }
            store.receive(OwnProfile(status: .empty, rev: 4, presence: .away, manualAway: true), from: store.beginProfileRead())
            client.releasedHeartbeats = 1
            try await Task.sleep(for: .milliseconds(200))
            #expect(store.own.manualAway == true)
            #expect(store.presence(of: "me") == .away)
        }
    }

    @Test("手動の離席中に読み始めた同じ版（または版なし）の取得が、別の端末が自動判定に戻した後の heartbeat より遅れて届いても、手動の設定もランプも離席に戻さない")
    func staleSameRevReadAfterHeartbeatEndsAway() async throws {
        for rev in [Int64(3), nil] {
            let client = PresenceStub()
            client.manualAway = true
            client.effectivePresence = .away
            client.holdHeartbeat = true
            let store = PresenceStore(client: client, userID: "me")
            defer { store.shutdown() }
            store.receive(OwnProfile(status: .empty, rev: rev, presence: .away, manualAway: true), from: store.beginProfileRead())
            store.sceneChanged(active: true)
            try await until { client.heartbeats.count == 1 }
            let read = store.beginProfileRead()
            // 別の端末が自動判定に戻し、送信中の heartbeat がアクティブと答えて受理される。
            client.manualAway = false
            client.effectivePresence = .active
            client.releasedHeartbeats = 1
            try await until { store.own.manualAway == false && store.presence(of: "me") == .active }
            // 読み始めた時点の、手動の離席の値が遅れて届く。
            store.receive(OwnProfile(status: .empty, rev: rev, presence: .away, manualAway: true), from: read)
            #expect(store.own.manualAway == false)
            #expect(store.presence(of: "me") == .active)
        }
    }

    @Test("回線の切断の後に届いた保存の応答では、自動判定のランプを戻さない（通知の一時停止と版は使う）")
    func saveAnswerOfflineKeepsLampUnknown() async throws {
        let client = PresenceStub()
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        store.receive(OwnProfile(status: .empty, rev: 1, presence: .active, manualAway: false), from: store.beginProfileRead())
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 && store.presence(of: "me") == .active }
        client.holdResponse = true
        let saving = Task { await store.pauseNotifications(.hour1) }
        try await until { client.patches.count == 1 }
        store.connectionChanged(online: false)
        #expect(store.presence(of: "me") == nil)
        client.holdResponse = false
        #expect(await saving.value == .saved)
        #expect(store.presence(of: "me") == nil)
        #expect(store.own.dndUntil != nil)
        #expect(store.settingsRev == 2)
    }

    @Test("表示がすべて外れた後に同じ相手を同じチャンネルで表示し直したら、外れる前に始めた照会の応答を使わず、読み直すまで不明にする")
    func reregisteredTargetIgnoresEarlierQuery() async throws {
        let client = PresenceStub()
        client.presences = ["a": .away]
        client.holdQuery = true
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        store.retain("a", channelID: "c1")
        try await until { client.queries.count == 1 }
        store.release("a", channelID: "c1")
        store.retain("a", channelID: "c1")
        client.presences = ["a": .active]
        client.holdQuery = false
        try await Task.sleep(for: .milliseconds(200))
        #expect(store.presence(of: "a") == nil)
        // 前回の開始から 5 秒後に読み直す。
        try await until(seconds: 8) { store.presence(of: "a") == .active }
        #expect(client.queries.count == 2)
    }

    @Test("表示中のチャンネルがすべて相手を省いたら追加の照会はせず、次の照会で省かれたのが最も前のチャンネルを試し、答えたチャンネルは省かれた記録から外す")
    func allChannelsLeftOutRotate() async throws {
        let client = PresenceStub()
        client.presences = ["a": .active]
        client.unshared = ["a": ["c1", "c2"]]
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        store.retain("a", channelID: "c1")
        store.retain("a", channelID: "c2")
        try await until { client.queries.count == 1 }
        #expect(client.queries[0] == [PresenceTarget(userID: "a", channelID: "c2")])
        // c2 で省かれたので、5 秒後に c1 で試す。
        try await until(seconds: 8) { client.queries.count == 2 }
        #expect(client.queries[1] == [PresenceTarget(userID: "a", channelID: "c1")])
        // どちらも省いたので、追加の照会はしない（次の定期の照会を待つ）。
        try await Task.sleep(for: .milliseconds(6500))
        #expect(client.queries.count == 2)
        #expect(store.presence(of: "a") == nil)
        // 相手が c2 に参加し直した。次の照会（ここでは前面への復帰）は、省かれたのが最も前の c2 で行う。
        client.unshared = ["a": ["c1"]]
        store.sceneChanged(active: false)
        store.sceneChanged(active: true)
        try await until { store.presence(of: "a") == .active }
        #expect(client.queries.last == [PresenceTarget(userID: "a", channelID: "c2")])
        // 答えた c2 は省かれた記録から外れ、以後も c2 で照会する。
        store.sceneChanged(active: false)
        try await Task.sleep(for: .milliseconds(5100))
        store.sceneChanged(active: true)
        try await until { client.queries.count == 4 }
        #expect(client.queries.last == [PresenceTarget(userID: "a", channelID: "c2")])
    }

    @Test("iPad で複数のウィンドウを開いているとき、ほかのウィンドウが背面に移っても、前面のウィンドウがあれば照会を続ける")
    func otherWindowBackgroundKeepsQuery() async throws {
        let client = PresenceStub()
        client.presences = ["a": .active]
        client.holdQuery = true
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        store.sceneChanged(active: true, scene: "A")
        store.sceneChanged(active: true, scene: "B")
        store.retain("a", channelID: nil)
        try await until { client.queries.count == 1 }
        // ウィンドウ B だけが背面に移る。A は前面のまま。
        store.sceneChanged(active: false, background: true, scene: "B")
        client.holdQuery = false
        try await until { store.presence(of: "a") == .active }
        // A も前面を離れたら照会しない。
        store.sceneChanged(active: false, scene: "A")
        let count = client.queries.count
        store.retain("b", channelID: nil)
        try await Task.sleep(for: .milliseconds(500))
        #expect(client.queries.count == count)
    }

    @Test("読み始めた後に heartbeat を表示に使っていても、新しい版の手動の離席は使う")
    func newerManualAwayAfterHeartbeat() async throws {
        let client = PresenceStub()
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        store.receive(OwnProfile(status: .empty, rev: 3), from: store.beginProfileRead())
        let read = store.beginProfileRead()
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 && store.own.presence == .active }
        #expect(store.own.manualAway == false)
        // 別の端末が手動の離席にした新しい版（4）が届く。
        store.receive(OwnProfile(status: .empty, rev: 4, presence: .away, manualAway: true), from: read)
        #expect(store.settingsRev == 4)
        #expect(store.own.manualAway == true)
        #expect(store.presence(of: "me") == .away)
    }

    @Test("heartbeat を表示に使った後に新しい版が手動の離席を終えたら取得の在席を使い、ランプを消した後なら不明にする")
    func newerReadEndsManualAway() async throws {
        // heartbeat の away は終わった手動の離席によるものなので、取得の在席を使う。
        do {
            let client = PresenceStub()
            client.manualAway = true
            client.effectivePresence = .away
            let store = PresenceStore(client: client, userID: "me")
            defer { store.shutdown() }
            store.receive(OwnProfile(status: .empty, rev: 3, presence: .away, manualAway: true), from: store.beginProfileRead())
            let read = store.beginProfileRead()
            store.sceneChanged(active: true)
            try await until { client.heartbeats.count == 1 }
            try await Task.sleep(for: .milliseconds(100))
            store.receive(OwnProfile(status: .empty, rev: 4, presence: .active, manualAway: false), from: read)
            #expect(store.own.manualAway == false)
            #expect(store.presence(of: "me") == .active)
        }
        // 回線が切れてランプを消した後なら、終わった手動の離席の away を残さず不明にする。
        do {
            let client = PresenceStub()
            client.manualAway = true
            client.effectivePresence = .away
            let store = PresenceStore(client: client, userID: "me")
            defer { store.shutdown() }
            store.receive(OwnProfile(status: .empty, rev: 3, presence: .away, manualAway: true), from: store.beginProfileRead())
            store.sceneChanged(active: true)
            try await until { client.heartbeats.count == 1 }
            let read = store.beginProfileRead()
            store.connectionChanged(online: false)
            #expect(store.presence(of: "me") == .away)
            store.receive(OwnProfile(status: .empty, rev: 4, presence: .active, manualAway: false), from: read)
            #expect(store.own.manualAway == false)
            #expect(store.presence(of: "me") == nil)
        }
    }

    @Test("通知の一時停止の保存の応答を待つ間に読み始めた取得が、その応答より新しい版を返したら使う")
    func newerReadAfterSave() async throws {
        let client = PresenceStub()
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        store.receive(OwnProfile(status: .empty, rev: 4), from: store.beginProfileRead())
        client.rev = 4
        // この端末で一時停止し、版 5 の応答を待つ。
        client.holdResponse = true
        let pausing = Task { await store.pauseNotifications(.hour1) }
        try await until { client.patches.count == 1 }
        // ほかの端末が再開し（版 6）、名簿で知った版 6 の取得を読み始める。
        let read = store.beginProfileRead()
        client.holdResponse = false
        #expect(await pausing.value == .saved)
        #expect(store.settingsRev == 5)
        #expect(store.own.notifications.pausedUntil != nil)
        // 版 5 の応答の後に、版 6（再開済み）の取得が届く。
        store.receive(OwnProfile(status: .empty, rev: 6), from: read)
        #expect(store.settingsRev == 6)
        #expect(store.own.notifications == .on)
        // 古い版の取得は、これまでどおり使わない。
        store.receive(OwnProfile(status: .empty, rev: 5, dndUntil: Date.now.addingTimeInterval(3600)), from: read)
        #expect(store.own.notifications == .on)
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
        // 前回の照会から 5 秒の間隔を守って読み直す。
        try await until(seconds: 8) { store.presence(of: "a") == .active }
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
        #expect(store.own.notifications.label(now: .now) == "確認中…")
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
        // 保存は本人のプロフィールを読んだ後にだけ送る（版を返さない旧 API の応答として読む）。
        store.receive(OwnProfile(status: .empty), from: store.beginProfileRead())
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
        // 保存は本人のプロフィールを読んだ後にだけ送る（版を返さない旧 API の応答として読む）。
        store.receive(OwnProfile(status: .empty), from: store.beginProfileRead())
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

    @Test("定期の送信は、認証を待つ間に 90 秒の期限が切れたら送らず、点いていたランプを不明にし、次の操作まで送らない")
    func leaseLapsedDuringAuthWaitSkipsSend() async throws {
        let client = PresenceStub()
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        try await until { client.sentHeartbeats == 1 && store.presence(of: "me") == .active }
        // 30 秒後の定期の送信が、認証を待つ（回線の復帰で送り始める）。
        client.holdAuth = true
        clock = at(30)
        store.connectionChanged(online: false)
        store.connectionChanged(online: true)
        try await until { client.heartbeats.count == 2 }
        store.receive(OwnProfile(status: .empty, rev: 1, presence: .active), from: store.beginProfileRead())
        #expect(store.presence(of: "me") == .active)
        // 認証を待つ間に、最後の成功から 90 秒を過ぎた。その間に本人の操作はない。
        clock = at(95)
        client.holdAuth = false
        try await Task.sleep(for: .milliseconds(300))
        #expect(client.sentHeartbeats == 1)
        #expect(store.presence(of: "me") == nil)
        #expect(client.heartbeats.count == 2)
        // 次の操作で、その操作から数え直して送る。
        store.recordActivity()
        try await until { client.sentHeartbeats == 2 && store.presence(of: "me") == .active }
    }

    @Test("認証を待つ間に期限が切れて送らなかった定期の送信は、「アクティブに変更」の結果に使わず、その後の即時送信の結果を待つ")
    func skippedPeriodicSendLeavesSetActiveResult() async throws {
        let client = PresenceStub()
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        store.receive(OwnProfile(status: .empty), from: store.beginProfileRead())
        store.sceneChanged(active: true)
        try await until { client.sentHeartbeats == 1 }
        // 30 秒後の定期の送信が、認証を待つ（回線の復帰で送り始める）。
        client.holdAuth = true
        clock = at(30)
        store.connectionChanged(online: false)
        store.connectionChanged(online: true)
        try await until { client.heartbeats.count == 2 }
        // 期限内の操作（送信を再開しない）の後、定期の送信が認証を待つ間に「アクティブに変更」を保存した（期限の前）。
        clock = at(31)
        store.recordActivity()
        clock = at(35)
        let change = Task { await store.setManualAway(false) }
        try await until { !client.patches.isEmpty }
        try await Task.sleep(for: .milliseconds(50))
        // 認証の待ちが、最後の成功から 90 秒を過ぎて終わった。定期の送信は送らず、「アクティブに変更」の送信は送る。
        clock = at(95)
        client.heartbeatSentAt = at(95)
        client.holdAuth = false
        #expect(await change.value == .saved)
        #expect(client.sentHeartbeats == 2)
        #expect(store.presence(of: "me") == .active)
    }

    @Test("認証を待った後に送って失敗した定期の送信は、次の送信を送った時刻から 30 秒待つ（送信を始めた時刻からではない）")
    func failedSendAfterAuthWaitDelaysNext() async throws {
        let client = PresenceStub()
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        try await until { client.sentHeartbeats == 1 && store.presence(of: "me") == .active }
        // 30 秒後の定期の送信が、認証を待つ（回線の復帰で送り始める）。
        client.holdAuth = true
        clock = at(30)
        store.connectionChanged(online: false)
        store.connectionChanged(online: true)
        try await until { client.heartbeats.count == 2 }
        // 認証を 10 秒待って 40 秒に送り、失敗した。
        clock = at(40)
        client.heartbeatError = URLError(.networkConnectionLost)
        client.holdAuth = false
        try await until { client.sentHeartbeats == 2 && store.presence(of: "me") == nil }
        client.heartbeatError = nil
        // 65 秒（送信を始めた 30 秒からは 30 秒を過ぎたが、送った 40 秒からは 30 秒前）に送り直しを試しても送らない。
        clock = at(65)
        store.connectionChanged(online: false)
        store.connectionChanged(online: true)
        try await Task.sleep(for: .milliseconds(200))
        #expect(client.heartbeats.count == 2)
    }

    @Test("送信中に「アクティブに変更」を保存し、保存の後に実際に送れた送信で即時送信を済ませたら、その応答をランプに出す")
    func sendAfterSaveSatisfiesSetActive() async throws {
        let client = PresenceStub()
        client.manualAway = true
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        store.receive(OwnProfile(status: .empty, rev: 1, presence: .away, manualAway: true), from: store.beginProfileRead())
        store.sceneChanged(active: true)
        try await until { client.sentHeartbeats == 1 }
        // 30 秒後の定期の送信が、認証を待つ（回線の復帰で送り始める）。
        client.holdAuth = true
        clock = at(30)
        store.connectionChanged(online: false)
        store.connectionChanged(online: true)
        try await until { client.heartbeats.count == 2 }
        // 期限内の操作（送信を再開しない）の後、認証を待つ間に「アクティブに変更」を保存した。
        // 保存の応答の実効の在席は away（まだ送れていない）。
        clock = at(31)
        store.recordActivity()
        clock = at(35)
        client.profilePresence = .away
        let change = Task { await store.setManualAway(false) }
        try await until { !client.patches.isEmpty }
        try await Task.sleep(for: .milliseconds(50))
        #expect(store.presence(of: "me") != .active)
        // 認証の待ちが終わり、保存の後に定期の送信を送れた。その成功で即時送信を済ませ、応答をランプに出す。
        clock = at(37)
        client.heartbeatSentAt = at(37)
        client.holdAuth = false
        #expect(await change.value == .saved)
        try await Task.sleep(for: .milliseconds(200))
        #expect(client.sentHeartbeats == 2)
        #expect(store.presence(of: "me") == .active)
        // 送る残り秒数は、送る直前に最後の操作（35 秒）から数え直す（送信を始めた 30 秒の時点の 3570 ではない）。
        #expect(client.heartbeats[1] == 3598)
    }

    @Test("最初の取得が、送った後の heartbeat と違う手動の設定を示したら、その heartbeat の応答で戻さない（前の値がなくても）")
    func firstReadDropsEarlierHeartbeat() async throws {
        let client = PresenceStub()
        client.holdHeartbeat = true
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 }
        // heartbeat を送った後に、別の端末が手動の離席にした。最初の取得がそれを示す。
        store.receive(OwnProfile(status: .empty, rev: 2, presence: .away, manualAway: true), from: store.beginProfileRead())
        client.releasedHeartbeats = 1
        try await Task.sleep(for: .milliseconds(200))
        #expect(store.own.manualAway == true)
        #expect(store.presence(of: "me") == .away)
    }

    @Test("認証を待ってから送った heartbeat は、送信を始めた時刻ではなく、実際に送った時刻から 90 秒の期限を数える")
    func leaseCountsFromActualSend() async throws {
        let client = PresenceStub()
        client.holdHeartbeat = true
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 }
        // アクセストークンの更新を 80 秒待ってから要求を送り、その 20 秒後に応答が届いた。
        client.heartbeatSentAt = at(80)
        clock = at(100)
        client.releasedHeartbeats = 1
        try await until { store.presence(of: "me") == .active }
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

    @Test("「アクティブに変更」を期限の前に頼んだら、送信中の要求を待つ間に期限が切れても、続けて送る")
    func forcedWaitSendsAfterLapse() async throws {
        let client = PresenceStub()
        client.holdHeartbeat = true
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        // 保存は本人のプロフィールを読んだ後にだけ送る（版を返さない旧 API の応答として読む）。
        store.receive(OwnProfile(status: .empty), from: store.beginProfileRead())
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 }
        // 期限内の操作（送信を再開しない）。「アクティブに変更」は、送信中の要求の後に送る予約になる。
        clock = at(1)
        store.recordActivity()
        clock = at(35)
        let change = Task { await store.setManualAway(false) }
        try await until { !client.patches.isEmpty }
        try await Task.sleep(for: .milliseconds(50))
        // 0 秒の送信の応答が、送信から 90 秒を過ぎて届く。「アクティブに変更」は期限の前に頼んだので、続けて送る。
        clock = at(130)
        client.releasedHeartbeats = 2
        #expect(await change.value == .saved)
        #expect(client.heartbeats.count == 2)
        #expect(store.presence(of: "me") == .active)
    }

    @Test("送信を止めた後に届いた本人のプロフィールでは、自動判定のアクティブを表示しない")
    func haltedIgnoresProfilePresence() async throws {
        let client = PresenceStub()
        client.heartbeatError = ZooError.invalidResponse
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        let read = store.beginProfileRead()
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 }
        try await Task.sleep(for: .milliseconds(50))
        clock = at(120)
        store.connectionChanged(online: false)
        store.connectionChanged(online: true)
        #expect(client.heartbeats.count == 1)
        store.receive(OwnProfile(status: .empty, presence: .active), from: read)
        #expect(store.own.profileKnown)
        #expect(store.presence(of: "me") == nil)
        // 手動の離席は、送信を止めていても表示する。
        store.receive(OwnProfile(status: .empty, presence: .away, manualAway: true), from: store.beginProfileRead())
        #expect(store.presence(of: "me") == .away)
    }

    @Test("本人の設定の保存は表示している設定の版を base_rev に送り、409 ならサーバーの今の値と版を表示する（#1295 の契約）")
    func savesWithBaseRev() async throws {
        let client = PresenceStub()
        client.rev = 5
        client.manualAway = true
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        var saved: [OwnProfile] = []
        var conflicts: [OwnProfile] = []
        store.onProfileSaved = { saved.append($0) }
        store.onProfileConflict = { conflicts.append($0) }
        // 画面は版 3 で読んだ設定（手動の離席・通知はオン）を表示している。
        store.receive(OwnProfile(status: .empty, rev: 3, manualAway: true), from: store.beginProfileRead())
        #expect(store.settingsRev == 3)

        // ほかの端末の変更（版 5）を知らないまま保存すると、上書きせずにサーバーの値と版を表示する。
        let paused = await store.pauseNotifications(.hour1)
        #expect(paused == .conflict)
        #expect(client.patches.last?["base_rev"] == .number(3))
        #expect(client.rev == 5)
        #expect(conflicts.map(\.rev) == [5])
        #expect(store.own.manualAway == true)
        #expect(store.own.dndUntil == nil)
        #expect(store.settingsRev == 5)
        #expect(saved.isEmpty)

        // 409 で表示した設定の版から保存し直すと保存できる。
        let away = await store.setManualAway(true)
        #expect(away == .saved)
        #expect(client.patches.last?["base_rev"] == .number(5))
        #expect(saved.map(\.rev) == [6])
        #expect(store.settingsRev == 6)

        // 版が分からない（#1295 より前の、版を返さない旧 API）ときは base_rev を送らない。
        store.receive(OwnProfile(status: .empty, manualAway: true), from: store.beginProfileRead())
        #expect(store.settingsRev == nil)
        let resumed = await store.pauseNotifications(nil)
        #expect(resumed == .saved)
        #expect(client.patches.last?["base_rev"] == nil)
    }

    @Test("ステータスの保存の応答などで届いた新しい版のプロフィールは、表示する設定と版をそろえ、古い版は使わない")
    func adoptAlignsSettingsRev() async throws {
        let client = PresenceStub()
        client.rev = 6
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        store.receive(OwnProfile(status: .empty, rev: 4), from: store.beginProfileRead())
        let pausedUntil = Date.now.addingTimeInterval(3600)
        store.adopt(OwnProfile(status: .empty, rev: 6, dndUntil: pausedUntil))
        #expect(store.settingsRev == 6)
        #expect(store.own.dndUntil == pausedUntil)
        // 遅れて届いた古い版は使わない。
        store.adopt(OwnProfile(status: .empty, rev: 5))
        store.receive(OwnProfile(status: .empty, rev: 5), from: store.beginProfileRead())
        #expect(store.settingsRev == 6)
        #expect(store.own.dndUntil == pausedUntil)
        let resumed = await store.pauseNotifications(nil)
        #expect(resumed == .saved)
        #expect(client.patches.last?["base_rev"] == .number(6))
    }

    @Test("遅れて届いた保存の応答と 409 は、表示している設定より古い版なら表示と版を戻さない")
    func lateSaveResponseKeepsNewerSettings() async throws {
        let client = PresenceStub()
        client.rev = 4
        let store = PresenceStore(client: client, userID: "me")
        defer { store.shutdown() }
        var saved: [Int64?] = []
        store.onProfileSaved = { saved.append($0.rev) }
        store.receive(OwnProfile(status: .empty, rev: 4), from: store.beginProfileRead())

        // この端末の一時停止が版 5 で確定したが、応答が遅れる。
        client.holdResponse = true
        let pausedUntil = Date.now.addingTimeInterval(3600)
        let pausing = Task { await store.pauseNotifications(until: pausedUntil) }
        while client.rev < 5 { try await Task.sleep(for: .milliseconds(5)) }
        // その間にほかの端末が再開し（版 6）、ステータスの保存の 409 でその版を受け取って表示した。
        store.adopt(OwnProfile(status: .empty, rev: 6))
        #expect(store.own.dndUntil == nil)
        client.holdResponse = false
        let paused = await pausing.value
        #expect(paused == .saved)
        #expect(saved == [5])
        // 版 5 の応答で、一時停止と版 5 の表示に戻さない。
        #expect(store.own.dndUntil == nil)
        #expect(store.settingsRev == 6)

        // 409 の応答も同じ。版 6 から送った保存が版 7 の 409 になる前に、版 8 を表示していたら戻さない。
        client.rev = 7
        client.holdResponse = true
        let resuming = Task { await store.setManualAway(true) }
        while client.patches.count < 2 { try await Task.sleep(for: .milliseconds(5)) }
        store.adopt(OwnProfile(status: .empty, rev: 8, presence: .away, manualAway: true))
        client.holdResponse = false
        let away = await resuming.value
        #expect(away == .conflict)
        #expect(client.patches.last?["base_rev"] == .number(6))
        // 版 7 の 409（手動の離席なし・一時停止中）で、版 8 の表示（手動の離席・通知オン）に戻さない。
        #expect(store.settingsRev == 8)
        #expect(store.own.manualAway == true)
        #expect(store.own.dndUntil == nil)

        // 表示している版から保存し直すと、新しい版の応答を表示に使う。
        client.rev = 8
        let resumed = await store.pauseNotifications(nil)
        #expect(resumed == .saved)
        #expect(store.settingsRev == 9)
        #expect(store.own.dndUntil == nil)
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

    @Test("ロックを解いて前面の zoo へ戻っただけなら操作に数えず、無操作 60 分の後は次の操作まで送らない")
    func unlockReturnIsNotActivity() async throws {
        let client = PresenceStub()
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        try await until { store.own.presence == .active }
        // zoo を前面にしたままロックした。無操作 60 分を過ぎてからロックを解き、zoo へ戻った。
        store.sceneChanged(active: false, background: true)
        clock = at(4000)
        store.deviceUnlocked()
        clock = at(4001)
        store.sceneChanged(active: true)
        try await Task.sleep(for: .milliseconds(200))
        #expect(client.heartbeats.count == 1)
        #expect(store.presence(of: "me") == nil)
        // その後の操作で送る。
        store.recordActivity()
        try await until { client.heartbeats.count == 2 }
        // ロックを解いた後、しばらくしてからほかのアプリから zoo へ切り替えたのは、開いた操作に数える。
        store.sceneChanged(active: false, background: true)
        clock = at(8000)
        store.deviceUnlocked()
        clock = at(8010)
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 3 }
    }

    @Test("ロックを解いた直後でも、通知を押して開いたのは操作に数える（前面化の前後どちらに届いても）")
    func notificationTapAfterUnlockIsActivity() async throws {
        let client = PresenceStub()
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        try await until { store.own.presence == .active }
        // 無操作 60 分を過ぎてから、ロック画面の通知を押した。前面へ来た後に通知の操作が届く。
        store.sceneChanged(active: false, background: true)
        clock = at(4000)
        store.deviceUnlocked()
        clock = at(4001)
        store.sceneChanged(active: true)
        try await Task.sleep(for: .milliseconds(100))
        #expect(client.heartbeats.count == 1)
        store.explicitlyOpened()
        try await until { client.heartbeats.count == 2 && store.own.presence == .active }
        // 無操作 60 分の後、前面へ来る前に通知の操作が届いた場合も数え、前面化で重ねて送らない。
        store.sceneChanged(active: false, background: true)
        clock = at(9000)
        store.deviceUnlocked()
        store.explicitlyOpened()
        clock = at(9001)
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 3 }
        try await Task.sleep(for: .milliseconds(100))
        #expect(client.heartbeats.count == 3)
    }

    @Test("切断前に照会が失敗して待ちを延ばしていても、回線が戻ったら直ちに読み直す")
    func reconnectAfterFailedQuery() async throws {
        let client = PresenceStub()
        client.presences = ["a": .active]
        client.queryError = ZooError.invalidResponse
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        store.sceneChanged(active: true)
        store.retain("a", channelID: nil)
        try await until { client.queries.count == 1 }
        try await Task.sleep(for: .milliseconds(100))
        #expect(store.presence(of: "a") == nil)
        // 失敗で次の照会は 60 秒後。その間に回線が切れて戻る（前回から 5 秒は過ぎている）。
        client.queryError = nil
        clock = at(10)
        store.connectionChanged(online: false)
        store.connectionChanged(online: true)
        try await until { store.presence(of: "a") == .active }
        #expect(client.queries.count == 2)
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
        // 回線が戻ったら、前回の照会から 5 秒の間隔を守って読み直す。
        store.connectionChanged(online: true)
        try await until(seconds: 8) { store.presence(of: "a") == .active }
        #expect(client.queries.count == 2)
    }

    @Test("回線の切断後に届いた heartbeat の応答では本人のランプを戻さず、「アクティブに変更」の予約で戻った後の期限を飛ばさない")
    func offlineDropsHeartbeat() async throws {
        let client = PresenceStub()
        client.holdHeartbeat = true
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        // 保存は本人のプロフィールを読んだ後にだけ送る（版を返さない旧 API の応答として読む）。
        store.receive(OwnProfile(status: .empty), from: store.beginProfileRead())
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 }
        client.releasedHeartbeats = 1
        try await until { store.presence(of: "me") == .active }
        // 次の送信中に「アクティブに変更」を予約し、その後に回線が切れる。
        clock = at(30)
        store.connectionChanged(online: false)
        store.connectionChanged(online: true)
        try await until { client.heartbeats.count == 2 }
        clock = at(35)
        let change = Task { await store.setManualAway(false) }
        try await until { !client.patches.isEmpty }
        try await Task.sleep(for: .milliseconds(50))
        store.connectionChanged(online: false)
        #expect(await change.value == .savedWithoutReport)
        #expect(store.presence(of: "me") == nil)
        // 切断前の送信の応答が届いても使わない。
        client.releasedHeartbeats = 2
        try await Task.sleep(for: .milliseconds(200))
        #expect(store.presence(of: "me") == nil)
        // 最後の成功（0 秒）から 90 秒を過ぎて回線が戻っても、予約で送らない。
        clock = at(130)
        store.connectionChanged(online: true)
        try await Task.sleep(for: .milliseconds(200))
        #expect(client.heartbeats.count == 2)
        #expect(store.presence(of: "me") == nil)
        // 次の操作で送り直す。
        client.releasedHeartbeats = 3
        store.recordActivity()
        try await until { client.heartbeats.count == 3 && store.presence(of: "me") == .active }
    }

    @Test("「アクティブに変更」の保存の応答が回線の切断後に届いても、即時送信を予約せず、回線が戻ったら通常の間隔を待つ")
    func savedAfterOfflineDoesNotForce() async throws {
        let client = PresenceStub()
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        // 保存は本人のプロフィールを読んだ後にだけ送る（版を返さない旧 API の応答として読む）。
        store.receive(OwnProfile(status: .empty), from: store.beginProfileRead())
        store.sceneChanged(active: true)
        try await until { store.presence(of: "me") == .active }
        #expect(await store.setManualAway(true) == .saved)
        clock = at(10)
        client.holdPatch = true
        let change = Task { await store.setManualAway(false) }
        try await until { client.patches.count == 2 }
        store.connectionChanged(online: false)
        client.holdPatch = false
        #expect(await change.value == .savedWithoutReport)
        // 前回の送信（0 秒）から 30 秒たつ前に回線が戻っても、予約で送らない。
        clock = at(15)
        store.connectionChanged(online: true)
        try await Task.sleep(for: .milliseconds(200))
        #expect(client.heartbeats.count == 1)
    }

    @Test("「アクティブに変更」は押した時刻を操作とし、保存を待つ間に期限が切れて切断後に応答が届いたら、回線が戻っても送らない")
    func pressTimeCountsAsOperation() async throws {
        let client = PresenceStub()
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        // 保存は本人のプロフィールを読んだ後にだけ送る（版を返さない旧 API の応答として読む）。
        store.receive(OwnProfile(status: .empty), from: store.beginProfileRead())
        store.sceneChanged(active: true)
        try await until { store.presence(of: "me") == .active }
        // 最後の成功（0 秒）から 80 秒で押し、保存を待つ間に回線が切れ、92 秒に応答が届く。
        clock = at(80)
        client.holdPatch = true
        let change = Task { await store.setManualAway(false) }
        try await until { !client.patches.isEmpty }
        clock = at(85)
        store.connectionChanged(online: false)
        clock = at(92)
        client.holdPatch = false
        #expect(await change.value == .savedWithoutReport)
        // 押した 80 秒の操作は期限内のもの。応答の 92 秒を操作に数えないので、回線が戻っても送らない。
        clock = at(93)
        store.connectionChanged(online: true)
        try await Task.sleep(for: .milliseconds(200))
        #expect(client.heartbeats.count == 1)
        // 次の操作で送り直す。
        store.recordActivity()
        try await until { client.heartbeats.count == 2 }
    }

    @Test("「アクティブに変更」の保存を待つ間に期限が切れたら、回線があっても応答の後に送らない")
    func pressBeforeLapseDoesNotForce() async throws {
        let client = PresenceStub()
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        // 保存は本人のプロフィールを読んだ後にだけ送る（版を返さない旧 API の応答として読む）。
        store.receive(OwnProfile(status: .empty), from: store.beginProfileRead())
        store.sceneChanged(active: true)
        try await until { store.presence(of: "me") == .active }
        clock = at(80)
        client.holdPatch = true
        let change = Task { await store.setManualAway(false) }
        try await until { !client.patches.isEmpty }
        clock = at(92)
        client.holdPatch = false
        #expect(await change.value == .savedWithoutReport)
        #expect(client.heartbeats.count == 1)
    }

    @Test("#1295 の契約では在席・通知の保存も版を進めるので、2 台が同じ版の表示から保存すると、後の保存が 409 になる")
    func presenceSavesConflict() async throws {
        let client = PresenceStub()
        client.rev = 4
        let phone = PresenceStore(client: client, userID: "me")
        let tablet = PresenceStore(client: client, userID: "me")
        defer { phone.shutdown(); tablet.shutdown() }
        // 2 台とも版 4 で読んだ設定（通知はオン）を表示している。
        phone.receive(OwnProfile(status: .empty, rev: 4), from: phone.beginProfileRead())
        tablet.receive(OwnProfile(status: .empty, rev: 4), from: tablet.beginProfileRead())
        let first = await phone.pauseNotifications(.hour1)
        #expect(first == .saved)
        #expect(client.rev == 5)
        // もう 1 台の古い表示からの保存は、先の保存を上書きせず、今の値（停止中）を表示する。
        let second = await tablet.pauseNotifications(.minutes30)
        #expect(second == .conflict)
        #expect(tablet.own.dndUntil == phone.own.dndUntil)
        #expect(tablet.settingsRev == 5)
        // 版を進めない API（#1295 の初期の版）では、在席・通知の保存同士は競合にならない。
        client.bumpsRev = false
        let third = await phone.pauseNotifications(nil)
        let fourth = await tablet.pauseNotifications(.hour1)
        #expect(third == .saved && fourth == .saved)
        #expect(client.rev == 5)
    }

    @Test("「アクティブに変更」の保存を待つ間に送信が期限で止まったら、保存の応答の後も送らない")
    func haltedBeforeSaveResponse() async throws {
        let client = PresenceStub()
        client.holdHeartbeat = true
        var clock = at(0)
        let store = PresenceStore(client: client, userID: "me", now: { clock })
        defer { store.shutdown() }
        // 保存は本人のプロフィールを読んだ後にだけ送る（版を返さない旧 API の応答として読む）。
        store.receive(OwnProfile(status: .empty), from: store.beginProfileRead())
        store.sceneChanged(active: true)
        try await until { client.heartbeats.count == 1 }
        // 80 秒に押し、保存を待つ間の 91 秒に 0 秒の送信の応答が届いて、期限で送信が止まる。
        clock = at(80)
        client.holdPatch = true
        let change = Task { await store.setManualAway(false) }
        try await until { !client.patches.isEmpty }
        clock = at(91)
        client.releasedHeartbeats = 1
        try await Task.sleep(for: .milliseconds(200))
        // 92 秒に保存の応答が届いても、80 秒の操作を数え直して送らない。
        clock = at(92)
        client.holdPatch = false
        #expect(await change.value == .savedWithoutReport)
        try await Task.sleep(for: .milliseconds(200))
        #expect(client.heartbeats.count == 1)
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
    @Test("heartbeat は残り秒数を送って effective_presence を読み（ない旧サーバーでは nil）、照会はゲスト用のチャンネルを添え、知らない値は不明として読む")
    func requests() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let heartbeats = Mutex(0)
        harness.stub { request in
            let body = try JSONDecoder().decode([String: JSONValue].self, from: StubProtocol.body(request))
            #expect(request.httpMethod == "POST")
            // 遅い応答で次の送信・照会を長く止めない。
            #expect(request.timeoutInterval == 15)
            switch request.url?.path {
            case "/api/presence/heartbeat":
                #expect(body == ["remaining_seconds": .number(3540)])
                let count = heartbeats.withLock { count in
                    count += 1
                    return count
                }
                if count == 1 {
                    return (200, [:], Data(#"{"presence":"active","effective_presence":"away"}"#.utf8))
                }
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
        // 応答には、認証を待った後に要求を送った時刻を添える（端末の 90 秒の期限をそこから数える）。
        let before = Date()
        var first = try await harness.client.sendHeartbeat(remainingSeconds: 3540)
        #expect(try #require(first.sentAt) >= before)
        first.sentAt = nil
        #expect(first == HeartbeatReply(presence: .active, effectivePresence: .away))
        var second = try await harness.client.sendHeartbeat(remainingSeconds: 3540)
        second.sentAt = nil
        #expect(second == HeartbeatReply(presence: .active))
        let result = try await harness.client.queryPresence([PresenceTarget(userID: "a", channelID: "c1"), PresenceTarget(userID: "b", channelID: nil)])
        #expect(result == ["a": .away])
    }

    @Test("本人の設定の保存は base_rev を送り、409 の profile_conflict はサーバーの今の本人のプロフィールとして投げる")
    func patchConflict() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        harness.stub { request in
            let body = try JSONDecoder().decode([String: JSONValue].self, from: StubProtocol.body(request))
            #expect(request.httpMethod == "PATCH")
            #expect(request.url?.path == "/api/users/me/profile")
            #expect(request.timeoutInterval == 15)
            if body["base_rev"] == .number(7) {
                return (200, [:], Data(#"{"id":"me","status_text":"","status_emoji":"","presence":"away","presence_override":"away","dnd_until":null,"profile_rev":8}"#.utf8))
            }
            return (409, [:], Data(#"{"error":"profile_conflict","profile":{"id":"me","status_text":"昼休み","status_emoji":"🍱","presence":"active","presence_override":"auto","dnd_until":null,"profile_rev":7}}"#.utf8))
        }
        let saved = try await harness.client.updateOwnPresence(["presence": .string("away"), "base_rev": .number(7)])
        #expect(saved.rev == 8 && saved.manualAway)
        do {
            _ = try await harness.client.updateOwnPresence(["presence": .string("away"), "base_rev": .number(6)])
            Issue.record("409 を投げる")
        } catch let conflict as ProfileConflict {
            #expect(conflict.profile.rev == 7)
            #expect(!conflict.profile.manualAway)
            #expect(conflict.profile.status == UserStatus(emoji: "🍱", text: "昼休み", expiresAt: nil))
        }
    }

    @Test("認証の待ちを含め、期限までに終わらない要求は、処理が取り消しに応じなくても期限で失敗にする")
    func deadlineIncludesWaiting() async throws {
        @MainActor final class Held { var continuation: CheckedContinuation<Void, Never>? }
        let held = Held()
        let started = ContinuousClock.now
        do {
            _ = try await RequestDeadline.run(.milliseconds(100)) { @MainActor in
                // 取り消しに応じない待ち（共有のトークン更新を待つ間など）。
                await withCheckedContinuation { held.continuation = $0 }
                return 1
            }
            Issue.record("期限で失敗する")
        } catch let error as URLError {
            #expect(error.code == .timedOut)
        }
        #expect(ContinuousClock.now - started < .seconds(5))
        held.continuation?.resume()
        let quick = try await RequestDeadline.run(.seconds(5)) { 2 }
        #expect(quick == 2)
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
