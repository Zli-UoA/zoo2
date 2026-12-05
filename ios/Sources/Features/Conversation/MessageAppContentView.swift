import SwiftUI

/// 連携カードの投稿（Webhook・Slack・アプリ）。本文の代わりに、カードを並べる。
struct MessageCardsView: View {
    let cards: [MessageCardData]
    let messageID: String

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(cards.enumerated()), id: \.offset) { index, card in
                MessageCardView(card: card, identifier: "message-card-\(messageID)-\(index)")
            }
        }
    }
}

/// 投稿に付くアプリの表示。添付の後に描く（Web の `MessageAppContent`）。
/// 操作のブロックは、押せない状態で出す（操作は #877）。
struct MessageAppContentView: View {
    let content: MessageAppContent
    let messageID: String

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(content.blocks.enumerated()), id: \.offset) { index, block in
                switch block {
                case .card(let card):
                    MessageCardView(card: card, attachment: true, identifier: "message-block-\(messageID)-\(index)")
                case .text(let text):
                    Text(text).font(.subheadline).frame(maxWidth: .infinity, alignment: .leading)
                case .button(let label):
                    Button(label) {}.buttonStyle(.bordered).disabled(true)
                case .input(let label), .select(let label):
                    Text(label).font(.subheadline).foregroundStyle(.secondary)
                }
            }
            ForEach(Array(content.unfurls.enumerated()), id: \.offset) { index, unfurl in
                if let card = unfurl.card {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("\(unfurl.name) · APP").font(.caption).foregroundStyle(.secondary)
                        MessageCardView(card: card, identifier: "message-unfurl-\(messageID)-\(index)")
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("message-app-content-\(messageID)")
    }
}
