import Foundation
import Observation

@MainActor
public protocol KeySlotService {
    associatedtype Slot: Identifiable<String>
    associatedtype Prepared
    associatedtype Method
    var rows: [Slot] { get }
    func load() async throws
    func addPasskey(_ method: Method, label: String?) async throws
    func prepareRecovery(_ method: Method) async throws -> Prepared
    func saveRecovery(_ prepared: Prepared) async throws
    func remove(_ slot: Slot) async throws
    func describe(_ error: Error) -> String
}

@MainActor @Observable
public final class EncryptionKeySlots<Service: KeySlotService> {
    public enum Purpose { case addPasskey, regenerateRecovery }
    public enum Step { case none, unlock(Purpose), newRecoveryKey(Service.Prepared) }
    public enum Action {
        case reload, unlock(Service.Method, label: String?), saveRecovery, remove(String)
    }

    public private(set) var step = Step.none
    public private(set) var error: String?
    public private(set) var busy = false

    public init() {}

    public func select(_ purpose: Purpose?) {
        guard !busy else { return }
        step = purpose.map(Step.unlock) ?? .none
    }

    public func send(action: Action, service: Service) async {
        guard !busy else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            switch action {
            case .reload: break
            case .unlock(let method, let label):
                guard case .unlock(let purpose) = step else { return }
                switch purpose {
                case .addPasskey:
                    try await service.addPasskey(method, label: label)
                    step = .none
                case .regenerateRecovery:
                    step = .newRecoveryKey(try await service.prepareRecovery(method))
                    return
                }
            case .saveRecovery:
                guard case .newRecoveryKey(let prepared) = step else { return }
                try await service.saveRecovery(prepared)
                step = .none
            case .remove(let id):
                guard let slot = service.rows.first(where: { $0.id == id }) else { return }
                guard service.rows.count > 1 else {
                    error = "最後の 1 つは削除できません。"
                    return
                }
                try await service.remove(slot)
            }
        } catch {
            self.error = service.describe(error)
            return
        }
        do { try await service.load() }
        catch { self.error = "パスキーとリカバリーキーの一覧を取得できませんでした。接続を確認して、再読み込みしてください。" }
    }
}

public enum EncryptionScope: String, CaseIterable, Codable, Sendable {
    case deviceOnly = "device_only"
    case full
}

@MainActor
public protocol RevocationService {
    associatedtype Method
    associatedtype Summary: Equatable
    func saved() throws -> Summary?
    func prepare(method: Method, resume: Bool, scope: EncryptionScope, deleting: [String]) async throws -> Bool
    func newRecoveryKey() throws -> String
    func execute(progress: @escaping @MainActor (String) -> Void) async throws -> Summary
    func abandon() throws
    func needsRestart(_ error: Error) -> Bool
    func describe(_ error: Error) -> String
}

@MainActor @Observable
public final class EncryptionRevocation<Service: RevocationService> {
    public enum Phase: Equatable {
        case intro, unlock, newKey(String), running(String), done(Service.Summary), failed(String)
    }
    public enum Action {
        case load, resume, abandon, retry
        case begin(scope: EncryptionScope, removing: Set<String>, eligible: Set<String>, sessionsRevoked: Bool)
        case unlock(Service.Method), save(confirmed: Bool)
    }

    public private(set) var phase = Phase.intro
    public private(set) var pending: Service.Summary?
    public private(set) var busy = false
    private var resuming = false
    private var scope = EncryptionScope.deviceOnly
    private var selected = Set<String>()

    public init() {}

    public func send(action: Action, service: Service) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            switch (action, phase) {
            case (.load, .intro):
                pending = try service.saved()
                return
            case (.resume, .intro):
                guard pending != nil else { return }
                resuming = true
                phase = .unlock
                return
            case (.retry, .failed):
                resuming = try service.saved() != nil
                // 再開対象を失っていたら、改めて範囲の確認が必要。
                phase = resuming || scope == .full || !selected.isEmpty ? .unlock : .intro
                return
            case (.abandon, _):
                try service.abandon()
                pending = nil
                resuming = false
                scope = .deviceOnly
                selected = []
                phase = .intro
                return
            case (.begin(let scope, let selected, let eligible, let revoked), .intro):
                guard revoked, selected.isSubset(of: eligible), scope == .full || !selected.isEmpty else { return }
                self.scope = scope
                self.selected = selected
                resuming = false
                phase = .unlock
                return
            case (.unlock(let method), .unlock):
                if try await service.prepare(method: method, resume: resuming, scope: scope, deleting: selected.sorted()) {
                    phase = .newKey(try service.newRecoveryKey())
                    return
                }
            case (.save(let confirmed), .newKey):
                guard confirmed else { return }
            default: return
            }
            phase = .running("鍵を作り直して保存しています…")
            let summary = try await service.execute { [weak self] message in self?.phase = .running(message) }
            phase = .done(summary)
        } catch {
            if service.needsRestart(error) {
                try? service.abandon()
                pending = nil
                phase = .failed("SSSS を保存する前に止まっていたため、最初からやり直してください。")
            } else { phase = .failed(service.describe(error)) }
        }
    }
}
