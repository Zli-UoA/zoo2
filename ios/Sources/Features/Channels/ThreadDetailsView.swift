import Foundation
import Observation
import SwiftUI

enum ThreadAction: String, Sendable {
    case join, leave, unarchive
}

struct ThreadParticipant: Decodable, Identifiable, Sendable, Equatable {
    let id: String
    let user_name: String
    let display_name: String?
    let avatar_url: String?

    var person: Person {
        Person(id: id, user_name: user_name, display_name: display_name ?? "", avatar_url: avatar_url)
    }
}

struct ThreadDetails: Decodable, Sendable {
    let id: String
    let channel_id: String
    let membership: String
    let can_participate: Bool
    let thread_archive_at: String?
    let root_deleted: Bool
    let participant_count: Int?
    let participants: [ThreadParticipant]?
}

/// ヘッダーに出す 1 つの操作。送信しなくても、参加・再Open・再Openして参加ができる。
enum ThreadHeaderAction: Equatable {
    case join, reopen, reopenAndJoin

    var title: String {
        switch self {
        case .join: "参加する"
        case .reopen: "再Open"
        case .reopenAndJoin: "再Openして参加"
        }
    }

    /// `unarchive` は、参加していなければ続けて参加する（`ThreadDetailsStore.change`）。
    var action: ThreadAction { self == .join ? .join : .unarchive }
    /// 「再Open」だけのときは参加を書き込まない。
    var joinsAfterReopen: Bool { self != .reopen }
    var identifier: String { self == .join ? "join-thread-header" : "reopen-thread-header" }
}

@Observable @MainActor
final class ThreadDetailsStore {
    let threadID: String
    let conversation: ConversationStore
    let workspace: WorkspaceStore
    private(set) var details: ThreadDetails?
    private(set) var loading = false
    private(set) var pending: ThreadAction?
    private(set) var error: String?
    /// 直近の `change` で、サーバーへの操作が反映されたか（反映後の再取得に失敗した場合も true）。
    private(set) var lastChangeApplied = false
    /// 再Openまで反映され、続く参加が失敗した（再Openして参加の途中）。
    private(set) var partiallyReopened = false
    private var generation = UUID()
    /// 取得中に読み直しを求められたら、完了後に 1 回だけ読み直す。
    private var reloadRequested = false
    private var reloadTask: Task<Void, Never>?
    /// 画面を閉じたあとは、進行中の取得と予約済みの再取得を止め、新しい取得も始めない（`resume()` で再開する）。
    private var stopped = false
    /// 参加者一覧を付けるか。ヘッダーの操作は参加状態だけでよく、参加行に比例する読み取りを避ける。
    let includesParticipants: Bool

    init(threadID: String, conversation: ConversationStore, workspace: WorkspaceStore, includesParticipants: Bool = true) {
        self.includesParticipants = includesParticipants
        self.threadID = threadID
        self.conversation = conversation
        self.workspace = workspace
    }

    var available: Bool { workspace.active && conversation.active && !conversation.blocked }
    var canParticipate: Bool {
        available && conversation.canCall && !workspace.user.is_deactivated &&
        details?.can_participate == true && details?.root_deleted == false
    }

    var isArchived: Bool { details?.thread_archive_at != nil }

    /// 参加状態が確定するまでは nil（未確定のまま再Openと参加を別々に押させない）。
    var headerAction: ThreadHeaderAction? {
        guard canParticipate, let details else { return nil }
        if details.thread_archive_at != nil {
            // 再Openには投稿権限が要る（管理者のみ投稿のチャンネルでは、作成者と管理者だけ）。
            guard canReopen else { return nil }
            return details.membership == "joined" ? .reopen : .reopenAndJoin
        }
        return details.membership == "joined" ? nil : .join
    }

    /// 再Openして返信できる権限。`posting_policy` が `managers` のチャンネルは、管理できる人だけ。
    var canReopen: Bool {
        let channel = conversation.channel
        return channel.posting_policy != "managers" || channel.canAdminister(by: workspace.user)
    }

    /// 返信欄の上に出す注記。アーカイブ済みのスレッドへ送ると、再Open（未参加なら参加も）する。
    var sendNotice: String? {
        guard canParticipate, canReopen, let details, details.thread_archive_at != nil else { return nil }
        return details.membership == "joined" ? "送信すると再Openします。" : "送信すると再Openして参加します。"
    }

    func resume() { stopped = false }

    func stop() {
        stopped = true
        reloadRequested = false
        reloadTask?.cancel()
        reloadTask = nil
        generation = UUID()
        details = nil
        loading = false
    }

