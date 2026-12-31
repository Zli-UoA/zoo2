import Foundation
import Observation

@MainActor @Observable
public final class EncryptionDevices<Service: EncryptionService> {
    public enum Action { case refresh, rename(String, String), remove(String) }

    public private(set) var devices: [Service.Device] = []
    public private(set) var loading = true
    public private(set) var error: String?
    private var generation = 0

    public init() {}

    public func send(action: Action, service: Service) async {
        switch action {
        case .refresh: break
        case .rename(let id, let draft):
            let name = draft.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !name.isEmpty, name.count <= 100 else {
                error = "名前は 1〜100 文字にしてください。"
                return
            }
            guard devices.contains(where: { $0.id == id }) else { return }
            do {
                try await service.renameDevice(id, to: name)
                // 再取得が失敗しても、保存できた名前は一覧に残す。
                devices = devices.map { $0.id == id ? service.renamed($0, to: name) : $0 }
            } catch {
                self.error = "名前を変更できませんでした。"
                return
            }
        case .remove(let id):
            guard let current = service.currentDeviceID, id.lowercased() != current.lowercased(),
                  devices.contains(where: { $0.id == id }) else { return }
            do {
                try await service.removeDevice(id)
                devices.removeAll { $0.id == id }
            } catch {
                self.error = "端末を削除できませんでした。"
                return
            }
        }
        generation += 1
        let request = generation
        do {
            let loaded = try await service.ownDevices()
            guard request == generation else { return }
            devices = loaded
            error = nil
        } catch {
            guard request == generation else { return }
            self.error = "端末の一覧を読み込めませんでした。"
        }
        loading = false
    }
}

@MainActor @Observable
public final class EncryptionReset<Service: EncryptionService> {
    public enum Phase {
        case warning, devices, key(Service.Reset), running, done, failed(String)
    }
    public enum Action {
        case checkDevices(understood: Bool, sessionsRevoked: Bool)
        case prepare(checked: Bool, removing: Set<String>)
        case save(confirmed: Bool), restart
    }

    public private(set) var phase = Phase.warning
    public private(set) var devices: [Service.Device] = []
    public private(set) var devicesError = false
    public private(set) var busy = false

    public init() {}

    public func send(action: Action, service: Service) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        switch (action, phase) {
        case (.checkDevices(let understood, let revoked), .warning), (.checkDevices(let understood, let revoked), .devices):
            guard understood, revoked else { return }
            do {
                devices = try await service.ownDevices()
                devicesError = false
            } catch { devicesError = true }
            phase = .devices
        case (.prepare(let checked, let selected), .devices):
            let current = service.currentDeviceID?.lowercased()
            let others = devices.map(\.id).filter { $0.lowercased() != current }
            guard checked, !devicesError, selected.isSubset(of: others), selected.isEmpty || current != nil else { return }
            do {
                for id in selected {
                    try await service.removeDevice(id)
                    devices.removeAll { $0.id == id }
                }
            } catch {
                phase = .failed("端末を削除できませんでした。通信を確かめて、もう一度試してください。")
                return
            }
            do { phase = .key(try await service.beginReset()) }
            catch { phase = .failed("新しいリカバリーキーを準備できませんでした。通信を確かめて、もう一度試してください。") }
        case (.save(let confirmed), .key(let reset)):
            guard confirmed else { return }
            phase = .running
            do {
                try await service.completeReset(reset)
                phase = .done
            } catch {
                if service.isConflict(error) {
                    service.refreshStatus()
                    phase = .failed("別の端末が先にリセットしました。画面を閉じて、状態を確かめてください。")
                } else { phase = .failed("本人確認ができなかったか、通信に失敗しました。もう一度試してください。") }
            }
        case (.restart, .failed):
            devices = []
            devicesError = false
            phase = .warning
        default: return
        }
    }
}
