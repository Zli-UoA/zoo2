import Foundation
import Observation

@MainActor
public protocol LogoutDevice: AnyObject {
    func prepareLogout() async -> Int?
    func cancelLogout()
    func finishLogout() async throws
}

@MainActor
public protocol AccountHost: AnyObject {
    var logoutDevice: (any LogoutDevice)? { get }
    func discardAccountNotifications()
    func connect(interactive: Bool) async
    func clearCredentials()
}

@MainActor @Observable
public final class AccountStore {
    public struct LogoutPrompt: Equatable, Encodable, Sendable {
        public let unbackedSessions: Int?
    }

    public struct State: Equatable, Encodable, Sendable {
        public fileprivate(set) var userID: String?
        public fileprivate(set) var isStarting = true
        public fileprivate(set) var connecting = false
        public fileprivate(set) var restoring = false
        public fileprivate(set) var waitingForCacheCleanup = false
        public fileprivate(set) var logoutPrompt: LogoutPrompt?
        public fileprivate(set) var error: String?
    }

    public enum Action {
        case login, restore, cancelLogin
        case beginLogout, confirmLogout, cancelLogout
    }

    public private(set) var state = State()
    @ObservationIgnored public private(set) var generation = UUID()
    @ObservationIgnored public private(set) var connection: Task<Void, Never>?
    private weak var host: (any AccountHost)?
    private weak var device: (any LogoutDevice)?
    @ObservationIgnored private var logoutID: UUID?

    public init(host: any AccountHost) { self.host = host }

    public func installed(userID: String) {
        invalidatePrompt()
        state.userID = userID
    }

    public func started() { state.isStarting = false }
    public func waitingForCleanup(_ waiting: Bool) { state.waitingForCacheCleanup = waiting }
    public func report(_ error: String?) { state.error = error }

    @discardableResult
    public func send(action: Action) -> Task<Void, Never>? {
        guard let host else { return nil }
        switch action {
        case .login, .restore:
            let interactive = action == .login
            guard connection == nil, !interactive || state.userID == nil else { return nil }
            if interactive { host.discardAccountNotifications() }
            generation = UUID()
            let epoch = generation
            state.connecting = true
            state.restoring = !interactive
            connection = Task { [weak self, weak host] in
                guard let self, generation == epoch else { return }
                if !Task.isCancelled { await host?.connect(interactive: interactive) }
                guard generation == epoch else { return }
                finishConnection()
            }
            return connection
        case .cancelLogin:
            guard state.connecting else { return nil }
            if state.restoring { cancelConnection() } else { logout() }
        case .beginLogout:
            guard logoutID == nil else { return nil }
            guard let device = host.logoutDevice else { logout(); return nil }
            state.error = nil
            let id = UUID()
            logoutID = id
            self.device = device
            return Task {
                let count = await device.prepareLogout()
                guard current(device, id) else { return }
                if count == 0 { await completeLogout(device, id) }
                else { state.logoutPrompt = LogoutPrompt(unbackedSessions: count) }
            }
        case .confirmLogout:
            guard let device, let id = logoutID, state.logoutPrompt != nil, current(device, id) else { return nil }
            state.logoutPrompt = nil
            return Task { await completeLogout(device, id) }
        case .cancelLogout:
            guard state.logoutPrompt != nil else { return nil }
            if let device, device === host.logoutDevice { device.cancelLogout() }
            invalidatePrompt()
        }
        return nil
    }

    private func current(_ device: any LogoutDevice, _ id: UUID) -> Bool {
        logoutID == id && device === host?.logoutDevice
    }

    private func invalidatePrompt() {
        state.logoutPrompt = nil
        device = nil
        logoutID = nil
    }

    private func completeLogout(_ device: any LogoutDevice, _ id: UUID) async {
        // 端末の削除には認証情報が必要で、確認中に切り替わったアカウントを消してはいけない。
        guard current(device, id) else { return }
        do { try await device.finishLogout() }
        catch {
            guard current(device, id) else { return }
            invalidatePrompt()
            state.error = "暗号化の保存情報を削除できませんでした。もう一度ログアウトしてください。"
            return
        }
        guard current(device, id) else { return }
        logout()
    }

    public func logout() {
        invalidatePrompt()
        cancelConnection()
        state.userID = nil
        host?.clearCredentials()
    }

    private func cancelConnection() {
        generation = UUID()
        connection?.cancel()
        finishConnection()
        state.error = nil
    }

    private func finishConnection() {
        connection = nil
        state.connecting = false
        state.restoring = false
        state.waitingForCacheCleanup = false
    }
}
