import Foundation
import Observation

public enum ThreadAction: String, Codable, Sendable {
    case join, leave, unarchive
}

public struct ThreadParticipant: Codable, Identifiable, Sendable, Equatable {
    public let id: String
    public let user_name: String
    public let display_name: String?
    public let avatar_url: String?

    public var person: Person {
        Person(id: id, user_name: user_name, display_name: display_name ?? "", avatar_url: avatar_url)
    }

    public init(id: String, user_name: String, display_name: String?, avatar_url: String?) {
        self.id = id
        self.user_name = user_name
        self.display_name = display_name
        self.avatar_url = avatar_url
    }
}

public struct ThreadDetails: Codable, Sendable {
    public let id: String
    public let channel_id: String
    public let membership: String
    public let can_participate: Bool
    public let thread_archive_at: String?
    public let root_deleted: Bool
    public let participant_count: Int?
    public let participants: [ThreadParticipant]?

    public init(id: String, channel_id: String, membership: String, can_participate: Bool,
                thread_archive_at: String?, root_deleted: Bool, participant_count: Int?,
                participants: [ThreadParticipant]?) {
        self.id = id
        self.channel_id = channel_id
        self.membership = membership
        self.can_participate = can_participate
        self.thread_archive_at = thread_archive_at
        self.root_deleted = root_deleted
        self.participant_count = participant_count
        self.participants = participants
    }
}

/// ヘッダーに出す 1 つの操作。送信しなくても、参加・再Open・再Openして参加ができる。
public enum ThreadHeaderAction: Equatable {
    case join, reopen, reopenAndJoin

    public var title: String {
        switch self {
        case .join: "参加する"
        case .reopen: "再Open"
        case .reopenAndJoin: "再Openして参加"
        }
    }

    /// `unarchive` は、参加していなければ続けて参加する（`ThreadDetailsStore.change`）。
    public var action: ThreadAction { self == .join ? .join : .unarchive }
    /// 「再Open」だけのときは参加を書き込まない。
    public var joinsAfterReopen: Bool { self != .reopen }
    public var identifier: String { self == .join ? "join-thread-header" : "reopen-thread-header" }
}

@Observable @MainActor
public final class ThreadDetailsStore {
    public let threadID: String
    private let client: any DirectoryClient
    private let context: @MainActor () -> Context
    private let report: @MainActor (any Error) -> Void
    private let refreshThreads: @MainActor () async -> Void

    public struct Context {
        public let channel: Channel
        public let user: Person
        public let accessGeneration: UUID
        public let available: Bool
        public let canCall: Bool

        public init(channel: Channel, user: Person, accessGeneration: UUID, available: Bool, canCall: Bool) {
            self.channel = channel
            self.user = user
            self.accessGeneration = accessGeneration
            self.available = available
            self.canCall = canCall
        }
    }
    public private(set) var details: ThreadDetails?
    public private(set) var loading = false
    public private(set) var pending: ThreadAction?
    public private(set) var error: String?
    /// 直近の `change` で、サーバーへの操作が反映されたか（反映後の再取得に失敗した場合も true）。
    public private(set) var lastChangeApplied = false
    /// 再Openまで反映され、続く参加が失敗した（再Openして参加の途中）。
    public private(set) var partiallyReopened = false
    private var generation = UUID()
    /// 取得中に読み直しを求められたら、完了後に 1 回だけ読み直す。
    private var reloadRequested = false
    private var reloadTask: Task<Void, Never>?
    /// 画面を閉じたあとは、進行中の取得と予約済みの再取得を止め、新しい取得も始めない（`resume()` で再開する）。
    private var stopped = false
    /// 参加者一覧を付けるか。ヘッダーの操作は参加状態だけでよく、参加行に比例する読み取りを避ける。
    public let includesParticipants: Bool

