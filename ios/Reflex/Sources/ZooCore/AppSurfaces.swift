import Foundation
import Observation

/// アプリが今のユーザーだけに出す画面（モーダル・一時の返信）。Web の `AppSurfaceHost` と同じ規則で取る。
///
/// - 取得は `GET /api/app-surfaces` の 1 本だけ（ワークスペースにつき 1 つのループ）。部品ごとには取らない。
/// - 取るのは、操作（`invoke`）が成功してから 15 秒（アプリの応答は非同期に届くため）と、画面が 1 件でも残っている間。
///   間隔は 2 秒から、変わりがなければ 2 倍ずつ 30 秒まで。操作の直後は 2 秒へ戻して、すぐ取る。
/// - 前面にいる間だけ取る。バックグラウンド・ワークスペースの破棄・アカウント切替（破棄）で止める。同時に 2 本は走らせない。
@Observable @MainActor
public final class AppSurfaces {
    public static let initialInterval: Duration = .seconds(2)
    public static let maximumInterval: Duration = .seconds(30)
    public static let watchWindow: Duration = .seconds(15)

    private let client: any SurfaceClient
    public private(set) var surfaces: [AppSurface] = []
    @ObservationIgnored public var onExpiredSession: (() -> Void)?
    @ObservationIgnored private var watchUntil: ContinuousClock.Instant = .now
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var foreground = false
    @ObservationIgnored private var closed = false

    public init(client: any SurfaceClient) { self.client = client }

    /// 閉じる操作の途中の画面（サーバーで消せるまで出し直さない）。消せなかったときは、また出す（Web と同じ）。
    public private(set) var dismissing: Set<String> = []

    public var modal: AppSurface? { surfaces.first { $0.kind == "modal" && !dismissing.contains($0.id) } }

    /// そのチャンネルに出す一時の返信。
    public func ephemerals(in channelID: String?) -> [AppSurface] {
        guard let channelID else { return [] }
        return surfaces.filter { $0.kind == "ephemeral" && $0.channel_id == channelID && !dismissing.contains($0.id) }
    }

    /// 操作が成功したあと。しばらく見張り、すぐ 1 回取る。
    public func watch() {
        guard !closed else { return }
        watchUntil = .now + Self.watchWindow
        restart()
    }

    /// 前面に戻ったとき。1 回取り、画面が残っていれば続ける。
    public func resume() {
        guard !closed else { return }
        foreground = true
        restart()
    }

    public func suspend() {
        foreground = false
        task?.cancel()
        task = nil
    }

    public func shutdown() {
        closed = true
        suspend()
        surfaces = []
    }

    private var closing: Set<String> = []

    public enum Action {
        case dismiss(String)
        case submitted(String)
        case refresh
    }

    public func send(action: Action) async {
        guard !closed else { return }
        switch action {
        case .dismiss(let id): await dismiss(id)
        case .submitted(let id): remove(id)
        case .refresh: await refresh()
        }
    }

    /// 画面を閉じる。呼んだ時点で出さなくし（同期）、サーバーで消せたら一覧から外す。消せなかったときは、また出す。
    public func close(_ id: String) {
        dismissing.insert(id)
        Task { await finishDismiss(id) }
    }

    public func dismiss(_ id: String) async {
        dismissing.insert(id)
        await finishDismiss(id)
    }

    private func finishDismiss(_ id: String) async {
        guard closing.insert(id).inserted else { return }
        defer { closing.remove(id) }
        do {
            try await client.dismissAppSurface(id: id)
            remove(id)
        } catch ZooError.expiredSession {
            onExpiredSession?()
        } catch {}
        dismissing.remove(id)
    }

    /// 送信が済んだモーダルなど、手元だけで外す。
    public func remove(_ id: String) {
        surfaces.removeAll { $0.id == id }
        dismissing.remove(id)
    }

    private func restart() {
        guard foreground else { return }
        task?.cancel()
        task = Task { [weak self] in await self?.loop() }
    }

    @discardableResult
    private func refresh() async -> Bool {
        do {
            let rows = try await client.appSurfaces()
            guard !Task.isCancelled, !closed else { return false }
            surfaces = rows
        } catch ZooError.expiredSession {
            if !Task.isCancelled, !closed { onExpiredSession?() }
            return false
        } catch {}
        return true
    }

    private func loop() async {
        var delay = Self.initialInterval
        while !Task.isCancelled, foreground, !closed {
            let before = surfaces
            guard await refresh(), !Task.isCancelled else { return }
            // 画面が残っているか、操作の直後なら続ける。
            guard !surfaces.isEmpty || .now < watchUntil else { break }
            delay = surfaces == before ? min(delay * 2, Self.maximumInterval) : Self.initialInterval
            do { try await Task.sleep(for: delay) } catch { return }
        }
        if !Task.isCancelled { task = nil }
    }
}
