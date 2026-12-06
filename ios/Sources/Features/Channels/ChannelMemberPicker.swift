import SwiftUI

/// チャンネルにメンバーを追加する。追加するたびに一覧へ反映し、続けて追加できる。
struct ChannelMemberPicker: View {
    let channel: Channel
    let workspace: WorkspaceStore
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""
    @State private var adding: String?
    @State private var error: String?

    private var memberIDs: Set<String> { Set((workspace.channelMembers[channel.id] ?? []).map(\.id)) }

    private var candidates: [Person] {
        workspace.people.values.filter { $0.isSelectable && $0.matches(search: search) }
            .sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    var body: some View {
        NavigationStack {
            AppList {
                if let error { Text(error).foregroundStyle(.red).accessibilityIdentifier("add-member-error") }
                Section("メンバーを追加") {
                    ForEach(candidates) { person in
                        let member = memberIDs.contains(person.id)
                        Button {
                            add(person)
                        } label: {
                            HStack {
                                PersonRow(person: person).foregroundStyle(.primary)
                                Spacer()
                                if member { Text("参加済み").font(.caption).foregroundStyle(.secondary) }
                                else if adding == person.id { ProgressView() }
                                else { Image(systemName: "plus.circle") }
                            }
                        }
                        .disabled(member || adding != nil)
                        .accessibilityIdentifier("add-member-\(person.id)")
                    }
                }
            }
            .appSearch(text: $search, prompt: "名前を検索", identifier: "add-member")
            .navigationTitle("メンバーを追加").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { AppCloseButton { dismiss() } } }
        }
    }

    private func add(_ person: Person) {
        guard adding == nil else { return }
        adding = person.id
        error = nil
        Task {
            defer { adding = nil }
            do { try await workspace.addMember(person, to: channel) }
            catch {
                if error is CancellationError { return }
                self.error = ChannelOperationMessage.text(for: error)
                if case ZooError.expiredSession = error { workspace.report(error) }
            }
        }
    }
}
