import Foundation
import ZooCore

/// 固定データには鍵や認証トークンを持たせない。端末が返す成功・失敗と状態変化だけを再現する。
@MainActor
private final class PreviewEncryption: EncryptionService, KeySlotService, RevocationService, VerificationService {
    struct Row: Identifiable, Encodable {
        let id: String
        let name: String
    }
    enum Method: String, Decodable { case passkey, recovery }
    struct Marker {}
    let access = EncryptionAccess()
    var status: EncryptionAccess.Status { access.status }
    let currentDeviceID: String? = "phone"
    var devices = [Row(id: "phone", name: "iPhone"), Row(id: "tablet", name: "iPad")]
    var rows: [Row] = []
    var phase: EncryptionVerification.Phase?
    private var sequence = 0
    private var setupPasskey = false
    private var scope: EncryptionScope?
    private var isVerified = false

    init() { access.loaded(.notSetUp, request: access.beginRefresh()) }

    func refreshStatus() { access.loaded(status, request: access.beginRefresh()) }
    func beginSetup() throws -> Marker { setupPasskey = false; return Marker() }
    func addSetupPasskey(_ start: Marker, label: String?) async throws { setupPasskey = true }
    func completeSetup(_ start: Marker) async throws {
        rows = [Row(id: "recovery", name: "リカバリーキー")]
        if setupPasskey { appendPasskey(nil) }
        access.unlocked()
    }
    func beginReset() async throws -> Marker { Marker() }
    func completeReset(_ reset: Marker) async throws {
        rows = [Row(id: "recovery", name: "リカバリーキー")]
        access.unlocked()
    }
    func unlock(_ method: Method) async throws {
        try validate(method)
        access.unlocked()
    }
    func ownDevices() async throws -> [Row] { devices }
    func renameDevice(_ id: String, to name: String) async throws {
        devices = devices.map { $0.id == id ? renamed($0, to: name) : $0 }
    }
    func removeDevice(_ id: String) async throws { devices.removeAll { $0.id == id } }
    func renamed(_ device: Row, to name: String) -> Row { Row(id: device.id, name: name) }
    func isConflict(_ error: Error) -> Bool { false }
    func describeAccessError(_ error: Error) -> String { describe(error) }

    func load() async throws {}
    private func validate(_ method: Method) throws {
        guard rows.contains(where: { $0.id.hasPrefix(method.rawValue) }) else { throw ZooError.invalidResponse }
    }
    private func appendPasskey(_ label: String?) {
        sequence += 1
        rows.append(Row(id: "passkey-\(sequence)", name: label ?? "パスキー"))
    }
    func addPasskey(_ method: Method, label: String?) async throws {
        try validate(method)
        appendPasskey(label)
    }
    func prepareRecovery(_ method: Method) async throws -> Marker { try validate(method); return Marker() }
    func saveRecovery(_ prepared: Marker) async throws {
        rows.removeAll { $0.id == "recovery" }
        rows.append(Row(id: "recovery", name: "新しいリカバリーキー"))
    }
    func remove(_ slot: Row) async throws { rows.removeAll { $0.id == slot.id } }
    func describe(_ error: Error) -> String { "この解錠方法は登録されていません。" }

    func saved() throws -> EncryptionScope? { scope }
    func prepare(method: Method, resume: Bool, scope: EncryptionScope, deleting: [String]) async throws -> Bool {
        try validate(method)
        if !resume {
            self.scope = scope
            devices.removeAll { deleting.contains($0.id) }
        }
        return self.scope == .full
    }
    func newRecoveryKey() throws -> String { "" }
    func execute(progress: @escaping @MainActor (String) -> Void) async throws -> EncryptionScope {
        guard let scope else { throw ZooError.invalidResponse }
        if scope == .full { rows = [Row(id: "recovery", name: "新しいリカバリーキー")] }
        self.scope = nil
        return scope
    }
    func abandon() throws { scope = nil }
    func needsRestart(_ error: Error) -> Bool { false }

