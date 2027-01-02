import Foundation
import Testing
@testable import Zoo

@MainActor
@Suite("タイムゾーン", .timeLimit(.minutes(1)))
struct UserTimeZoneTests {
    /// 2026-12-27T03:00:00Z
    private static let instant = Date(timeIntervalSince1970: 1_798_340_400)
    private static let tokyo = TimeZone(identifier: "Asia/Tokyo")!
    private static let utc = TimeZone(identifier: "UTC")!

    // MARK: - 応答の読み取り

    @Test("本人のプロフィールからタイムゾーンと自動かを読み、返さない旧サーバーでは設定を分からないものとする")
    func decodesOwnTimeZone() throws {
        func decode(_ json: String) throws -> OwnProfile { try JSONDecoder().decode(OwnProfile.self, from: Data(json.utf8)) }
        let saved = try decode(#"{"id":"u1","status_text":"","status_emoji":"","profile_rev":3,"time_zone":"Asia/Tokyo","time_zone_automatic":false}"#)
        #expect(saved.timeZone == OwnTimeZone(name: "Asia/Tokyo", automatic: false))
        // 行がなければ、サーバーは null と true を返す。
        let unset = try decode(#"{"id":"u1","status_text":"","status_emoji":"","time_zone":null,"time_zone_automatic":true}"#)
        #expect(unset.timeZone == OwnTimeZone(name: nil, automatic: true))
        let old = try decode(#"{"id":"u1","status_text":"在宅","status_emoji":"","profile_rev":3}"#)
        #expect(old.timeZone == nil)
        #expect(old.status.text == "在宅")
    }

    @Test("保存は端末の検出なら time_zone だけ、切り替えならモードも一緒に送り、15 秒の期限の通信で送る")
    func sendsTimeZone() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        func answer(expecting body: [String: JSONValue]) {
            harness.stub { request in
                #expect(request.url?.path == "/api/users/me/profile")
                #expect(request.httpMethod == "PATCH")
                #expect(request.timeoutInterval == 15)
                // `base_rev` は送らない（タイムゾーンの保存は版を進めない）。
                let sent = try JSONDecoder().decode([String: JSONValue].self, from: StubProtocol.body(request))
                #expect(sent == body)
                return (200, [:], Data(#"{"id":"u1","status_text":"","status_emoji":"","profile_rev":2,"time_zone":"Asia/Tokyo","time_zone_automatic":true}"#.utf8))
            }
        }
        answer(expecting: ["time_zone": .string("Asia/Tokyo")])
        let saved = try await harness.client.updateTimeZone("Asia/Tokyo", automatic: nil)
        #expect(saved.timeZone == OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        answer(expecting: ["time_zone": .string("America/New_York"), "time_zone_automatic": .bool(false)])
        _ = try await harness.client.updateTimeZone("America/New_York", automatic: false)
    }

    // MARK: - 現地時刻

    @Test("45 分の時差（カトマンズ）は UTC+05:45 で示し、端末が解釈できない名前は識別子だけにする")
    func formatsQuarterHourOffset() throws {
        let kathmandu = try #require(LocalTimeText(now: Self.instant, zone: "Asia/Kathmandu", viewer: Self.utc))
        #expect(kathmandu.offset == "UTC+05:45")
        #expect(kathmandu.time.contains("8:45"))
        #expect(kathmandu.text.hasSuffix("（Asia/Kathmandu、UTC+05:45）"))
        #expect(LocalTimeText.offset(seconds: -12_600) == "UTC-03:30")
        #expect(LocalTimeText(now: Self.instant, zone: "Nowhere/City", viewer: Self.utc) == nil)
    }

    @Test("夏時間の切り替えの前後で、その瞬間の時差を使う")
    func followsDaylightSaving() throws {
        // 2026-03-08 07:00Z にニューヨークは UTC-05:00 から UTC-04:00 へ移る。
        let switchAt = Date(timeIntervalSince1970: 1_772_953_200)
        let viewer = try #require(TimeZone(identifier: "America/New_York"))
        let before = try #require(LocalTimeText(now: switchAt.addingTimeInterval(-60), zone: "America/New_York", viewer: viewer))
        let after = try #require(LocalTimeText(now: switchAt, zone: "America/New_York", viewer: viewer))
        #expect(before.offset == "UTC-05:00")
        #expect(before.time.contains("1:59"))
        #expect(after.offset == "UTC-04:00")
        #expect(after.time.contains("3:00"))
    }

    @Test("日付変更線をはさんで閲覧者と日付が違えば日付も添え、同じ日なら時刻だけにする")
    func addsDateAcrossDateLine() throws {
        // キリバスのライン諸島（UTC+14）は 12 月 27 日 17:00、パゴパゴ（UTC-11）は 12 月 26 日 16:00。
        let pagoPago = try #require(TimeZone(identifier: "Pacific/Pago_Pago"))
        let kiritimati = try #require(LocalTimeText(now: Self.instant, zone: "Pacific/Kiritimati", viewer: pagoPago))
        #expect(kiritimati.offset == "UTC+14:00")
        #expect(kiritimati.time.contains("27"))
        #expect(kiritimati.time.contains("17:00"))
        let sameDay = try #require(LocalTimeText(now: Self.instant, zone: "Asia/Tokyo", viewer: Self.tokyo))
        #expect(!sameDay.time.contains("27"))
        #expect(sameDay.time.contains("12:00"))
    }

    // MARK: - 端末の検出

    @Test("初めての自動の設定は送って公開を知らせ、その後は端末の値が変わったときだけ送る")
    func sendsOnlyChanges() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: nil, automatic: true))
        let store = harness.store()
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { store.notice != nil }
        #expect(harness.client.sent == [["time_zone": .string("Asia/Tokyo")]])
        #expect(store.setting == OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        #expect(store.notice == UserTimeZoneText.applied("Asia/Tokyo"))
        // 変わらない復帰と変更の通知では送らない。
        store.sceneChanged(active: false)
        store.sceneChanged(active: true)
        store.deviceZoneChanged()
        try await settle()
        #expect(harness.client.sent.count == 1)
        // 端末のタイムゾーンが変わったら送る。2 回目なので公開の案内は出さない。
        store.notice = nil
        harness.device = TimeZone(identifier: "Europe/London")!
        store.deviceZoneChanged()
        try await waitUntil { store.setting?.name == "Europe/London" }
        #expect(harness.client.sent.last == ["time_zone": .string("Europe/London")])
        #expect(store.notice == nil)
    }

    @Test("ほかの端末が後から送った値を、動いていない端末は取り戻さない")
    func keepsAnotherDevicesZone() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        let store = harness.store()
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await settle()
        // 同じ値なので送らず、この端末の値として覚えた。
        #expect(harness.client.sent.isEmpty)
        // ほかの端末がロンドンを送った。この端末は東京のまま動いていないので、送らない。
        store.receiveOtherSave(OwnProfile(status: .empty, timeZone: OwnTimeZone(name: "Europe/London", automatic: true)))
        store.sceneChanged(active: false)
        store.sceneChanged(active: true)
        try await settle()
        #expect(harness.client.sent.isEmpty)
        #expect(store.setting?.name == "Europe/London")
    }