    public init(threadID: String, client: any DirectoryClient, includesParticipants: Bool = true,
                context: @escaping @MainActor () -> Context, report: @escaping @MainActor (any Error) -> Void,
                refreshThreads: @escaping @MainActor () async -> Void) {
        self.includesParticipants = includesParticipants
        self.threadID = threadID
        self.client = client
        self.context = context
        self.report = report
        self.refreshThreads = refreshThreads
    }

    public var available: Bool { context().available }
    public var canParticipate: Bool {
        available && context().canCall && !context().user.is_deactivated &&
        details?.can_participate == true && details?.root_deleted == false
    }

    public var isArchived: Bool { details?.thread_archive_at != nil }
    public var canLeave: Bool { available && details?.membership == "joined" && details?.root_deleted == false }

    /// 参加状態が確定するまでは nil（未確定のまま再Openと参加を別々に押させない）。
    public var headerAction: ThreadHeaderAction? {
        guard canParticipate, let details else { return nil }
        if details.thread_archive_at != nil {
            // 再Openには投稿権限が要る（管理者のみ投稿のチャンネルでは、作成者と管理者だけ）。
            guard canReopen else { return nil }
            return details.membership == "joined" ? .reopen : .reopenAndJoin
        }
        return details.membership == "joined" ? nil : .join
    }

    /// 再Openして返信できる権限。`posting_policy` が `managers` のチャンネルは、管理できる人だけ。
    public var canReopen: Bool {
        let channel = context().channel
        return channel.posting_policy != "managers" || channel.canAdminister(by: context().user)
    }

    /// 返信欄の上に出す注記。アーカイブ済みのスレッドへ送ると、再Open（未参加なら参加も）する。
    public var sendNotice: String? {
        guard canParticipate, canReopen, let details, details.thread_archive_at != nil else { return nil }
        return details.membership == "joined" ? "送信すると再Openします。" : "送信すると再Openして参加します。"
    }

    public enum Action {
        case load
        case change(ThreadAction, joinAfterReopen: Bool = true)
    }

    public func send(action: Action) async {
        switch action {
        case .load: await load()
        case .change(let action, let joinAfterReopen): await change(action, joinAfterReopen: joinAfterReopen)
        }
    }

    public func resume() { stopped = false }

    public func stop() {
        stopped = true
        reloadRequested = false
        reloadTask?.cancel()
        reloadTask = nil
        generation = UUID()
        details = nil
        loading = false
    }

    public func load() async {
        guard available, !stopped else { return }
        // 取得中・書き込み中の要求は捨てず、終わった後に 1 回読み直す。
        if loading || pending != nil { reloadRequested = true; return }
        guard !Task.isCancelled else { return }
        let request = generation
        let access = context().accessGeneration
        loading = true
        error = nil
        await refreshDetails(request, access: access, failureMessage: "スレッドの参加状況を読み込めませんでした。")
        // 停止・再開で世代が変わったあとの完了は、新しい取得の状態と予約に触れない。
        guard generation == request else { return }
        loading = false
        runReservedReload()
    }

    /// 取得中・書き込み中に求められた読み直しを、完了後に 1 回行う（取得中の更新を取りこぼさない）。
    /// 呼び出しのタスクがキャンセルされていても読み直せるよう、別のタスクで行う。
    private func runReservedReload() {
        guard reloadRequested, !stopped else { return }
        reloadRequested = false
        reloadTask = Task { await self.load() }
    }