    func load() async {
        guard available, !stopped else { return }
        // 取得中・書き込み中の要求は捨てず、終わった後に 1 回読み直す。
        if loading || pending != nil { reloadRequested = true; return }
        guard !Task.isCancelled else { return }
        let request = generation
        let access = conversation.accessGeneration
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
    func change(_ action: ThreadAction, joinAfterReopen: Bool = true) async {
        guard available, !loading, pending == nil, let details, !details.root_deleted,
              action == .leave ? details.membership == "joined" : canParticipate else { return }
        let request = generation
        let access = conversation.accessGeneration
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
            var result = try await workspace.client.changeThread(id: details.id, action: action)
            guard isWriteCurrent(access: access) else { return }
            guard result.channel_id == conversation.channel.id else { throw ZooError.invalidResponse }
            self.details = result
            changed = true
            // 再Openして参加するときは、参加まで終わって初めて「操作全体が反映された」とする。
            let needsJoin = action == .unarchive && joinAfterReopen && result.membership != "joined"
            lastChangeApplied = !needsJoin
            partiallyReopened = needsJoin
            // 再開だけでは参加行が増えないため、応答の状態を確かめてから参加する。
            if needsJoin {
                guard canParticipate else { throw ZooError.rejected(403, "このスレッドには参加できません。") }
                result = try await workspace.client.changeThread(id: result.id, action: .join)
                guard isWriteCurrent(access: access) else { return }
                guard result.channel_id == conversation.channel.id else { throw ZooError.invalidResponse }
                self.details = result
                lastChangeApplied = true
                partiallyReopened = false
            }
        } catch {
            guard isWriteCurrent(access: access) else { return }
            self.error = error.localizedDescription
            if partiallyReopened { joinFailure = error.localizedDescription }
            workspace.report(error)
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
        if isWriteCurrent(access: access) { await workspace.threads.refresh() }
    }

    private static func accessRejected(_ error: Error) -> Bool {
        guard case ZooError.rejected(let status, _) = error else { return false }
        return status == 403 || status == 404
    }

    private func refreshDetails(_ request: UUID, access: UUID, failureMessage: String) async {
        // 画面を閉じたあとは、結果を捨てるだけの取得を始めない（開始済みの書き込みは続ける）。
        guard isCurrent(request, access: access) else { return }
        do {
            let result = try await workspace.client.threadDetails(id: threadID, participants: includesParticipants)
            guard isCurrent(request, access: access) else { return }
            guard result.channel_id == conversation.channel.id else { throw ZooError.invalidResponse }
            details = result
        } catch {
            guard isCurrent(request, access: access) else { return }
            if Self.accessRejected(error) {
                details = nil
            }
            self.error = failureMessage
            workspace.report(error)
        }
    }

    /// 開始済みの書き込み（参加・再Open）は、画面を閉じても続ける。ログアウトや閲覧権限の失効（`available`・`accessGeneration`）では止める。
    private func isWriteCurrent(access: UUID) -> Bool {
        available && conversation.accessGeneration == access
    }

    /// 取得中でなければ読み直しを始め、取得中なら完了後に 1 回行う。`stop()` で取り消せる。
    func requestReload() {
        guard available, !stopped else { return }
        if loading || pending != nil { reloadRequested = true; return }
        reloadTask?.cancel()
        reloadTask = Task { await self.load() }
    }

    private func isCurrent(_ request: UUID, access: UUID) -> Bool {
        available && generation == request && conversation.accessGeneration == access && !Task.isCancelled
    }
}

struct ThreadDetailsView: View {
    @State private var store: ThreadDetailsStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @State private var confirmingLeave = false

    init(threadID: String, conversation: ConversationStore, workspace: WorkspaceStore) {
        _store = State(initialValue: ThreadDetailsStore(threadID: threadID, conversation: conversation, workspace: workspace))
    }

    var body: some View {
        NavigationStack {
            AppForm {
                Section("参加状況") {
                    if let details = store.details {
                        LabeledContent("状態", value: details.membership == "joined" ? "参加中" : details.membership == "left" ? "退出済み" : "未参加")
                            .accessibilityIdentifier("thread-membership-status")
                        if details.thread_archive_at != nil { Label("アーカイブ済み", systemImage: "archivebox") }
                        if details.root_deleted { Text("親投稿が削除されているため、参加状況を変更できません。") }
                        if store.canParticipate {
                            if details.thread_archive_at != nil {
                                Button("再開して参加", systemImage: "arrow.clockwise") { Task { await store.change(.unarchive) } }
                                    .accessibilityIdentifier("reopen-thread")
                            } else if details.membership != "joined" {
                                Button("スレッドに参加", systemImage: "person.badge.plus") { Task { await store.change(.join) } }
                                    .accessibilityIdentifier("join-thread")
                            }
                        }
                        if details.membership == "joined", !details.root_deleted {
                            Button("スレッドから退出", systemImage: "rectangle.portrait.and.arrow.right", role: .destructive) {
                                confirmingLeave = true
                            }
                            .accessibilityIdentifier("leave-thread")
                            .confirmationDialog("このスレッドから退出しますか？", isPresented: $confirmingLeave, titleVisibility: .visible) {
                                Button("退出", role: .destructive) { Task { await store.change(.leave) } }
                            } message: { Text("スレッド返信の通知を停止します。あとから参加し直せます。") }
                        }
                    }
                    if store.loading || store.pending != nil { ProgressView("更新中…") }
                    if let error = store.error { Text(error).foregroundStyle(.red).accessibilityIdentifier("thread-details-error") }
                }
                Section("参加者") {
                    if let details = store.details, let participants = details.participants {
                        if let count = details.participant_count { Text("\(count)人").foregroundStyle(.secondary) }
                        ForEach(participants) { PersonRow(person: $0.person) }
                        if participants.isEmpty { Text("参加者はいません。") }
                        if let count = details.participant_count, count > participants.count {
                            Text("参加順に先頭\(participants.count)人を表示しています。").font(.caption).foregroundStyle(.secondary)
                        }
                    } else if store.loading || store.pending != nil { ProgressView("参加者を読み込み中…") }
                    else { Text("参加者を表示できませんでした。詳細を開き直してください。").foregroundStyle(.secondary) }
                }
            }
            .disabled(store.loading || store.pending != nil || !store.available)
            .navigationTitle("スレッドの詳細").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { AppCloseButton { dismiss() }.disabled(store.pending != nil) } }
            .task(id: scenePhase) { if scenePhase == .active { await store.load() } }
            .onDisappear { store.stop() }
            .interactiveDismissDisabled(store.pending != nil)
        }
    }
}