    @Test("手動の間は端末に従わず、自動に戻すと端末の値を直ちに保存する。手動にすると今の値を保ち、選んだ値を保存する")
    func switchesBetweenManualAndAutomatic() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "America/New_York", automatic: false))
        let store = harness.store()
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        store.deviceZoneChanged()
        try await settle()
        #expect(harness.client.sent.isEmpty)
        store.setAutomatic(true)
        try await waitUntil { store.setting?.automatic == true }
        #expect(harness.client.sent == [["time_zone": .string("Asia/Tokyo"), "time_zone_automatic": .bool(true)]])
        #expect(store.setting == OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        // 自動に戻した値はこの端末の検出値なので、続けて送り直さない。
        try await settle()
        #expect(harness.client.sent.count == 1)
        store.setAutomatic(false)
        try await waitUntil { store.setting?.automatic == false }
        store.choose("Asia/Kathmandu")
        try await waitUntil { store.setting?.name == "Asia/Kathmandu" }
        #expect(Array(harness.client.sent.dropFirst()) == [
            ["time_zone": .string("Asia/Tokyo"), "time_zone_automatic": .bool(false)],
            ["time_zone": .string("Asia/Kathmandu"), "time_zone_automatic": .bool(false)],
        ])
        // 手動の値は端末が動いても保つ。
        harness.device = TimeZone(identifier: "Europe/London")!
        store.deviceZoneChanged()
        try await settle()
        #expect(harness.client.sent.count == 3)
        #expect(store.setting == OwnTimeZone(name: "Asia/Kathmandu", automatic: false))
    }

    @Test("前回の検出値はアカウントごとに覚え、別のアカウントの送信で抑えない。サインアウトした後は送らず、失敗も示さない")
    func separatesAccounts() async throws {
        let suite = "zoo.test.time-zone.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let first = ZoneHarness(zone: OwnTimeZone(name: nil, automatic: true), userID: "a", defaults: defaults)
        let firstStore = first.store()
        firstStore.sceneChanged(active: true)
        firstStore.receiveRead(first.profile, from: firstStore.beginRead())
        try await waitUntil { firstStore.setting?.name == "Asia/Tokyo" }
        // 別のアカウントは、同じ端末の値でも自分のアカウントに送る。
        let second = ZoneHarness(zone: OwnTimeZone(name: "Europe/London", automatic: true), userID: "b", defaults: defaults)
        let secondStore = second.store()
        secondStore.sceneChanged(active: true)
        second.client.hold = true
        secondStore.receiveRead(second.profile, from: secondStore.beginRead())
        try await waitUntil { second.client.waiting }
        #expect(second.client.sent == [["time_zone": .string("Asia/Tokyo")]])
        // 応答の前にサインアウトした。失敗の応答でも何も示さず、送り直さない。
        secondStore.shutdown()
        second.client.failures = [URLError(.notConnectedToInternet)]
        second.client.hold = false
        secondStore.sceneChanged(active: true)
        try await settle()
        #expect(second.client.sent.count == 1)
        #expect(secondStore.setting == nil && secondStore.error == nil && secondStore.notice == nil)
        // 最初のアカウントは、覚えた値と同じなので送らない。
        firstStore.sceneChanged(active: false)
        firstStore.sceneChanged(active: true)
        try await settle()
        #expect(first.client.sent.count == 1)
    }

    @Test("送信に失敗したら、間をおいて 1 回だけ送り直す。バックグラウンドの間は送らず、前面に戻ったときに送る")
    func retriesOnceAfterFailure() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Europe/London", automatic: true))
        harness.client.failures = [URLError(.timedOut), URLError(.timedOut)]
        let store = harness.store()
        store.retryDelay = .milliseconds(200)
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.sent.count == 2 }
        // 送り直しにも失敗した。それ以上は時間では送り直さない。失敗は画面に示さない。
        try await Task.sleep(for: .milliseconds(500))
        #expect(harness.client.sent.count == 2)
        #expect(store.error == nil)
        // 次の前面への復帰で送り、また失敗したら 1 回送り直す。バックグラウンドの間は待つ。
        harness.client.failures = [URLError(.timedOut)]
        store.sceneChanged(active: false)
        store.sceneChanged(active: true)
        try await waitUntil { harness.client.sent.count == 3 }
        store.sceneChanged(active: false)
        try await Task.sleep(for: .milliseconds(500))
        #expect(harness.client.sent.count == 3)
        store.sceneChanged(active: true)
        try await waitUntil { store.setting?.name == "Asia/Tokyo" }
        #expect(harness.client.sent.count == 4)
    }

    @Test("送信に失敗して送り直しを待つ間でも、端末のタイムゾーンが別の値に変わったら待たずに送る")
    func sendsNewZoneAfterFailedRetry() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Europe/London", automatic: true))
        harness.client.failures = [URLError(.timedOut), URLError(.timedOut)]
        let store = harness.store()
        store.retryDelay = .seconds(30)
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.sent.count == 1 }
        try await settle()
        // 同じ値は待つ間に送らない。
        store.deviceZoneChanged()
        try await settle()
        #expect(harness.client.sent.count == 1)
        harness.client.failures = []
        harness.device = TimeZone(identifier: "Asia/Kathmandu")!
        store.deviceZoneChanged()
        try await waitUntil { store.setting?.name == "Asia/Kathmandu" }
        #expect(harness.client.sent.last == ["time_zone": .string("Asia/Kathmandu")])
    }

    @Test("設定画面の保存の失敗は文言で示し、自動の送信を待つ間にサインアウトしたら保存を送らず失敗も示さない")
    func settingsSaveFailureAndSignOut() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        harness.client.failures = [URLError(.timedOut)]
        let store = harness.store()
        store.receiveRead(harness.profile, from: store.beginRead())
        var rereads = 0
        store.onSuperseded = { rereads += 1 }
        store.setAutomatic(false)
        try await waitUntil { store.error != nil }
        #expect(store.error == UserTimeZoneText.saveFailed)
        #expect(!store.saving)
        // 応答を失った保存は、確定したかもしれないので読み直す。
        #expect(rereads == 1)
        store.receiveRead(harness.profile, from: store.beginRead())
        // 端末の値が変わって自動の送信が応答を待つ間に、手動へ切り替えてからサインアウトした。
        harness.client.hold = true
        harness.device = TimeZone(identifier: "Europe/London")!
        store.sceneChanged(active: true)
        try await waitUntil { harness.client.waiting }
        store.setAutomatic(false)
        store.shutdown()
        harness.client.hold = false
        try await settle()
        #expect(harness.client.sent.count == 2)
        #expect(store.error == nil && store.setting == nil)
    }

    @Test("サーバーが拒否した名前は、端末の設定が変わるまで送らない。設定画面の保存の失敗は文言で示す")
    func stopsAfterRejection() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Europe/London", automatic: true))
        harness.client.failures = [ZooError.rejected(400, "unknown time zone")]
        let store = harness.store()
        store.retryDelay = .milliseconds(50)
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { !harness.client.sent.isEmpty }
        store.sceneChanged(active: false)
        store.sceneChanged(active: true)
        try await Task.sleep(for: .milliseconds(200))
        #expect(harness.client.sent.count == 1)
        harness.client.failures = [ZooError.rejected(400, "unknown time zone")]
        store.setAutomatic(false)
        try await waitUntil { store.error != nil }
        #expect(store.error == UserTimeZoneText.invalid)
        #expect(store.setting?.automatic == true)
        #expect(!store.saving)
    }

    @Test("自動を切ると、自動の間に示していた端末の値を手動で保存する（ほかの端末が保存した値には切り替えない）")
    func turningOffKeepsShownZone() async throws {
        // アカウントの値はほかの端末が検出したロンドン。この端末はまだ確かめていない（前面に来ていない）。
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Europe/London", automatic: true))
        let store = harness.store()
        store.receiveRead(harness.profile, from: store.beginRead())
        #expect(store.detected == "Asia/Tokyo")
        store.setAutomatic(false)
        try await waitUntil { store.setting?.automatic == false }
        #expect(harness.client.sent == [["time_zone": .string("Asia/Tokyo"), "time_zone_automatic": .bool(false)]])
        #expect(store.setting == OwnTimeZone(name: "Asia/Tokyo", automatic: false))
        #expect(store.error == nil)
    }

    @Test("自動を切るときに端末の値をサーバーが拒否したら（400）、拒否を示して保存済みの値を手動で残す")
    func turningOffWithRejectedDeviceKeepsSavedZone() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Europe/London", automatic: true))
        harness.client.failures = [ZooError.rejected(400, "unknown time zone")]
        let store = harness.store()
        store.receiveRead(harness.profile, from: store.beginRead())
        store.setAutomatic(false)
        try await waitUntil { store.setting?.automatic == false }
        #expect(harness.client.sent == [
            ["time_zone": .string("Asia/Tokyo"), "time_zone_automatic": .bool(false)],
            ["time_zone": .string("Europe/London"), "time_zone_automatic": .bool(false)],
        ])
        #expect(store.setting == OwnTimeZone(name: "Europe/London", automatic: false))
        #expect(store.error == UserTimeZoneText.invalid)
        #expect(!store.saving)
    }

    @Test("送信を待つ間に手動になったら、その後に失敗しても送り直しの待ちを残さず、端末の今の値を前回の検出値とする。ほかの端末が自動に戻しても、端末の値が変わるまで送らない")
    func failureAfterTurningManualLeavesNoRetry() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Europe/London", automatic: true))
        let store = harness.store()
        store.sceneChanged(active: true)
        harness.client.hold = true
        harness.client.failures = [URLError(.timedOut)]
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.waiting }
        // ほかの端末で手動にした。送っている検出はまだ応答していない。
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Europe/London", automatic: false)),
                          from: store.beginRead())
        harness.client.hold = false
        try await waitUntil { !harness.client.waiting }
        try await settle()
        // ほかの端末で自動に戻した。そのゾーンを、この端末の古い検出で上書きしない。
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Europe/London", automatic: true)),
                          from: store.beginRead())
        try await settle()
        #expect(harness.client.sent.count == 1)
        // 端末のゾーンが変わったら送る。
        harness.device = TimeZone(identifier: "Europe/Paris")!
        store.deviceZoneChanged()
        try await waitUntil { harness.client.sent.count == 2 }
        #expect(harness.client.sent.last == ["time_zone": .string("Europe/Paris")])
    }

    @Test("ほかの保存と重なったタイムゾーンの保存の応答のゾーンは使わず、全部の応答の後に読み直す。読み直すまで端末の値と比べない")
    func overlappingSaveAnswerRereads() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Europe/London", automatic: true))
        let store = harness.store()
        var rereads = 0
        store.onSuperseded = { rereads += 1 }
        store.sceneChanged(active: true)
        harness.client.hold = true
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.waiting }
        // 端末の値を送っている間に、ステータスの保存を送った。
        store.saveStarted()
        harness.client.hold = false
        try await waitUntil { !harness.client.waiting }
        try await settle()
        #expect(store.setting == OwnTimeZone(name: "Europe/London", automatic: true))
        #expect(rereads == 0)
        store.saveEnded()
        #expect(rereads == 1)
        #expect(store.awaitingRead)
        // 読み直すまでは、端末の値が変わっても送らない。
        harness.device = TimeZone(identifier: "Asia/Kathmandu")!
        store.deviceZoneChanged()
        try await settle()
        #expect(harness.client.sent.count == 1)
        store.receiveRead(harness.profile, from: store.beginRead())
        #expect(!store.awaitingRead)
        try await waitUntil { harness.client.sent.count == 2 }
        #expect(harness.client.sent.last == ["time_zone": .string("Asia/Kathmandu")])
    }

    @Test("ほかの保存どうしが重なったら、その応答のタイムゾーンは使わず、全部の応答の後に読み直す")
    func overlappingOtherSavesReread() {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        let store = harness.store()
        var rereads = 0
        store.onSuperseded = { rereads += 1 }
        store.receiveRead(harness.profile, from: store.beginRead())
        store.saveStarted()
        store.saveStarted()
        store.receiveOtherSave(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Europe/Berlin", automatic: false)))
        store.saveEnded()
        #expect(rereads == 0)
        store.receiveOtherSave(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Europe/Berlin", automatic: false)))
        store.saveEnded()
        #expect(store.setting == OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        #expect(rereads == 1)
    }

    @Test("読み直しが失敗したら時間をおいて読み直し、待つ間は端末の値と比べない。重ならない保存の応答がゾーンを示したら待ちを終える")
    func failedRereadRetries() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        harness.device = TimeZone(identifier: "Europe/London")!
        let store = harness.store()
        store.retryDelay = .milliseconds(50)
        var rereads = 0
        store.onSuperseded = { rereads += 1 }
        store.receiveRead(harness.profile, from: store.beginRead())
        store.saveStarted()
        store.saveStarted()
        store.saveEnded()
        store.saveEnded()
        #expect(rereads == 1)
        store.sceneChanged(active: true)
        try await settle()
        #expect(harness.client.sent.isEmpty)
        store.readFailed()
        try await waitUntil { rereads == 2 }
        #expect(harness.client.sent.isEmpty)
        // 重ならないほかの保存の応答がゾーンを示した。
        store.receiveOtherSave(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: true)))
        #expect(!store.awaitingRead)
        try await waitUntil { harness.client.sent.count == 1 }
        #expect(harness.client.sent.last == ["time_zone": .string("Europe/London")])
    }

    @Test("ほかの保存の応答を待つ間に取得が応答したら、その保存の応答のゾーンは使わず、全部の応答の後に読み直す")
    func readDuringOtherSaveOverlaps() {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        let store = harness.store()
        var rereads = 0
        store.onSuperseded = { rereads += 1 }
        store.receiveRead(harness.profile, from: store.beginRead())
        store.saveStarted()
        let berlin = OwnTimeZone(name: "Europe/Berlin", automatic: false)
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: berlin), from: store.beginRead())
        #expect(store.awaitingRead)
        // 先に送ったステータスの保存の応答（取得より前に書いたかもしれない）。
        store.receiveOtherSave(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: true)))
        store.saveEnded()
        #expect(store.setting == berlin)
        #expect(rereads == 1)
    }

    @Test("保存の応答を使わずに読み直すとき、その応答の前に読み始めた取得では待ちを終えない")
    func supersededSaveDropsEarlierRead() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        let store = harness.store()
        var rereads = 0
        store.onSuperseded = { rereads += 1 }
        store.receiveRead(harness.profile, from: store.beginRead())
        harness.client.hold = true
        store.setAutomatic(false)
        try await waitUntil { harness.client.waiting }
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Europe/London", automatic: true)),
                          from: store.beginRead())
        let earlier = store.beginRead()
        harness.client.hold = false
        try await waitUntil { rereads == 1 }
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: true)), from: earlier)
        #expect(store.awaitingRead)
        #expect(rereads == 2)
        #expect(store.setting == OwnTimeZone(name: "Europe/London", automatic: true))
    }

    @Test("重なった保存の応答を待ち終える前に届いた取得では、読み直しの待ちを終えない")
    func readBeforeOverlapSettlesKeepsWaiting() {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        let store = harness.store()
        var rereads = 0
        store.onSuperseded = { rereads += 1 }
        store.receiveRead(harness.profile, from: store.beginRead())
        store.saveStarted()
        store.saveStarted()
        store.receiveOtherSave(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: true)))
        store.saveEnded()
        store.receiveRead(harness.profile, from: store.beginRead())
        #expect(store.awaitingRead)
        store.saveEnded()
        #expect(rereads == 1)
        store.receiveRead(harness.profile, from: store.beginRead())
        #expect(!store.awaitingRead)
    }

    @Test("重なった保存が応答のないまま終わったら、それより前に読み始めた取得では読み直しの待ちを終えない")
    func overlapEndedWithoutAnswersDropsEarlierRead() {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        let store = harness.store()
        var rereads = 0
        store.onSuperseded = { rereads += 1 }
        store.receiveRead(harness.profile, from: store.beginRead())
        store.saveStarted()
        store.saveStarted()
        let earlier = store.beginRead()
        // どちらの保存もタイムアウトした（サーバーでは確定したかもしれない）。
        store.saveEnded()
        store.saveEnded()
        #expect(rereads == 1)
        store.receiveRead(harness.profile, from: earlier)
        #expect(store.awaitingRead)
        #expect(rereads == 2)
    }

    @Test("ほかの保存の間に来た送り直しは、保存が終わってから送り直しとして 1 回だけ送る")
    func retryDuringOtherSaveStaysSingle() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        harness.device = TimeZone(identifier: "Europe/London")!
        harness.client.failures = [URLError(.timedOut), URLError(.timedOut)]
        let store = harness.store()
        store.retryDelay = .milliseconds(300)
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.sent.count == 1 && !harness.client.waiting }
        try await Task.sleep(for: .milliseconds(50))
        // 送り直しを待つ間に、ステータスの保存を送った。
        store.saveStarted()
        try await Task.sleep(for: .milliseconds(400))
        #expect(harness.client.sent.count == 1)
        store.saveEnded()
        try await waitUntil { harness.client.sent.count == 2 && !harness.client.waiting }
        // 送り直しも失敗した。失敗ごとに 1 回だけなので、もう送らない。
        try await Task.sleep(for: .milliseconds(500))
        #expect(harness.client.sent.count == 2)
    }

    @Test("読み直しを待つ間に来た送り直しは、読み直しの後に送り直しとして 1 回だけ送る")
    func retryDuringRereadStaysSingle() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        harness.device = TimeZone(identifier: "Europe/London")!
        harness.client.failures = [URLError(.timedOut), URLError(.timedOut)]
        let store = harness.store()
        store.retryDelay = .milliseconds(300)
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.sent.count == 1 && !harness.client.waiting }
        try await Task.sleep(for: .milliseconds(50))
        // 送り直しを待つ間に、重なった保存（応答なし）で読み直しを待つことになった。
        store.saveStarted()
        store.saveStarted()
        store.saveEnded()
        store.saveEnded()
        try await Task.sleep(for: .milliseconds(400))
        #expect(harness.client.sent.count == 1)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.sent.count == 2 && !harness.client.waiting }
        try await Task.sleep(for: .milliseconds(500))
        #expect(harness.client.sent.count == 2)
    }

    @Test("送った後に手動になったら、自動に戻ってから失敗が届いても、送り直しの待ちを残さず、端末の値が変わるまで送らない")
    func failureAfterManualRoundTripLeavesNoRetry() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        harness.device = TimeZone(identifier: "Europe/London")!
        harness.client.failures = [URLError(.timedOut)]
        let store = harness.store()
        store.retryDelay = .seconds(10)
        store.sceneChanged(active: true)
        harness.client.hold = true
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.waiting }
        // 送っている間に、ほかの端末で手動にしてから自動に戻した。
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: false)), from: store.beginRead())
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: true)), from: store.beginRead())
        harness.client.hold = false
        try await waitUntil { !harness.client.waiting }
        try await settle()
        // 重なりの後の読み直し。手動を経た検出は待たず、端末の今の値を前回の検出値とするので送らない。
        store.receiveRead(harness.profile, from: store.beginRead())
        try await settle()
        #expect(harness.client.sent.count == 1)
        harness.device = TimeZone(identifier: "Europe/Paris")!
        store.deviceZoneChanged()
        try await waitUntil { harness.client.sent.count == 2 }
        #expect(harness.client.sent.last == ["time_zone": .string("Europe/Paris")])
    }

    @Test("読んでいる間に保存の応答のゾーンを使ったら、その取得が応答するまで端末の値と比べず、古ければ読み直す")
    func saveAnswerDuringReadSettles() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: false))
        harness.device = TimeZone(identifier: "Europe/London")!
        let store = harness.store()
        var rereads = 0
        store.onSuperseded = { rereads += 1 }
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        let read = store.beginRead()
        harness.client.hold = true
        store.setAutomatic(true)
        try await waitUntil { harness.client.waiting }
        // 保存の間に端末の値が変わった。
        harness.device = TimeZone(identifier: "Europe/Paris")!
        store.deviceZoneChanged()
        harness.client.hold = false
        try await waitUntil { store.setting == OwnTimeZone(name: "Europe/London", automatic: true) }
        try await settle()
        #expect(store.awaitingRead)
        #expect(harness.client.sent.count == 1)
        // 保存より前に読み始めた取得は使わず、読み直す。
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: false)), from: read)
        #expect(rereads == 1)
        #expect(store.setting == OwnTimeZone(name: "Europe/London", automatic: true))
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Europe/London", automatic: true)), from: store.beginRead())
        try await waitUntil { harness.client.sent.count == 2 }
        #expect(harness.client.sent.last == ["time_zone": .string("Europe/Paris")])
    }

    @Test("タイムゾーンを返さない旧サーバーでは、保存が重なっても読み直さず、待ちも残さない")
    func oldServerOverlapDoesNotReread() {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        let store = harness.store()
        var rereads = 0
        store.onSuperseded = { rereads += 1 }
        store.receiveRead(OwnProfile(status: .empty), from: store.beginRead())
        store.saveStarted()
        store.saveStarted()
        store.saveEnded()
        store.saveEnded()
        #expect(rereads == 0)
        #expect(!store.awaitingRead)
    }

    @Test("応答を失った検出の後は、端末の値が前回の検出値に戻っても送る")
    func unsureDetectionResendsReturnedZone() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Europe/London", automatic: true))
        let store = harness.store()
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { store.setting?.name == "Asia/Tokyo" }
        harness.client.failures = [URLError(.timedOut)]
        harness.device = TimeZone(identifier: "Europe/Paris")!
        store.deviceZoneChanged()
        try await waitUntil { harness.client.sent.count == 2 }
        try await settle()
        // 届いたかもしれないパリから、前回の検出値の東京へ戻った。
        harness.device = TimeZone(identifier: "Asia/Tokyo")!
        store.deviceZoneChanged()
        try await waitUntil { harness.client.sent.count == 3 }
        #expect(harness.client.sent.last == ["time_zone": .string("Asia/Tokyo")])
    }

    @Test("応答を失った検出を待つ間に手動になったら、端末の今の値を前回の検出値とし、ほかの端末が自動に戻したゾーンを上書きしない")
    func manualTurnSettlesUnsureDetection() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Europe/London", automatic: true))
        harness.client.failures = [URLError(.timedOut)]
        let store = harness.store()
        store.retryDelay = .seconds(10)
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.sent.count == 1 && !harness.client.waiting }
        try await settle()
        // 応答を失った後に、ほかの端末で手動にし、その後に自動へ戻した。
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Europe/London", automatic: false)), from: store.beginRead())
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Europe/London", automatic: true)), from: store.beginRead())
        try await settle()
        #expect(harness.client.sent.count == 1)
        // 端末のゾーンが変わったら送る。
        harness.device = TimeZone(identifier: "Europe/Paris")!
        store.deviceZoneChanged()
        try await waitUntil { harness.client.sent.count == 2 }
        #expect(harness.client.sent.last == ["time_zone": .string("Europe/Paris")])
    }

    @Test("初回の反映の応答を失ったら案内を保ち、読み直しで反映を確かめたときに 1 回だけ示す。確かめた後は送り直さない")
    func lostFirstAnswerShowsNoticeOnRead() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: nil, automatic: true))
        harness.client.failures = [URLError(.timedOut)]
        let store = harness.store()
        store.retryDelay = .milliseconds(300)
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.sent.count == 1 && !harness.client.waiting }
        try await settle()
        #expect(store.notice == nil)
        // 応答は失ったが、サーバーでは確定していた。
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: true)), from: store.beginRead())
        #expect(store.notice == UserTimeZoneText.applied("Asia/Tokyo"))
        store.notice = nil
        try await Task.sleep(for: .milliseconds(500))
        #expect(harness.client.sent.count == 1)
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: true)), from: store.beginRead())
        #expect(store.notice == nil)
    }

    @Test("初回の反映を送り直す間に読み直しで確かめたら、案内は 1 回だけ示し、送り直しの応答では重ねない")
    func resentFirstZoneShowsNoticeOnce() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: nil, automatic: true))
        harness.client.failures = [URLError(.timedOut)]
        let store = harness.store()
        store.retryDelay = .milliseconds(100)
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.sent.count == 1 && !harness.client.waiting }
        harness.client.hold = true
        try await waitUntil { harness.client.sent.count == 2 && harness.client.waiting }
        // 送り直しの応答を待つ間に、読み直しで反映を確かめた。
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: true)), from: store.beginRead())
        #expect(store.notice == UserTimeZoneText.applied("Asia/Tokyo"))
        store.notice = nil
        harness.client.hold = false
        try await waitUntil { !harness.client.waiting }
        try await settle()
        #expect(store.notice == nil)
    }

    @Test("初回の反映の応答がほかの保存と重なったら、全部の応答の後の読み直しで反映を確かめて案内を示す")
    func overlappingFirstSaveShowsNoticeAfterReread() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: nil, automatic: true))
        let store = harness.store()
        var rereads = 0
        store.onSuperseded = { rereads += 1 }
        store.sceneChanged(active: true)
        harness.client.hold = true
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.waiting }
        // 応答を待つ間にステータスを保存した。
        store.saveStarted()
        harness.client.hold = false
        try await waitUntil { !harness.client.waiting }
        try await settle()
        #expect(store.notice == nil)
        store.saveEnded()
        #expect(rereads == 1)
        store.receiveRead(harness.profile, from: store.beginRead())
        #expect(store.notice == UserTimeZoneText.applied("Asia/Tokyo"))
    }

    @Test("ほかの保存と重なった初回の送信の応答が手動なら、その後の読み直しで自動の同じゾーンを受け取っても案内を示さない")
    func overlappingManualAnswerDropsPendingNotice() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: nil, automatic: true))
        let store = harness.store()
        store.sceneChanged(active: true)
        harness.client.hold = true
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.waiting }
        store.saveStarted()
        // 送っている間に、ほかの端末が東京を手動で選んだ（検出は書かれない）。
        harness.client.zone = OwnTimeZone(name: "Asia/Tokyo", automatic: false)
        harness.client.hold = false
        try await waitUntil { !harness.client.waiting }
        try await settle()
        store.saveEnded()
        // 読み直す前に、ほかの端末が自動へ戻した。
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: true)), from: store.beginRead())
        #expect(store.notice == nil)
    }

    @Test("初回の反映の応答を失った後に手動になったら、反映を確かめても案内を示さない")
    func manualTurnDropsPendingNotice() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: nil, automatic: true))
        harness.client.failures = [URLError(.timedOut)]
        let store = harness.store()
        store.retryDelay = .seconds(10)
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.sent.count == 1 && !harness.client.waiting }
        try await settle()
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: false)), from: store.beginRead())
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: true)), from: store.beginRead())
        #expect(store.notice == nil)
    }

    @Test("本人のプロフィールを読めていない間は読み込み中、失敗なら失敗とし、サーバーに値がない（旧サーバー）のとは分ける")
    func ownReadStateSeparatesFailure() {
        let harness = ZoneHarness(zone: OwnTimeZone(name: nil, automatic: true))
        let store = harness.store()
        #expect(store.readState == .loading)
        _ = store.beginRead()
        store.readFailed()
        #expect(store.readState == .failed)
        // 再試行で読み込み中に戻り、読めたら設定が分かる（未設定でも）。
        let read = store.beginRead()
        #expect(store.readState == .loading)
        store.receiveRead(harness.profile, from: read)
        #expect(store.readState == .known)
        // 読めた後の失敗では、分かっている設定を示し続ける。
        _ = store.beginRead()
        store.readFailed()
        #expect(store.readState == .known)
        let old = ZoneHarness(zone: OwnTimeZone(name: nil, automatic: true)).store()
        old.receiveRead(OwnProfile(status: .empty), from: old.beginRead())
        #expect(old.readState == .unsupported)
    }

    @Test("応答を失った検出を待つ間に、この端末の設定画面で手動にしたら、端末の今の値を前回の検出値とし、ほかの端末が自動に戻したゾーンを上書きしない")
    func manualSaveSettlesUnsureDetection() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Europe/London", automatic: true))
        harness.client.failures = [URLError(.timedOut)]
        let store = harness.store()
        store.retryDelay = .seconds(10)
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.sent.count == 1 && !harness.client.waiting }
        try await settle()
        store.setAutomatic(false)
        try await waitUntil { store.setting?.automatic == false }
        // ほかの端末で自動に戻し、その端末のゾーンを保存した。
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Europe/London", automatic: true)), from: store.beginRead())
        try await settle()
        #expect(harness.client.sent.count == 2)
    }

    @Test("初回の反映を確かめる前に別の値で確定したら、後で同じ値に戻っても初回の案内を示さない")
    func otherZoneDropsPendingNotice() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: nil, automatic: true))
        harness.client.failures = [URLError(.timedOut)]
        let store = harness.store()
        store.retryDelay = .seconds(10)
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.sent.count == 1 && !harness.client.waiting }
        try await settle()
        // ほかの端末のゾーンで確定した。
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Europe/London", automatic: true)), from: store.beginRead())
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: true)), from: store.beginRead())
        #expect(store.notice == nil)
    }

    @Test("手動から自動への保存の応答を失ったら、保存より前に読み始めた取得は使わずに読み直し、確定していれば自動の送信を続ける")
    func lostAutomaticSaveRereads() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: false))
        harness.device = TimeZone(identifier: "Europe/London")!
        let store = harness.store()
        var rereads = 0
        store.onSuperseded = { rereads += 1 }
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        let earlier = store.beginRead()
        harness.client.failures = [URLError(.timedOut)]
        store.setAutomatic(true)
        try await waitUntil { store.error != nil }
        #expect(rereads == 1)
        // サーバーでは確定していた。保存より前に読み始めた取得の手動の値は使わない。
        harness.client.zone = OwnTimeZone(name: "Europe/London", automatic: true)
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: false)), from: earlier)
        #expect(store.setting == OwnTimeZone(name: "Asia/Tokyo", automatic: false))
        store.receiveRead(harness.profile, from: store.beginRead())
        #expect(store.setting == OwnTimeZone(name: "Europe/London", automatic: true))
        // 自動のまま、端末の値が変わったら送る。
        harness.device = TimeZone(identifier: "Europe/Paris")!
        store.deviceZoneChanged()
        try await waitUntil { harness.client.sent.count == 2 }
        #expect(harness.client.sent.last == ["time_zone": .string("Europe/Paris")])
    }

    @Test("自動へ戻すときは、送る前に端末の値を前回の検出値として記録し、応答を失った後の取得が自動を示しても二重に送らない")
    func switchingToAutomaticRecordsBeforeSending() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Europe/Paris", automatic: true))
        harness.device = TimeZone(identifier: "Europe/Paris")!
        let store = harness.store()
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await settle()
        #expect(harness.client.sent.isEmpty)
        // 別の端末で手動にされ、この端末は東京へ移った。
        harness.client.zone = OwnTimeZone(name: "Europe/London", automatic: false)
        store.receiveRead(harness.profile, from: store.beginRead())
        harness.device = TimeZone(identifier: "Asia/Tokyo")!
        // 自動へ戻したが、応答を失った（サーバーでは確定していた）。
        harness.client.failures = [URLError(.timedOut)]
        store.setAutomatic(true)
        try await waitUntil { harness.client.sent.count == 1 && !harness.client.waiting }
        try await settle()
        harness.client.zone = OwnTimeZone(name: "Asia/Tokyo", automatic: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await settle()
        #expect(harness.client.sent.count == 1)
    }

    @Test("前回の検出値から変わった端末のゾーンは、表示中のアカウントの値と同じでも送る。この端末で初めての検出が同じなら覚えるだけ")
    func changedDetectionIsSentEvenIfShown() async throws {
        #expect(TimeZoneDetection.action(detected: "Europe/Paris", last: "Asia/Tokyo", zone: OwnTimeZone(name: "Europe/Paris", automatic: true)) == .send)
        #expect(TimeZoneDetection.action(detected: "Asia/Tokyo", last: nil, zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true)) == .keep)
        #expect(TimeZoneDetection.action(detected: "Asia/Tokyo", last: "Asia/Tokyo", zone: OwnTimeZone(name: "Europe/Paris", automatic: true)) == .skip)
        // 東京で覚えた端末がパリへ移った。表示中の値はパリ（ほかの端末の保存）だが、その後に別の端末が保存したかもしれないので送る。
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        let store = harness.store()
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await settle()
        #expect(harness.client.sent.isEmpty)
        harness.client.zone = OwnTimeZone(name: "Europe/Paris", automatic: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        harness.device = TimeZone(identifier: "Europe/Paris")!
        store.sceneChanged(active: false)
        store.sceneChanged(active: true)
        try await waitUntil { harness.client.sent.count == 1 }
        #expect(harness.client.sent == [["time_zone": .string("Europe/Paris")]])
    }

    @Test("応答を失った検出値を、後の読み直しが自動で示したら反映済みとし、送り直さず、ほかの端末が後で保存したゾーンも上書きしない")
    func readConfirmsUnsureDetection() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Europe/London", automatic: true))
        harness.client.failures = [URLError(.timedOut)]
        let store = harness.store()
        store.retryDelay = .milliseconds(300)
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.sent.count == 1 && !harness.client.waiting }
        // 応答は失ったが、サーバーでは確定していた。
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: true)), from: store.beginRead())
        try await Task.sleep(for: .milliseconds(500))
        #expect(harness.client.sent.count == 1)
        // ほかの端末がロンドンを自動で保存した。この端末の値は変わっていないので送らない。
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Europe/London", automatic: true)), from: store.beginRead())
        try await settle()
        #expect(harness.client.sent.count == 1)
    }

    @Test("応答を失った検出値を、ほかと重ならない保存の応答が自動で示したら反映済みとし、送り直さない")
    func otherSaveAnswerConfirmsUnsureDetection() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Europe/London", automatic: true))
        harness.client.failures = [URLError(.timedOut)]
        let store = harness.store()
        store.retryDelay = .milliseconds(300)
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.sent.count == 1 && !harness.client.waiting }
        // ステータスの保存の応答が、自動の東京を示した（ほかの保存とは重ならない）。
        store.saveStarted()
        store.receiveOtherSave(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: true)))
        store.saveEnded()
        try await Task.sleep(for: .milliseconds(500))
        #expect(harness.client.sent.count == 1)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await settle()
        #expect(harness.client.sent.count == 1)
    }

    @Test("送り直しの間に取得が送っている値の反映を示したら、後の取得が別の端末のゾーンを示しても、その送信が終わるまで確認済みとして保つ")
    func confirmationDuringRetrySurvivesLaterRead() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Europe/London", automatic: true))
        harness.client.failures = [URLError(.timedOut), URLError(.timedOut)]
        let store = harness.store()
        store.retryDelay = .milliseconds(100)
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.sent.count == 1 && !harness.client.waiting }
        harness.client.hold = true
        try await waitUntil { harness.client.sent.count == 2 && harness.client.waiting }
        // 送り直しの間に、東京の反映を示す取得が届き、その後に別の端末が保存したロンドンを示す取得も届いた。
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: true)), from: store.beginRead())
        store.receiveRead(harness.profile, from: store.beginRead())
        // 送り直しの応答も失った。
        harness.client.hold = false
        try await waitUntil { !harness.client.waiting }
        try await settle()
        // 全部の応答の後の読み直しもロンドン。この端末の古い検出で上書きしない。
        store.receiveRead(harness.profile, from: store.beginRead())
        try await Task.sleep(for: .milliseconds(300))
        store.sceneChanged(active: false)
        store.sceneChanged(active: true)
        try await settle()
        #expect(harness.client.sent.count == 2)
    }

    @Test("送る前に読み始めた取得の値では、応答を失った検出値の反映を確かめず、読み直す")
    func earlierReadDoesNotConfirmUnsureDetection() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Europe/London", automatic: true))
        let store = harness.store()
        var rereads = 0
        store.onSuperseded = { rereads += 1 }
        store.retryDelay = .milliseconds(300)
        store.sceneChanged(active: true)
        harness.client.hold = true
        harness.client.failures = [URLError(.timedOut)]
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.waiting }
        let earlier = store.beginRead()
        harness.client.hold = false
        try await waitUntil { !harness.client.waiting }
        try await settle()
        // 送る前に読み始めた取得（値は仮に東京）。保存より前の値かもしれないので使わない。
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: true)), from: earlier)
        #expect(rereads >= 1)
        // 読み直しがロンドンを示したら、時間をおいて送り直す。
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.sent.count == 2 }
        #expect(harness.client.sent.last == ["time_zone": .string("Asia/Tokyo")])
    }

    @Test("送り直しの応答を待つ間に取得が東京を示し、送り直しの応答も失ったら、全部の応答の後の読み直しで反映済みとする")
    func readDuringLostRetryConfirms() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Europe/London", automatic: true))
        harness.client.failures = [URLError(.timedOut), URLError(.timedOut)]
        let store = harness.store()
        var rereads = 0
        store.onSuperseded = { rereads += 1 }
        store.retryDelay = .milliseconds(100)
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.sent.count == 1 && !harness.client.waiting }
        harness.client.hold = true
        try await waitUntil { harness.client.sent.count == 2 && harness.client.waiting }
        let tokyo = OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        store.receiveRead(tokyo, from: store.beginRead())
        harness.client.hold = false
        try await waitUntil { !harness.client.waiting }
        try await settle()
        #expect(rereads >= 1)
        store.receiveRead(tokyo, from: store.beginRead())
        // ほかの端末がロンドンを自動で保存しても、この端末の古い検出で上書きしない。
        store.receiveRead(harness.profile, from: store.beginRead())
        try await settle()
        #expect(harness.client.sent.count == 2)
    }

    @Test("未設定のアカウントで端末の値が拒否されたら送り直さず、手動にすると UTC から選べる")
    func rejectedFirstZone() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: nil, automatic: true))
        harness.client.failures = [ZooError.rejected(400, "unknown time zone")]
        let store = harness.store()
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { !harness.client.sent.isEmpty }
        store.sceneChanged(active: false)
        store.sceneChanged(active: true)
        store.deviceZoneChanged()
        try await settle()
        #expect(harness.client.sent.count == 1)
        // アプリを起動し直しても（同じ保存先で作り直しても）、拒否された値は送らず、手動は UTC から始める。
        store.shutdown()
        let restarted = harness.store()
        restarted.sceneChanged(active: true)
        restarted.receiveRead(harness.profile, from: restarted.beginRead())
        restarted.deviceZoneChanged()
        try await settle()
        #expect(harness.client.sent.count == 1)
        restarted.setAutomatic(false)
        try await waitUntil { restarted.setting?.automatic == false }
        #expect(harness.client.sent.last == ["time_zone": .string("UTC"), "time_zone_automatic": .bool(false)])
    }

    @Test("送信が失敗しても、送っている間に変わった端末の値はすぐに送る（失敗した値は送り直さない）")
    func sendsZoneDetectedDuringFailedSend() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        harness.device = TimeZone(identifier: "Europe/London")!
        let store = harness.store()
        store.sceneChanged(active: true)
        harness.client.hold = true
        harness.client.failures = [ZooError.rejected(400, "unknown time zone")]
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.waiting }
        // 送っている間に端末の値が変わった。送信中なので、まだ送らない。
        harness.device = TimeZone(identifier: "America/New_York")!
        store.deviceZoneChanged()
        harness.client.hold = false
        try await waitUntil { store.setting?.name == "America/New_York" }
        #expect(harness.client.sent == [["time_zone": .string("Europe/London")], ["time_zone": .string("America/New_York")]])
    }

    @Test("設定の保存が失敗して自動のままなら、保存の間に変わった端末の値を送る")
    func sendsZoneDetectedDuringFailedSave() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        let store = harness.store()
        store.sceneChanged(active: true)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await settle()
        harness.client.hold = true
        harness.client.failures = [URLError(.timedOut)]
        store.setAutomatic(false)
        try await waitUntil { harness.client.waiting }
        harness.device = TimeZone(identifier: "Europe/London")!
        store.deviceZoneChanged()
        harness.client.hold = false
        try await waitUntil { store.error != nil }
        // 応答を失った保存の後の読み直しで、自動のままと確かめてから送る。
        try await settle()
        #expect(harness.client.sent.count == 1)
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { store.setting?.name == "Europe/London" }
        #expect(store.setting?.automatic == true)
        #expect(store.error == UserTimeZoneText.saveFailed)
        #expect(harness.client.sent.last == ["time_zone": .string("Europe/London")])
    }

    @Test("知っている版より古い応答と取得からは、タイムゾーンを採らない（同じ版は使う）")
    func ignoresOlderRev() {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        let store = harness.store()
        let manual = OwnTimeZone(name: "Europe/London", automatic: false)
        store.receiveRead(OwnProfile(status: .empty, rev: 5, timeZone: manual), from: store.beginRead())
        // ほかの端末が手動にした版を読んだ後に、それより前の版のステータスの保存の応答と取得が届いた。
        store.receiveOtherSave(OwnProfile(status: .empty, rev: 4, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: true)))
        #expect(store.setting == manual)
        store.receiveRead(OwnProfile(status: .empty, rev: 3, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: true)), from: store.beginRead())
        #expect(store.setting == manual)
        // タイムゾーンだけの保存は版を進めないので、同じ版は使う。
        store.receiveOtherSave(OwnProfile(status: .empty, rev: 5, timeZone: OwnTimeZone(name: "Asia/Kathmandu", automatic: false)))
        #expect(store.setting == OwnTimeZone(name: "Asia/Kathmandu", automatic: false))
    }

    @Test("自動の送信の応答を待つ間に取得でタイムゾーンを受け取ったら、応答のゾーンを使わずに読み直す")
    func supersededSendRereads() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        harness.device = TimeZone(identifier: "Europe/London")!
        let store = harness.store()
        var rereads = 0
        store.onSuperseded = { rereads += 1 }
        store.sceneChanged(active: true)
        harness.client.hold = true
        store.receiveRead(harness.profile, from: store.beginRead())
        try await waitUntil { harness.client.waiting }
        // 待つ間に、別の端末が手動にした値を読んだ。
        let manual = OwnTimeZone(name: "Asia/Kathmandu", automatic: false)
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: manual), from: store.beginRead())
        harness.client.hold = false
        try await waitUntil { rereads == 1 }
        #expect(store.setting == manual)
        #expect(store.notice == nil)
        #expect(harness.client.sent.count == 1)
    }

    @Test("設定の保存の応答を待つ間に取得でタイムゾーンを受け取ったら、応答のゾーンを使わずに読み直す。受け取らなければ使う")
    func supersededSaveRereads() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        let store = harness.store()
        var rereads = 0
        store.onSuperseded = { rereads += 1 }
        store.receiveRead(harness.profile, from: store.beginRead())
        harness.client.hold = true
        store.setAutomatic(false)
        try await waitUntil { harness.client.waiting }
        let other = OwnTimeZone(name: "Europe/London", automatic: true)
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: other), from: store.beginRead())
        harness.client.hold = false
        try await waitUntil { rereads == 1 }
        #expect(store.setting == other)
        #expect(store.error == nil)
        // 待つ間に何も受け取らなかった保存の応答は使う。
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: true)), from: store.beginRead())
        store.setAutomatic(false)
        try await waitUntil { store.setting?.automatic == false }
        #expect(rereads == 1)
    }

    @Test("複数のウィンドウのどれかが前面にある間は、ほかのウィンドウが背面へ移っても閉じても端末の値を送る")
    func keepsCheckingWhileAnyWindowIsActive() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        let store = harness.store()
        store.receiveRead(harness.profile, from: store.beginRead())
        store.sceneChanged(active: true, scene: "a")
        store.sceneChanged(active: true, scene: "b")
        // ウィンドウ b が背面へ移った。a は前面のまま。
        store.sceneChanged(active: false, scene: "b")
        harness.device = TimeZone(identifier: "Europe/London")!
        store.deviceZoneChanged()
        try await waitUntil { store.setting?.name == "Europe/London" }
        // b が閉じても a は前面のまま。
        store.sceneEnded("b")
        harness.device = TimeZone(identifier: "America/New_York")!
        store.deviceZoneChanged()
        try await waitUntil { store.setting?.name == "America/New_York" }
        // 最後の前面のウィンドウ a が閉じたら、送らない。
        store.sceneEnded("a")
        harness.device = TimeZone(identifier: "Asia/Kathmandu")!
        store.deviceZoneChanged()
        try await settle()
        #expect(harness.client.sent.count == 2)
    }

    @Test("待つ間に別の値を受け取って使わなかった保存の応答でも、その後 15 秒はほかの保存の遅れた応答でゾーンを戻さない")
    func supersededSaveStillGuardsOtherSaves() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        let clock = ZoneClock()
        let store = harness.store(now: { clock.now })
        store.receiveRead(harness.profile, from: store.beginRead())
        harness.client.hold = true
        store.setAutomatic(false)
        try await waitUntil { harness.client.waiting }
        // 待つ間に取得が届き、保存の応答は使わない（読み直す）。
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: true)), from: store.beginRead())
        harness.client.hold = false
        try await waitUntil { !harness.client.waiting }
        try await settle()
        // 読み直した手動の値を受け取った後に、保存の前にサーバーが書いた、ほかの保存の遅れた応答が届いた。
        let manual = OwnTimeZone(name: "Asia/Tokyo", automatic: false)
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: manual), from: store.beginRead())
        clock.now += 10
        store.receiveOtherSave(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: true)))
        #expect(store.setting == manual)
    }

    @Test("読んでいる間に保存の応答のタイムゾーンを使ったら、取得のゾーンは使わずに 1 回読み直す")
    func rereadsReadOverlappingSave() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        let store = harness.store()
        var rereads = 0
        store.onSuperseded = { rereads += 1 }
        store.receiveRead(harness.profile, from: store.beginRead())
        // 読み始めた後に、手動に切り替えた保存が応答した。
        let read = store.beginRead()
        store.setAutomatic(false)
        try await waitUntil { store.setting?.automatic == false }
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Europe/London", automatic: true)), from: read)
        #expect(store.setting == OwnTimeZone(name: "Asia/Tokyo", automatic: false))
        #expect(rereads == 1)
        // 読み直した取得は使う。
        store.receiveRead(OwnProfile(status: .empty, rev: 1, timeZone: OwnTimeZone(name: "Europe/London", automatic: false)), from: store.beginRead())
        #expect(store.setting == OwnTimeZone(name: "Europe/London", automatic: false))
        #expect(rereads == 1)
    }

    @Test("タイムゾーンの応答から15秒を過ぎて届いたほかの保存の応答は、タイムゾーンも受け取る")
    func acceptsOtherSaveAfterWindow() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        let clock = ZoneClock()
        let store = harness.store(now: { clock.now })
        store.receiveRead(harness.profile, from: store.beginRead())
        store.setAutomatic(false)
        try await waitUntil { store.setting?.automatic == false }
        clock.now += 14
        store.receiveOtherSave(OwnProfile(status: .empty, rev: 2, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: true)))
        #expect(store.setting == OwnTimeZone(name: "Asia/Tokyo", automatic: false))
        // ほかの端末が後から自動に戻した値は、15秒を過ぎたら受け取る。
        clock.now += 2
        store.receiveOtherSave(OwnProfile(status: .empty, rev: 3, timeZone: OwnTimeZone(name: "Europe/London", automatic: true)))
        #expect(store.setting == OwnTimeZone(name: "Europe/London", automatic: true))
    }

    @Test("タイムゾーンの保存の直後に届いたほかの保存の応答では、保存したタイムゾーンを戻さない")
    func ignoresLateOtherSave() async throws {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        let store = harness.store()
        store.receiveRead(harness.profile, from: store.beginRead())
        store.setAutomatic(false)
        try await waitUntil { store.setting?.automatic == false }
        // 切り替えの前にサーバーが書いたステータスの保存の応答が、後から届いた。
        store.receiveOtherSave(OwnProfile(status: .empty, rev: 2, timeZone: OwnTimeZone(name: "Asia/Tokyo", automatic: true)))
        #expect(store.setting == OwnTimeZone(name: "Asia/Tokyo", automatic: false))
    }

    @Test("保存の応答を受け取った後に、それより前に読み始めた取得が届いても、古い設定に戻さない")
    func ignoresOlderRead() {
        let harness = ZoneHarness(zone: OwnTimeZone(name: "Asia/Tokyo", automatic: true))
        let store = harness.store()
        let read = store.beginRead()
        store.receiveOtherSave(OwnProfile(status: .empty, timeZone: OwnTimeZone(name: "Asia/Kathmandu", automatic: false)))
        store.receiveRead(harness.profile, from: read)
        #expect(store.setting == OwnTimeZone(name: "Asia/Kathmandu", automatic: false))
    }

    // MARK: - メンバー詳細

    @Test("名簿にいる相手のプロフィールを読めなければ、現地時刻の欄に失敗を示し、再読み込みで読み直す")
    func rosterMemberTimeZoneRetry() async throws {
        let client = PreviewChatClient()
        let sakura = "44444444-4444-4444-8444-444444444444"
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        await workspace.refresh()
        try await waitUntil { workspace.people[sakura] != nil }
        let shown = Person(id: sakura, user_name: "sakura", display_name: "さくら")
        client.failingKinds = ["memberProfile"]
        await workspace.loadMemberProfile(shown)
        #expect(workspace.memberTimeZoneLoad(shown) == .failed)
        // 名簿にいるまま、欄の再読み込みで読み直す。
        client.failingKinds = []
        await workspace.loadMemberProfile(shown, retry: true)
        #expect(workspace.memberTimeZoneLoad(shown) == .known("Asia/Tokyo"))
        #expect(client.requests("memberProfile").count == 2)
    }

    @Test("タイムゾーンの保存の応答に、ほかの端末が保存した新しい版の手動の離席があれば、在席にも使う")
    func zoneSaveAnswerCarriesManualAway() async throws {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        await workspace.refresh()
        await workspace.loadOwnProfile()
        #expect(workspace.presence.own.manualAway == false)
        // ほかの端末が手動の離席にした（版が進む）。名簿の同期より先に、タイムゾーンの保存の応答がそれを運んだ。
        client.previewManualAway = true
        client.previewRev += 1
        workspace.timeZone.setAutomatic(false)
        try await waitUntil { workspace.timeZone.setting?.automatic == false }
        #expect(workspace.presence.own.manualAway == true)
        #expect(workspace.presence.settingsRev == client.previewRev)
    }

    @Test("メンバー詳細は、名簿にいる人もタイムゾーンのためにプロフィールを 1 回読み、ステータスは名簿の値を使う。本人は読まずに本人の設定を使う")
    func memberDetailReadsTimeZone() async throws {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        await workspace.refresh()
        let sakura = "44444444-4444-4444-8444-444444444444"
        try await waitUntil { workspace.sharedPerson(sakura) != nil && workspace.peopleSynced }
        let shown = Person(id: sakura, user_name: "sakura", display_name: "さくら")
        // 読むまでは未設定ではなく読み込み中とする。
        #expect(workspace.memberTimeZoneLoad(shown) == .loading)
        #expect(workspace.memberNeedsProfile(shown))
        await workspace.loadMemberProfile(shown)
        #expect(workspace.memberTimeZone(shown) == "Asia/Tokyo")
        #expect(workspace.statusRow(shown).status_text == "昼休み")
        // 開いている間は読み直さない。閉じたら捨て、次に開いたらもう一度読む。
        #expect(!workspace.memberNeedsProfile(shown))
        #expect(client.requests("memberProfile").count == 1)
        workspace.forgetMemberProfile(id: sakura)
        #expect(workspace.memberTimeZoneLoad(shown) == .loading)
        #expect(workspace.memberNeedsProfile(shown))
        // 本人は相手のプロフィールを読まず、本人のプロフィールの設定を使う（名簿にいなくても）。
        #expect(!workspace.memberNeedsProfile(client.currentUser))
        client.listsCurrentUser = false
        try await sync(workspace)
        #expect(!workspace.memberNeedsProfile(client.currentUser))
        await workspace.loadMemberProfile(client.currentUser)
        #expect(client.requests("memberProfile").count == 1)
        await workspace.loadOwnProfile()
        #expect(workspace.memberTimeZone(client.currentUser) == "Asia/Tokyo")
        // 未設定の人は現地時刻を出さない。
        client.previewMemberTimeZones[sakura] = nil
        await workspace.loadMemberProfile(shown)
        #expect(workspace.memberStatusLoad(shown) == .known)
        #expect(workspace.memberTimeZoneLoad(shown) == .known(nil))
    }

    @Test("自分のメンバー詳細は、本人の設定を読めていない間は読み込み中、失敗なら失敗を示し（未設定と区別する）、再読み込みで本人のプロフィールを読み直す")
    func ownDetailSeparatesFailedRead() async throws {
        let client = PreviewChatClient()
        client.failingKinds = ["ownStatus"]
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        await workspace.loadOwnProfile()
        #expect(workspace.memberTimeZoneLoad(client.currentUser) == .failed)
        client.failingKinds = []
        await workspace.loadMemberProfile(client.currentUser, retry: true)
        #expect(workspace.memberTimeZoneLoad(client.currentUser) == .known("Asia/Tokyo"))
        #expect(client.requests("memberProfile").isEmpty)
    }

    // MARK: - 補助

    /// 条件を満たすまで、少しずつ待つ（上限 2 秒）。
    private func waitUntil(_ condition: () -> Bool) async throws {
        for _ in 0..<100 where !condition() { try await Task.sleep(for: .milliseconds(20)) }
        #expect(condition())
    }

    /// 名簿を取り直し、届いた行を反映するまで待つ。
    private func sync(_ workspace: WorkspaceStore) async throws {
        await workspace.refresh()
        try await Task.sleep(for: .milliseconds(300))
    }

    /// 送るべきでない通信が始まっていないことを確かめる前に、進行中の処理を待つ。
    private func settle() async throws { try await Task.sleep(for: .milliseconds(100)) }
}