    func state(of userID: String) async throws -> VerificationTrust {
        isVerified ? .verified : .trustedOnFirstUse
    }
    func request(userID: String) async throws -> String { phase = .requested; return "preview" }
    func masterKeyFingerprint(of userID: String) async throws -> String { "確認用" }
    func reverify(_ userID: String, expectedFingerprint: String) async throws { isVerified = true }
    func needsUnlock(_ error: Error) -> Bool { false }
    func accept(_ id: String) async { phase = .chooseMethod }
    func confirmQrScanned(_ id: String) async { await confirm(id) }
    func confirm(_ id: String) async { phase = .done; isVerified = true }
    func startSas(_ id: String) async { phase = .compare }
    func mismatch(_ id: String) async { phase = .cancelled }
    func cancel(_ id: String) async { phase = .cancelled }
    func dismiss(_ id: String) async { phase = nil }
    func retrySave(_ id: String) { isVerified = true }
    func scanQr(_ id: String, bytes: Data) async -> Bool {
        guard !bytes.isEmpty else { return false }
        phase = .done
        isVerified = true
        return true
    }
}

@MainActor
final class EncryptionHarness {
    private let service = PreviewEncryption()
    var isReady: Bool { service.status == .unlocked }
    private let setup = EncryptionSetup<PreviewEncryption>()
    private var reset = EncryptionReset<PreviewEncryption>()
    private var devices = EncryptionDevices<PreviewEncryption>()
    private var slots = EncryptionKeySlots<PreviewEncryption>()
    private var revocation = EncryptionRevocation<PreviewEncryption>()
    private var directory = VerificationDirectory()
    private enum Sheet {
        case verification(EncryptionVerification)
        case reverification(VerificationFingerprint)
    }
    private var sheet: Sheet?

    private struct State: Encodable {
        var status: String
        var step: String?
        var error: String?
        var devices: [PreviewEncryption.Row]?
        var slots: [PreviewEncryption.Row]?
        var verification: EncryptionVerification.Phase?
        var scanning: Bool?
        var verified: VerificationTrust?
        var fingerprintLoaded: Bool?
    }
    private struct Prepare: Decodable { let passkey: Bool }
    private struct Confirm: Decodable { let confirmed: Bool }
    private struct Rename: Decodable { let deviceID: String; let name: String }
    private struct Device: Decodable { let deviceID: String }
    private struct Slot: Decodable { let slotID: String }
    private struct Method: Decodable { let method: PreviewEncryption.Method }
    private struct Reset: Decodable { let understood: Bool; let sessionsRevoked: Bool }
    private struct Remove: Decodable { let checked: Bool; let removing: Set<String> }
    private struct Revoke: Decodable { let scope: EncryptionScope; let removing: Set<String>; let sessionsRevoked: Bool }

    func node(_ base: Node) -> Node {
        var state: State
        var actions: [Operation]
        switch service.status {
        case .starting:
            state = State(status: "starting")
            actions = []
        case .notSetUp:
            state = State(status: "notSetUp", error: setup.error)
            switch setup.phase {
            case .intro:
                actions = [Operation("prepareEncryption", ["passkey": "boolean"]) { (input: Prepare) in
                    await self.setup.send(action: .prepare(passkey: input.passkey, label: nil), service: self.service)
                }]
            case .recovery:
                state.step = "recovery"
                actions = [Operation("saveEncryption", ["confirmed": "boolean"]) { (input: Confirm) in
                    await self.setup.send(action: .save(confirmed: input.confirmed), service: self.service)
                }]
            }
        case .locked:
            state = State(status: "locked", error: setup.error)
            actions = [Operation("unlockEncryption", ["method": "passkey|recovery"]) { (input: Method) in
                await self.setup.send(action: .unlock(input.method), service: self.service)
            }]
            actions += resetOperations(&state)
        case .unlocked:
            state = State(status: "unlocked", error: devices.error ?? slots.error ?? directory.error,
                          devices: devices.devices, slots: service.rows, verified: directory.states["sakura"])
            actions = deviceOperations()
            actions += slotOperations(&state)
            actions += revocationOperations(&state)
            actions += verificationOperations()
        }
        return base.adding(state: ["encryption": state], actions: actions)
    }

