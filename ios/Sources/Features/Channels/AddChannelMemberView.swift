import SwiftUI

struct AddChannelMemberView: View {
    let channel: Channel
    let workspace: WorkspaceStore
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""
    @State private var selected: Person?
    @State private var error: String?

    private var candidates: [Person] {
        let members = Set((workspace.channelMembers[channel.id] ?? []).map(\.id))
        return workspace.directoryPeople.filter {
            !members.contains($0.id) && !$0.is_bot && !$0.is_deactivated &&
            (search.isEmpty || $0.name.localizedStandardContains(search) || $0.user_name.localizedStandardContains(search))
        }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    var body: some View {
        NavigationStack {
            AppList {
                if let error { Text(error).foregroundStyle(.red).accessibilityIdentifier("channel-member-error") }
                if workspace.peopleDirectoryLoading {
                    Section { ProgressView(workspace.directory == nil ? "全員の一覧を取得中…" : "一覧を更新中…") }
                } else if workspace.directoryFailed {
                    Section {
                        Text(workspace.directory == nil
                             ? "全員の一覧を取得できませんでした。同じチャンネルのメンバーだけを表示しています。"
                             : "最新の一覧を取得できませんでした。前回取得した一覧を表示しています。").foregroundStyle(.secondary)
                        Button("再読み込み") { Task { await workspace.loadDirectory() } }
                    }
                }
                if selected != nil { ProgressView("追加中…") }
                Section("追加するメンバー") {
                    ForEach(candidates) { person in
                        Button { selected = person } label: {
                            PersonRow(person: person, workspace: workspace).foregroundStyle(.primary)
                        }
                        .accessibilityIdentifier("add-channel-member-\(person.id)")
                    }
                    if candidates.isEmpty, !workspace.peopleDirectoryLoading, !workspace.directoryFailed { Text("追加できるメンバーが見つかりません。").foregroundStyle(.secondary) }
                }
            }
            .task { await workspace.loadDirectory() }
            .searchable(text: $search, prompt: "名前で検索")
            .disabled(selected != nil || workspace.updatingChannels.contains(channel.id) || !workspace.active)
            .navigationTitle("メンバーを追加").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { AppCloseButton { dismiss() }.disabled(selected != nil) } }
            .task(id: selected?.id) {
                guard let person = selected else { return }
                error = nil
                defer { selected = nil }
                do {
                    try await workspace.changeChannelMember(channel, person: person, adding: true)
                    dismiss()
                } catch {
                    if !Task.isCancelled { self.error = error.localizedDescription }
                    if case ZooError.expiredSession = error { workspace.report(error) }
                }
            }
            .interactiveDismissDisabled(selected != nil)
        }
    }
}