    /// `joinAfterReopen` が false のとき、再Openだけを書き込み、参加は書き込まない（ヘッダーの「再Open」。表示が古くても退出を取り消さない）。
    public func change(_ action: ThreadAction, joinAfterReopen: Bool = true) async {
        guard available, !loading, pending == nil, let details, !details.root_deleted,
              action == .leave ? canLeave : canParticipate else { return }
        let request = generation
        let access = context().accessGeneration
        pending = action
        error = nil
        lastChangeApplied = false
        partiallyReopened = false
        defer {
            pending = nil
            runReservedReload()
        }
        var changed = false
        var joinFailure: String?
        do {
            var result = try await client.changeThread(id: details.id, action: action)
            guard isWriteCurrent(access: access) else { return }
            guard result.channel_id == context().channel.id else { throw ZooError.invalidResponse }
            self.details = result
            changed = true
            // 再Openして参加するときは、参加まで終わって初めて「操作全体が反映された」とする。
            let needsJoin = action == .unarchive && joinAfterReopen && result.membership != "joined"
            lastChangeApplied = !needsJoin
            partiallyReopened = needsJoin
            // 再開だけでは参加行が増えないため、応答の状態を確かめてから参加する。
            if needsJoin {
                guard canParticipate else { throw ZooError.rejected(403, "このスレッドには参加できません。") }
                result = try await client.changeThread(id: result.id, action: .join)
                guard isWriteCurrent(access: access) else { return }
                guard result.channel_id == context().channel.id else { throw ZooError.invalidResponse }
                self.details = result
                lastChangeApplied = true
                partiallyReopened = false
            }
        } catch {
            guard isWriteCurrent(access: access) else { return }
            self.error = error.localizedDescription
            if partiallyReopened { joinFailure = error.localizedDescription }
            report(error)
            if Self.accessRejected(error) {
                self.details = nil
                if !changed {
                    await refreshDetails(request, access: access, failureMessage: "スレッドの参加状況を読み込めませんでした。")
                }
            }
        }
        guard changed, isWriteCurrent(access: access) else { return }
        // 書き込みには参加者一覧を付けず、成功後の1回の取得で表示をそろえる。
        await refreshDetails(request, access: access, failureMessage: includesParticipants ? "操作は反映されましたが、参加者を更新できませんでした。詳細を開き直してください。" : "操作は反映されましたが、参加状態を更新できませんでした。スレッドを開き直して確認してください。")
        // 再Openだけ反映されて参加に失敗したときは、参加失敗の理由を残し、再取得も失敗したことを足す。
        if let joinFailure, error != nil, error != joinFailure {
            error = joinFailure + " 参加状態の再取得にも失敗しました。スレッドを開き直して確認してください。"
        }
        if isWriteCurrent(access: access) { await refreshThreads() }
    }

    private static func accessRejected(_ error: Error) -> Bool {
        guard case ZooError.rejected(let status, _) = error else { return false }
        return status == 403 || status == 404
    }

    private func refreshDetails(_ request: UUID, access: UUID, failureMessage: String) async {
        // 画面を閉じたあとは、結果を捨てるだけの取得を始めない（開始済みの書き込みは続ける）。
        guard isCurrent(request, access: access) else { return }
        do {
            let result = try await client.threadDetails(id: threadID, participants: includesParticipants)
            guard isCurrent(request, access: access) else { return }
            guard result.channel_id == context().channel.id else { throw ZooError.invalidResponse }
            details = result
        } catch {
            guard isCurrent(request, access: access) else { return }
            if Self.accessRejected(error) {
                details = nil
            }
            self.error = failureMessage
            report(error)
        }
    }

    /// 開始済みの書き込み（参加・再Open）は、画面を閉じても続ける。ログアウトや閲覧権限の失効（`available`・`accessGeneration`）では止める。
    private func isWriteCurrent(access: UUID) -> Bool {
        available && context().accessGeneration == access
    }

    /// 取得中でなければ読み直しを始め、取得中なら完了後に 1 回行う。`stop()` で取り消せる。
    public func requestReload() {
        guard available, !stopped else { return }
        if loading || pending != nil { reloadRequested = true; return }
        reloadTask?.cancel()
        reloadTask = Task { await self.load() }
    }

    private func isCurrent(_ request: UUID, access: UUID) -> Bool {
        available && generation == request && context().accessGeneration == access && !Task.isCancelled
    }
}
