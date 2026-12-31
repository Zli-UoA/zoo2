import Foundation
import Testing
@testable import Zoo

@Suite("元旦のおみくじ")
struct OmikujiTests {
    @Test("共有したテストベクタと同じ結果になる")
    func matchesSharedVectors() {
        #expect(Omikuji.hash("00000000-0000-0000-0000-000000000001:2027") == 4117432265)
        #expect(Omikuji.rank(userID: "00000000-0000-0000-0000-000000000001", year: 2027) == .kichi)
        #expect(Omikuji.rank(userID: "alice", year: 2027) == .daikichi)
        #expect(Omikuji.rank(userID: "bob", year: 2027) == .daikyo)
        #expect(Omikuji.rank(userID: "bob", year: 2026) == .suekichi)
    }

    @Test("端末のタイムゾーンのグレゴリオ暦で元日だけ開ける")
    func isOnlyAvailableOnNewYearsDay() throws {
        let utc = try #require(TimeZone(secondsFromGMT: 0))
        let tokyo = try #require(TimeZone(identifier: "Asia/Tokyo"))
        func date(_ year: Int, _ month: Int, _ day: Int, in timeZone: TimeZone, hour: Int = 12) throws -> Date {
            var calendar = Calendar(identifier: .gregorian)
            calendar.timeZone = timeZone
            return try #require(calendar.date(from: DateComponents(year: year, month: month, day: day, hour: hour)))
        }
        #expect(Omikuji.newYear(for: try date(2026, 12, 31, in: utc), timeZone: utc) == nil)
        #expect(Omikuji.newYear(for: try date(2027, 1, 1, in: utc), timeZone: utc) == 2027)
        #expect(Omikuji.newYear(for: try date(2027, 1, 2, in: utc), timeZone: utc) == nil)
        // 同じ瞬間でも、端末のタイムゾーンが違えば元日かどうかが変わる。
        let newYearEveUtc = try date(2026, 12, 31, in: utc, hour: 20)
        #expect(Omikuji.newYear(for: newYearEveUtc, timeZone: utc) == nil)
        #expect(Omikuji.newYear(for: newYearEveUtc, timeZone: tokyo) == 2027)
    }

    @MainActor
    @Test("最初の起動で一度だけ開き、そのあとはボタンから開き直せる")
    func opensOncePerYearAndReopens() throws {
        let suite = "omikuji-tests-" + UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let timeZone = try #require(TimeZone(secondsFromGMT: 9 * 60 * 60))
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        func date(_ year: Int, _ month: Int, _ day: Int) throws -> Date {
            try #require(calendar.date(from: DateComponents(year: year, month: month, day: day, hour: 12)))
        }
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: defaults)
        defer { workspace.shutdown() }
        let newYear = try date(2027, 1, 1)

        workspace.checkOmikuji(now: newYear, timeZone: timeZone)
        guard case .omikuji(let presentation) = workspace.presentedSheet else {
            Issue.record("元日の最初の起動でおみくじが開きません")
            return
        }
        #expect(workspace.omikujiPresented)
        #expect(workspace.omikujiYear == 2027)
        #expect(presentation.year == 2027)
        #expect(presentation.rank == Omikuji.rank(userID: client.currentUser.id, year: 2027))

        workspace.presentedSheet = nil
        #expect(!workspace.omikujiPresented)
        workspace.checkOmikuji(now: newYear, timeZone: timeZone)
        #expect(workspace.presentedSheet == nil)

        // 表示済みの記録がなくても、ヘッダーから開いた時点で記録し、閉じたあとに自動で開き直さない。
        defaults.removeObject(forKey: Omikuji.seenKey(server: client.serverURL, userID: client.currentUser.id))
        workspace.openOmikuji(now: newYear, timeZone: timeZone)
        guard case .omikuji = workspace.presentedSheet else {
            Issue.record("ボタンからおみくじを開き直せません")
            return
        }
        workspace.presentedSheet = nil
        workspace.checkOmikuji(now: newYear, timeZone: timeZone)
        #expect(workspace.presentedSheet == nil)

        // 日付が変わって元日でなくなったら、開いていれば閉じて入口も消す。
        workspace.presentedSheet = .omikuji(
            OmikujiPresentation(year: 2027, rank: Omikuji.rank(userID: client.currentUser.id, year: 2027))
        )
        workspace.checkOmikuji(now: try date(2027, 1, 2), timeZone: timeZone)
        #expect(workspace.presentedSheet == nil)
        #expect(workspace.omikujiYear == nil)
    }
}
