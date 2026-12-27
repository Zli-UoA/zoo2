import Foundation
import Testing
import ZooCore

@MainActor
@Suite("セッションと外部からの操作")
struct AccountTests {
    private final class Device: LogoutDevice {
        var count: Int?
        var finishCount = 0
        var fail = false
        var beforeFinish: (() -> Void)?

        func prepareLogout() async -> Int? { count }
        func cancelLogout() {}
        func finishLogout() async throws {
            finishCount += 1
            beforeFinish?()
            if fail { throw ZooError.invalidResponse }
        }
    }

    private final class Host: AccountHost {
        var device = Device()
        var logoutDevice: (any LogoutDevice)? { device }
        var cleared = 0
        var connections = 0
        func discardAccountNotifications() {}
        func clearCredentials() { cleared += 1 }
        func connect(interactive: Bool) async { connections += 1 }
    }

    @Test("認証の中止後に遅れた接続を開始せず、復元の中止では認証情報を消さない")
    func cancel() async throws {
        let host = Host()
        let account = AccountStore(host: host)
        let initial = try #require(account.send(action: .login))
        #expect(account.send(action: .login) == nil)
        account.send(action: .cancelLogin)
        let restore = try #require(account.send(action: .restore))
        await initial.value
        await restore.value
        #expect(host.connections == 1 && !account.state.connecting)
        let second = try #require(account.send(action: .restore))
        account.send(action: .cancelLogin)
        await second.value
        #expect(host.cleared == 1 && host.connections == 1)
    }

    @Test("鍵の確認を待つ間に切り替わったセッションを消さない", arguments: [true, false])
    func switchSession(beforeConfirm: Bool) async {
        let host = Host()
        let account = AccountStore(host: host)
        let original = host.device
        account.installed(userID: "A")
        await account.send(action: .beginLogout)?.value
        #expect(account.state.logoutPrompt != nil)
        let switchUser = {
            host.device = Device()
            account.installed(userID: "B")
        }
        if beforeConfirm { switchUser() }
        else { original.beforeFinish = switchUser }
        await account.send(action: .confirmLogout)?.value
        #expect(account.state.userID == "B" && host.cleared == 0)
        #expect(host.device.finishCount == 0 && account.state.logoutPrompt == nil)
    }

    @Test("鍵の削除を再試行でき、成功するまで認証情報が残る")
    func retryCleanup() async {
        let host = Host()
        host.device.count = 0
        host.device.fail = true
        let account = AccountStore(host: host)
        account.installed(userID: "A")
        await account.send(action: .beginLogout)?.value
        #expect(account.state.error != nil && account.state.userID == "A")
        host.device.fail = false
        await account.send(action: .beginLogout)?.value
        #expect(host.cleared == 1 && account.state.userID == nil)
        #expect(host.device.finishCount == 2)
    }

    @Test("別人宛ての通知で遷移せず、切替後に届いた応答を無視する")
    func push() async throws {
        let delivery = PushDelivery()
        let user = UUID().uuidString
        let target = try #require(PushDestination(payload: ["user_id": user, "channel_id": UUID().uuidString]))
        let discarded = await delivery.consume(target, userID: "other") { _ in
            Issue.record("他人宛ての通知で会話を開いた")
            return true
        }
        #expect(discarded)
        let consumed = await delivery.consume(target, userID: user.lowercased()) { _ in
            delivery.cancel()
            return true
        }
        #expect(!consumed)
    }

    @Test("古いWatch操作と重複操作を実行しない")
    func watch() async {
        let control = WatchControls()
        let session = UUID(), call = UUID()
        let stale = await control.perform(requestSession: UUID(), requestCall: call, session: session, call: call) {
            Issue.record("別のセッションの着信に応答した")
        }
        #expect(stale != nil)
        let success = await control.perform(requestSession: session, requestCall: call, session: session, call: call) {
            let duplicate = await control.perform(requestSession: session, requestCall: call, session: session, call: call) {
                Issue.record("通話操作を二重に実行した")
            }
            #expect(duplicate != nil)
        }
        #expect(success == nil)
    }
}
