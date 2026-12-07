import SwiftUI

struct ChannelBrowser: View {
    let workspace: WorkspaceStore
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""
    @State private var includeArchived = false
    @State private var joining: Channel?
    @State private var error: String?

    private var matches: [Channel] {
        workspace.channels.filter { channel in
            guard !channel.is_dm,
                  search.isEmpty || channel.channel_name.localizedStandardContains(search) else { return false }
            let joined = workspace.joinedChannelIDs.contains(channel.id)
            if channel.archive_at != nil { return includeArchived && (!channel.is_private || joined) }
            return !channel.is_private && !joined
        }
    }

    var body: some View {
        NavigationStack {
            AppList {
                Toggle("アーカイブ済みを含める", isOn: $includeArchived)
                if let error { Text(error).foregroundStyle(.red) }
                if matches.isEmpty { Text("該当するチャンネルはありません").foregroundStyle(.secondary) }
                ForEach(matches) { channel in
                    HStack {
                        Button { open(channel) } label: {
                            VStack(alignment: .leading) {
                                Text(channel.channel_name)
                                if let description = channel.description { Text(description).font(.caption).foregroundStyle(.secondary) }
                            }
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityHint("チャンネルを開きます")
                        .accessibilityIdentifier("browse-channel-\(channel.id)")
                        if channel.archive_at == nil {
                            Button("参加") { joining = channel }
                                .buttonStyle(.bordered).buttonBorderShape(.capsule).controlSize(.small)
                                .accessibilityLabel("\(channel.channel_name)に参加")
                                .accessibilityIdentifier("browse-join-channel-\(channel.id)")
                        } else {
                            Image(systemName: "archivebox").foregroundStyle(.secondary).accessibilityLabel("アーカイブ済み")
                        }
                    }
                }
            }
            .disabled(joining != nil)
            .navigationTitle("チャンネルを探す")
            .navigationBarTitleDisplayMode(.inline)
            .appSearch(text: $search, prompt: "チャンネル名を検索", identifier: "channel-browser")
            .toolbar { ToolbarItem(placement: .cancellationAction) { AppCloseButton { dismiss() } } }
            .task(id: joining?.id) {
                guard let channel = joining else { return }
                defer { joining = nil }
                do {
                    try await workspace.joinChannel(channel)
                    try Task.checkCancellation()
                    if let current = workspace.channels.first(where: { $0.id == channel.id }) { open(current) }
                } catch {
                    if !Task.isCancelled { self.error = error.localizedDescription; workspace.report(error) }
                }
            }
        }
    }

    private func open(_ channel: Channel) {
        workspace.addAndOpen(channel, joined: false)
        dismiss()
    }
}
