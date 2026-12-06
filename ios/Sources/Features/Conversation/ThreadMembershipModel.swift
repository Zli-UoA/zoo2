import Foundation
import Observation

/// 開いているスレッドの、参加状態と参加者。
///
/// 取得は、スレッドを開いたとき・表示中の 60 秒ごと・復帰時・自分の送信後・自動再参加の後。
/// 表示を離れると止まる（`run()` を呼ぶ `.task` が終わる）。操作（参加・退出・再開）の応答は
/// 取得と同じ形なので、そのまま状態にする。
@Observable @MainActor
final class ThreadMembershipModel {
    private let client: any ChatClient
    let channelID: String
    let rootID: String
    private(set) var detail: ThreadDetail?
    private(set) var loading = false
    private(set) var operating = false
    private(set) var error: String?
    @ObservationIgnored var onExpiredSession: (() -> Void)?
    @ObservationIgnored private var requestID = UUID()

    init(client: any ChatClient, channelID: String, rootID: String) {
        self.client = client
        self.channelID = channelID
        self.rootID = rootID
    }

    func run() async {
        while !Task.isCancelled {
            await refresh()
            do { try await Task.sleep(for: .seconds(60)) } catch { return }
        }
    }

    func refresh() async {
        guard !operating, !Task.isCancelled else { return }
        let request = UUID()
        requestID = request
        loading = true
        defer { if requestID == request { loading = false } }
        do {
            let next = try await client.thread(id: rootID, operation: nil)
            guard requestID == request, !operating else { return }
            detail = next.keepingParticipants(of: detail)
            error = nil
        } catch {
            handle(error, request: request, message: "スレッドの状態を取得できませんでした。")
        }
    }

    /// 成功したら true。失敗の理由は `error` に入る。
    @discardableResult
    func perform(_ operation: ThreadOperation) async -> Bool {
        guard !operating else { return false }
        operating = true
        let request = UUID()
        requestID = request
        defer { operating = false }
        do {
            let next = try await client.thread(id: rootID, operation: operation)
            guard requestID == request else { return false }
            detail = next.keepingParticipants(of: detail)
            error = nil
            return true
        } catch {
            handle(error, request: request, message: Self.message(for: error, operation: operation))
            return false
        }
    }

    private func handle(_ failure: Error, request: UUID, message: String) {
        guard requestID == request, !(failure is CancellationError), !Task.isCancelled else { return }
        if case ZooError.expiredSession = failure { onExpiredSession?(); return }
        error = message
    }

    static func message(for error: Error, operation: ThreadOperation) -> String {
        guard case ZooError.rejected(let status, _) = error else { return error.localizedDescription }
        switch (operation, status) {
        case (.join, 409): return "アーカイブ済みのスレッドです。先に再開してください。"
        case (.unarchive, 403): return "このチャンネルでは、スレッドを再開する権限がありません。"
        case (_, 404): return "スレッドが見つからないか、操作できません。"
        case (_, 403): return "この操作をする権限がありません。"
        default: return error.localizedDescription
        }
    }
}