    private func resetOperations(_ state: inout State) -> [Operation] {
        switch reset.phase {
        case .warning:
            return [Operation("checkResetDevices", ["understood": "boolean", "sessionsRevoked": "boolean"]) { (input: Reset) in
                await self.reset.send(action: .checkDevices(understood: input.understood, sessionsRevoked: input.sessionsRevoked),
                                      service: self.service)
            }]
        case .devices:
            state.step = "resetDevices"
            state.devices = reset.devices
            return [Operation("prepareReset", ["checked": "boolean", "removing": "[string]"]) { (input: Remove) in
                await self.reset.send(action: .prepare(checked: input.checked, removing: input.removing), service: self.service)
            }]
        case .key:
            state.step = "resetKey"
            return [Operation("saveReset", ["confirmed": "boolean"]) { (input: Confirm) in
                await self.reset.send(action: .save(confirmed: input.confirmed), service: self.service)
            }]
        case .failed(let error):
            state.error = error
            return [Operation("restartReset") { await self.reset.send(action: .restart, service: self.service) }]
        case .running, .done: return []
        }
    }

    private func deviceOperations() -> [Operation] {
        let ids = devices.devices.map(\.id)
        return [
            Operation("encryptionRelocked") {
                self.service.access.lock()
                self.service.phase = nil
                self.reset = EncryptionReset()
                self.devices = EncryptionDevices()
                self.slots = EncryptionKeySlots()
                self.revocation = EncryptionRevocation()
                self.directory = VerificationDirectory()
            },
            Operation("loadDevices") { await self.devices.send(action: .refresh, service: self.service) },
            Operation("renameDevice", ["deviceID": "string", "name": "string"], choices: ["deviceID": ids]) {
                (input: Rename) in
                await self.devices.send(action: .rename(input.deviceID, input.name), service: self.service)
            },
            Operation("removeDevice", ["deviceID": "string"], choices: ["deviceID": ids.filter { $0 != self.service.currentDeviceID }]) {
                (input: Device) in
                await self.devices.send(action: .remove(input.deviceID), service: self.service)
            }
        ]
    }

    private func slotOperations(_ state: inout State) -> [Operation] {
        var actions = [
            Operation("addPasskey") { self.slots.select(.addPasskey) },
            Operation("replaceRecovery") { self.slots.select(.regenerateRecovery) },
            Operation("removeSlot", ["slotID": "string"], choices: ["slotID": service.rows.map(\.id)]) { (input: Slot) in
                await self.slots.send(action: .remove(input.slotID), service: self.service)
            }
        ]
        switch slots.step {
        case .none: break
        case .unlock:
            state.step = "unlockSlot"
            actions.append(Operation("unlockSlot", ["method": "passkey|recovery"]) { (input: Method) in
                await self.slots.send(action: .unlock(input.method, label: nil), service: self.service)
            })
        case .newRecoveryKey:
            state.step = "recovery"
            actions += [
                Operation("saveRecovery") { await self.slots.send(action: .saveRecovery, service: self.service) },
                Operation("cancelRecovery") { self.slots.select(nil) }
            ]
        }
        return actions
    }

