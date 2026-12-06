import SwiftUI

/// スレッドの参加者。サーバーは 50 人までしか返さないので、検索は表示している分だけが対象になる。
struct ThreadParticipantsView: View {
    let detail: ThreadDetail
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""

    private var participants: [ThreadParticipant] {
        (detail.participants ?? []).filter {
            search.isEmpty || $0.name.localizedStandardContains(search) || $0.user_name.localizedStandardContains(search)
        }
    }

    var body: some View {
        NavigationStack {
            AppList {
                Section {
                    ForEach(participants) { participant in
                        HStack(spacing: AppDesign.spacing) {
                            AvatarView(name: participant.name, url: participant.avatarURL)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(participant.name)
                                Text("@\(participant.user_name)").font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        .accessibilityIdentifier("thread-participant-\(participant.id)")
                    }
                } header: {
                    Text("参加者")
                } footer: {
                    if let count = detail.participant_count, count > (detail.participants?.count ?? 0) {
                        Text("\(count)人中\(detail.participants?.count ?? 0)人を表示しています。検索は表示中の参加者だけが対象です。")
                    }
                }
            }
            .appSearch(text: $search, prompt: "参加者を検索", identifier: "thread-participants")
            .navigationTitle("スレッドの参加者").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { AppCloseButton { dismiss() } } }
        }
    }
}
