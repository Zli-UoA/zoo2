import SwiftUI
import ZooCore

typealias ThreadAction = ZooCore.ThreadAction
typealias ThreadParticipant = ZooCore.ThreadParticipant
typealias ThreadDetails = ZooCore.ThreadDetails
typealias ThreadHeaderAction = ZooCore.ThreadHeaderAction
typealias ThreadDetailsStore = ZooCore.ThreadDetailsStore

extension ThreadDetailsStore {
    convenience init(threadID: String, conversation: ConversationStore, workspace: WorkspaceStore, includesParticipants: Bool = true) {
        self.init(threadID: threadID, client: workspace.client, includesParticipants: includesParticipants, context: {
            Context(channel: conversation.channel, user: workspace.user, accessGeneration: conversation.accessGeneration,
                    available: workspace.active && conversation.active && !conversation.blocked, canCall: conversation.canCall)
        }, report: workspace.report, refreshThreads: workspace.threads.refresh)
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
                                Button("再開して参加", systemImage: "arrow.clockwise") { Task { await store.send(action: .change(.unarchive)) } }
                                    .accessibilityIdentifier("reopen-thread")
                            } else if details.membership != "joined" {
                                Button("スレッドに参加", systemImage: "person.badge.plus") { Task { await store.send(action: .change(.join)) } }
                                    .accessibilityIdentifier("join-thread")
                            }
                        }
                        if details.membership == "joined", !details.root_deleted {
                            Button("スレッドから退出", systemImage: "rectangle.portrait.and.arrow.right", role: .destructive) {
                                confirmingLeave = true
                            }
                            .accessibilityIdentifier("leave-thread")
                            .confirmationDialog("このスレッドから退出しますか？", isPresented: $confirmingLeave, titleVisibility: .visible) {
                                Button("退出", role: .destructive) { Task { await store.send(action: .change(.leave)) } }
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
            .task(id: scenePhase) { if scenePhase == .active { await store.send(action: .load) } }
            .onDisappear { store.stop() }
            .interactiveDismissDisabled(store.pending != nil)
        }
    }
}
