import Foundation
import Observation

public enum VerificationTrust: String, Encodable, Sendable {
    case verified, trustedOnFirstUse, needsReverification, unavailable
}

@MainActor
public protocol VerificationService {
    func state(of userID: String) async throws -> VerificationTrust
    func request(userID: String) async throws -> String
    func masterKeyFingerprint(of userID: String) async throws -> String
    func reverify(_ userID: String, expectedFingerprint: String) async throws
    func needsUnlock(_ error: Error) -> Bool
    func accept(_ id: String) async
    func confirmQrScanned(_ id: String) async
    func confirm(_ id: String) async
    func startSas(_ id: String) async
    func mismatch(_ id: String) async
    func cancel(_ id: String) async
    func dismiss(_ id: String) async
    func retrySave(_ id: String)
    func scanQr(_ id: String, bytes: Data) async -> Bool
}

@MainActor @Observable
public final class VerificationDirectory {
    public private(set) var states: [String: VerificationTrust] = [:]
    public private(set) var failures: Set<String> = []
    public private(set) var error: String?
    private var stateRequests: [String: UUID] = [:]

    public init() {}

    public func refresh(_ id: String, service: any VerificationService) async {
        let requestID = UUID()
        stateRequests[id] = requestID
        states[id] = nil
        failures.remove(id)
        do {
            let state = try await service.state(of: id)
            guard !Task.isCancelled, stateRequests[id] == requestID else { return }
            states[id] = state
        } catch {
            guard !Task.isCancelled, stateRequests[id] == requestID else { return }
            failures.insert(id)
        }
    }

    public func request(_ id: String, service: any VerificationService) async -> String? {
        error = nil
        do { return try await service.request(userID: id) }
        catch {
            self.error = service.needsUnlock(error)
                ? "この端末は解錠していないため、検証できません。設定の「暗号化」で解錠してください。"
                : "検証の要求を送れませんでした。"
            return nil
        }
    }
}

@MainActor @Observable
public final class VerificationFingerprint {
    public private(set) var fingerprint: String?
    public private(set) var error: String?
    public private(set) var busy = false
    private var userID: String?

    public init() {}

    public func load(_ id: String, service: any VerificationService) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        userID = id
        fingerprint = nil
        do {
            fingerprint = try await service.masterKeyFingerprint(of: id)
            error = nil
        } catch {
            self.error = "相手の鍵を取得できませんでした。通信を確認して再取得してください。"
        }
    }

    /// 再取得で指紋が変わり得るため、承認の対象は必ず確認画面に出した値に限定する。
    public func accept(_ id: String, confirmed: Bool, service: any VerificationService) async -> Bool {
        guard !busy, confirmed, userID == id, let fingerprint else { return false }
        busy = true
        defer { busy = false }
        do {
            try await service.reverify(id, expectedFingerprint: fingerprint)
            return true
        } catch ZooError.invalidResponse {
            error = "確認の画面に出した鍵から、相手の鍵が変わりました。もう一度、確かめてください。"
            self.fingerprint = nil
        } catch {
            self.error = "受け入れを保存できませんでした。本人確認ができなかったか、通信に失敗しました。"
        }
        return false
    }
}

/// 相手との通信・鍵の検証は端末側に委ね、表示中の段階に対応する操作だけを渡す。
@MainActor @Observable
public final class EncryptionVerification {
    public enum Phase: String, Encodable {
        case requested, incoming, chooseMethod, qrScanned, qrConfirm, exchanging, compare, confirmed, done, cancelled
    }
    public enum Action {
        case accept, cancel, startSas, confirm, mismatch, confirmQR, startScan, stopScan, scan(Data), cameraUnavailable
        case retrySave, dismiss
    }

    public private(set) var scanning = false
    public private(set) var scanNotice: String?
    public private(set) var cameraUnavailable = false
    private var checking = false

    public init() {}

    public func canSend(action: Action, phase: Phase) -> Bool {
        guard !checking else { return false }
        let choosing = phase == .requested || phase == .chooseMethod
        switch action {
        case .accept: return phase == .incoming
        case .cancel: return phase != .done && phase != .cancelled && phase != .compare
        case .confirm, .mismatch: return phase == .compare
        case .confirmQR: return phase == .qrConfirm
        case .retrySave: return phase == .done
        case .dismiss: return phase == .done || phase == .cancelled
        case .startSas: return choosing
        case .startScan: return choosing && !scanning
        case .stopScan, .cameraUnavailable: return choosing && scanning
        case .scan: return choosing && scanning && !cameraUnavailable
        }
    }

    public func send(action: Action, id: String, phase: Phase, service: any VerificationService) async {
        guard canSend(action: action, phase: phase) else { return }
        checking = true
        defer { checking = false }
        switch action {
        case .accept: await service.accept(id)
        case .cancel:
            scanning = false
            await service.cancel(id)
        case .confirm: await service.confirm(id)
        case .mismatch: await service.mismatch(id)
        case .confirmQR: await service.confirmQrScanned(id)
        case .retrySave: service.retrySave(id)
        case .dismiss: await service.dismiss(id)
        case .startScan:
            scanning = true
            cameraUnavailable = false
        case .cameraUnavailable: cameraUnavailable = true
        case .stopScan:
            scanning = false
            scanNotice = nil
        case .startSas:
            scanning = false
            await service.startSas(id)
        case .scan(let bytes):
            if await service.scanQr(id, bytes: bytes) {
                scanning = false
                scanNotice = nil
            } else { scanNotice = "今の検証の QR ではありません。相手の画面の QR を読み取ってください。" }
        }
    }
}