    private func revocationOperations(_ state: inout State) -> [Operation] {
        var actions: [Operation] = []
        switch revocation.phase {
        case .intro:
            actions.append(Operation("beginRevocation", ["scope": "device_only|full", "removing": "[string]", "sessionsRevoked": "boolean"]) {
                (input: Revoke) in
                let eligible = Set(self.devices.devices.map(\.id).filter { $0 != self.service.currentDeviceID })
                await self.revocation.send(action: .begin(scope: input.scope, removing: input.removing, eligible: eligible,
                                                           sessionsRevoked: input.sessionsRevoked), service: self.service)
            })
        case .unlock:
            state.step = "unlockRevocation"
            actions.append(Operation("unlockRevocation", ["method": "passkey|recovery"]) { (input: Method) in
                await self.revocation.send(action: .unlock(input.method), service: self.service)
                await self.devices.send(action: .refresh, service: self.service)
            })
        case .newKey:
            state.step = "revocationKey"
            actions.append(Operation("saveRevocation", ["confirmed": "boolean"]) { (input: Confirm) in
                await self.revocation.send(action: .save(confirmed: input.confirmed), service: self.service)
            })
        case .running: break
        case .done: state.step = "revoked"
        case .failed(let error):
            state.error = error
            actions.append(Operation("retryRevocation") { await self.revocation.send(action: .retry, service: self.service) })
        }
        if revocation.phase != .intro {
            actions.append(Operation("abandonRevocation") { await self.revocation.send(action: .abandon, service: self.service) })
        }
        return actions
    }

    private func verificationOperations() -> [Operation] {
        [
            Operation("requestVerification") {
                if await self.directory.request("sakura", service: self.service) != nil {
                    self.sheet = .verification(EncryptionVerification())
                }
            },
            Operation("receiveVerification") {
                self.service.phase = .incoming
                self.sheet = .verification(EncryptionVerification())
            },
            Operation("loadFingerprint") {
                let fingerprint = VerificationFingerprint()
                self.sheet = .reverification(fingerprint)
                await fingerprint.load("sakura", service: self.service)
            }
        ]
    }

    func modal() -> Node? {
        guard let sheet else { return nil }
        // シートを閉じても進行中の要求は残る。終了済みの要求を消す操作とは分ける。
        let close = Operation("closeVerification") { self.sheet = nil }
        var state = State(status: "unlocked", verified: directory.states["sakura"])
        switch sheet {
        case .verification(let model):
            state.verification = service.phase
            state.scanning = model.scanning
            let actions = service.phase.map { verificationActions(model, phase: $0) } ?? []
            return Node("verification", state: ["encryption": state], actions: actions + [close])
        case .reverification(let fingerprint):
            state.error = fingerprint.error
            state.fingerprintLoaded = fingerprint.fingerprint != nil
            return Node("reverification", state: ["encryption": state], actions: [
                close,
                Operation("reverifyUser", ["confirmed": "boolean"]) { (input: Confirm) in
                    if await fingerprint.accept("sakura", confirmed: input.confirmed, service: self.service) {
                        self.sheet = nil
                        await self.directory.refresh("sakura", service: self.service)
                    }
                }
            ])
        }
    }

    private func verificationActions(_ model: EncryptionVerification, phase: EncryptionVerification.Phase) -> [Operation] {
        func operation(_ name: String, _ action: EncryptionVerification.Action) -> Operation {
            Operation(name, enabled: model.canSend(action: action, phase: phase)) {
                await model.send(action: action, id: "preview", phase: phase, service: self.service)
                await self.directory.refresh("sakura", service: self.service)
            }
        }
        return [
            operation("acceptVerification", .accept),
            operation("cancelVerification", .cancel),
            operation("startSas", .startSas),
            operation("confirmSas", .confirm),
            operation("mismatchSas", .mismatch),
            operation("startScan", .startScan),
            operation("scanVerificationQR", .scan(Data([1]))),
            operation("stopScan", .stopScan),
            Operation("verificationQRRead", enabled: model.canSend(action: .startScan, phase: phase)) {
                self.service.phase = .qrConfirm
            },
            operation("confirmVerificationQR", .confirmQR),
            operation("dismissVerification", .dismiss)
        ]
    }
}
