import SwiftUI
import ZooCore

typealias ChannelThreadSummary = ZooCore.ChannelThreadSummary
typealias ChannelThreadPage = ZooCore.ChannelThreadPage
typealias ChannelThreads = ZooCore.ChannelThreads

extension NativeChatClient {
    func joinedThreads(before: String?, through: String?) async throws -> ChannelThreadPage {
        var query: [String: String] = [:]
        query["before"] = before
        query["through"] = through
        let bytes = try await api.data("api/threads", query: query)
        return try JSONDecoder().decode(ChannelThreadPage.self, from: bytes)
    }
}

struct ChannelThreadRows: View {
    let store: ChannelThreads
    let channelID: String
    /// テーマトピックのフォルダの中では、チャンネルの行と同じだけ右へ下げる。
    var indent: CGFloat = 0
    let openThread: (String) -> Void

    var body: some View {
        ForEach(store.byChannel[channelID] ?? []) { thread in
            Button {
                openThread(thread.id)
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "bubble.left").foregroundStyle(.secondary)
                    Text(thread.content.isEmpty ? "無題のスレッド" : thread.content).lineLimit(1)
                    Spacer(minLength: 4)
                    Text(thread.reply_count, format: .number).monospacedDigit().foregroundStyle(.secondary)
                        .accessibilityLabel("返信\(thread.reply_count)件")
                }
                .font(.subheadline).padding(.leading, AvatarView.size + 12)
                .frame(minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .listRowInsets(EdgeInsets(top: 0, leading: 12 + indent, bottom: 0, trailing: 12))
            .accessibilityIdentifier("channel-thread-\(thread.id)")
        }
    }
}

struct ChannelThreadPagination: View {
    let store: ChannelThreads

    var body: some View {
        if let error = store.error {
            Text(error).font(.caption).foregroundStyle(.secondary)
        }
        if store.hasMore {
            Button(store.loading ? "読み込み中…" : "さらにスレッドを表示") {
                Task { await store.send(action: .loadMore) }
            }
            .disabled(store.loading)
            .accessibilityIdentifier("channel-thread-load-more")
        }
    }
}