/// 端末のタイムゾーンと、本人のタイムゾーンを保存するサーバー（外部の境界）。
@MainActor
private final class ZoneHarness {
    let client: ZoneClient
    var device = TimeZone(identifier: "Asia/Tokyo")!
    let userID: String
    let defaults: UserDefaults?
    /// 自分で作った設定の保存先（後片付けする）。
    private let ownSuite: String?

    init(zone: OwnTimeZone, userID: String = "u1", defaults: UserDefaults? = nil) {
        client = ZoneClient(zone: zone)
        self.userID = userID
        if let defaults {
            self.defaults = defaults
            ownSuite = nil
        } else {
            let suite = "zoo.test.time-zone.\(UUID().uuidString)"
            self.defaults = UserDefaults(suiteName: suite)
            ownSuite = suite
        }
    }

    deinit {
        if let ownSuite { UserDefaults().removePersistentDomain(forName: ownSuite) }
    }

    /// サーバーの今の本人のプロフィール。
    var profile: OwnProfile { OwnProfile(status: .empty, rev: 1, timeZone: client.zone) }

    func store(now: @escaping () -> Date = { Date() }) -> TimeZoneStore {
        TimeZoneStore(client: client, server: "https://ui.test.invalid", userID: userID, defaults: defaults,
                      device: { [unowned self] in self.device }, now: now)
    }
}

/// テストで進める時計。
@MainActor
private final class ZoneClock {
    var now = Date(timeIntervalSince1970: 1_800_000_000)
}

@MainActor
private final class ZoneClient: TimeZoneClient {
    var zone: OwnTimeZone
    /// 受けた本文（受けた順）。
    var sent: [[String: JSONValue]] = []
    /// 先頭から順に、次の保存を失敗させる。
    var failures: [any Error] = []
    /// 真の間は応答を返さない。
    var hold = false
    private(set) var waiting = false

    init(zone: OwnTimeZone) { self.zone = zone }

    func updateTimeZone(_ name: String, automatic: Bool?) async throws -> OwnProfile {
        sent.append(Self.timeZoneBody(name, automatic: automatic))
        waiting = true
        while hold { try? await Task.sleep(for: .milliseconds(10)) }
        waiting = false
        if !failures.isEmpty { throw failures.removeFirst() }
        // サーバーと同じく、端末の検出は自動のときだけ反映する。
        if let automatic { zone = OwnTimeZone(name: name, automatic: automatic) } else if zone.automatic { zone.name = name }
        return OwnProfile(status: .empty, rev: 1, timeZone: zone)
    }
}
