import Foundation
import Observation

/// 鍵の確認結果は非同期に届く。競合の通知は優先し、利用者が解錠し直した後には古い結果を適用しない。
@Observable @MainActor
public final class EncryptionAccess {
    public enum LockReason: String, Sendable { case new, resume, mismatch }
    public enum Status: Equatable, Sendable {
        case starting, notSetUp, locked(LockReason), unlocked
    }
    public struct Request {
        fileprivate let refresh: Int
        fileprivate let unlock: Int
    }

    public private(set) var status = Status.starting
    public private(set) var error: String?
    @ObservationIgnored private var refreshGeneration = 0
    @ObservationIgnored public private(set) var unlockGeneration = 0
    @ObservationIgnored private var secretsChanged = false

    public init() {}

    public func beginRefresh() -> Request {
        refreshGeneration += 1
        return Request(refresh: refreshGeneration, unlock: unlockGeneration)
    }

    @discardableResult
    public func loaded(_ value: Status, request: Request) -> Bool {
        guard request.unlock == unlockGeneration else { return false }
        if value != .unlocked {
            secretsChanged = true
            status = value
        }
        guard request.refresh == refreshGeneration, !(secretsChanged && value == .unlocked) else { return false }
        status = value
        error = nil
        return true
    }

    public func failed(_ message: String, changed: Bool, request: Request) {
        guard request.unlock == unlockGeneration else { return }
        if request.refresh == refreshGeneration { error = message }
        if changed {
            lock()
            error = "暗号化の鍵が別の端末で更新されました。解錠し直してください。"
        }
    }

    public func lock() {
        secretsChanged = true
        status = .locked(.mismatch)
    }

    public func unlocked() {
        unlockGeneration += 1
        secretsChanged = false
        status = .unlocked
        error = nil
    }
}

/// ハンドル・解錠手段は端末のサービスだけが解釈する。操作の記録や照会には含めない。
@MainActor
public protocol EncryptionService: AnyObject {
    associatedtype Setup
    associatedtype Reset
    associatedtype Method
    associatedtype Device: Identifiable<String>
    var status: EncryptionAccess.Status { get }
    var currentDeviceID: String? { get }
    func refreshStatus()
    func beginSetup() throws -> Setup
    func addSetupPasskey(_ start: Setup, label: String?) async throws
    func completeSetup(_ start: Setup) async throws
    func beginReset() async throws -> Reset
    func completeReset(_ reset: Reset) async throws
    func unlock(_ method: Method) async throws
    func ownDevices() async throws -> [Device]
    func renameDevice(_ id: String, to name: String) async throws
    func removeDevice(_ id: String) async throws
    func renamed(_ device: Device, to name: String) -> Device
    func isConflict(_ error: Error) -> Bool
    func describeAccessError(_ error: Error) -> String
}

@MainActor @Observable
public final class EncryptionSetup<Service: EncryptionService> {
    public enum Phase {
        case intro, recovery(Service.Setup, passkey: Bool)
    }
    public enum Action {
        case prepare(passkey: Bool, label: String?)
        case save(confirmed: Bool)
        case unlock(Service.Method)
    }

    public private(set) var phase = Phase.intro
    public private(set) var busy = false
    public private(set) var error: String?

    public init() {}

    public func send(action: Action, service: Service) async {
        guard !busy else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            switch action {
            case .prepare(let passkey, let label):
                guard service.status == .notSetUp, case .intro = phase else { return }
                let handle = try service.beginSetup()
                if passkey { try await service.addSetupPasskey(handle, label: label) }
                phase = .recovery(handle, passkey: passkey)
            case .save(let confirmed):
                guard confirmed, case .recovery(let handle, _) = phase, service.status == .notSetUp else { return }
                try await service.completeSetup(handle)
                phase = .intro
            case .unlock(let method):
                guard case .locked = service.status else { return }
                try await service.unlock(method)
                phase = .intro
            }
        } catch {
            self.error = service.describeAccessError(error)
            if service.isConflict(error) {
                phase = .intro
                service.refreshStatus()
            }
        }
    }
}
