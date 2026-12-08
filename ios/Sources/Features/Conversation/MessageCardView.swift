import SwiftUI

extension Color {
    /// `0xRRGGBB`。
    init(rgb: UInt32) {
        self.init(red: Double((rgb >> 16) & 0xFF) / 255, green: Double((rgb >> 8) & 0xFF) / 255, blue: Double(rgb & 0xFF) / 255)
    }
}

/// 連携カード（Webhook・Slack・アプリ）。Web の `MessageCard` と同じ内容を、プレーンテキストで出す。
/// `attachment` は `app_blocks` の中で使う枠なしの版で、出どころは下に出す。
struct MessageCardView: View {
    let card: MessageCardData
    var attachment = false
    var identifier = "message-card"
    private static let previewLines = 8
    /// 項目を 2 列にする最小の幅。
    private static let twoColumnWidth: CGFloat = 300
    @State private var expanded = false
    @State private var fullHeight: CGFloat = 0
    @State private var limitedHeight: CGFloat = 0
    @State private var width: CGFloat = 0

    private var accent: Color { card.accent.map { Color(rgb: $0) } ?? AppDesign.primary }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !attachment, card.hasFooter { footer(inline: false) }
            title
            if !card.description.isEmpty { description }
            if !card.fields.isEmpty { fields }
            if attachment, card.hasFooter { footer(inline: true) }
            if !card.author.isEmpty {
                Text(card.author).font(.caption).foregroundStyle(.secondary)
                    .accessibilityIdentifier(identifier + "-author")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(attachment ? EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 8) : EdgeInsets(top: 12, leading: 16, bottom: 12, trailing: 12))
        .background(attachment ? Color.clear : AppDesign.surface.opacity(0.4))
        .overlay(alignment: .leading) { Rectangle().fill(accent).frame(width: 4) }
        .clipShape(RoundedRectangle(cornerRadius: attachment ? 2 : 8))
        .overlay {
            if !attachment { RoundedRectangle(cornerRadius: 8).stroke(.secondary.opacity(0.25)) }
        }
        .frame(maxWidth: attachment ? 672 : 576, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(identifier)
    }

    private func footer(inline: Bool) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: "arrow.up.right.square").imageScale(.small).accessibilityHidden(true)
            Text([card.source, card.context, inline ? card.badge : ""].filter { !$0.isEmpty }.joined(separator: " · "))
            if !inline, !card.badge.isEmpty {
                Spacer(minLength: 8)
                Text(card.badge).padding(.horizontal, 6).padding(.vertical, 1)
                    .overlay(RoundedRectangle(cornerRadius: 4).stroke(.secondary.opacity(0.4)))
            }
        }
        .font(.caption).foregroundStyle(.secondary)
        .accessibilityIdentifier(identifier + "-footer")
    }

    @ViewBuilder private var title: some View {
        let text = Text(card.title).font(.body.weight(.semibold))
        if let url = MessageLinks.httpsURL(card.url) {
            Link(destination: url) { text.foregroundStyle(AppDesign.externalLink) }
                .accessibilityIdentifier(identifier + "-title")
        } else {
            text.accessibilityIdentifier(identifier + "-title")
        }
    }

    private var description: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(card.description)
                .font(.subheadline).foregroundStyle(.secondary)
                .lineLimit(expanded ? nil : Self.previewLines)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { if !expanded { limitedHeight = $0 } }
                .background {
                    // 行数を絞らない高さを測り、8 行を超えるときだけ「もっと見る」を出す。
                    Text(card.description).font(.subheadline)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .hidden().accessibilityHidden(true)
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { fullHeight = $0 }
                }
                .accessibilityIdentifier(identifier + "-description")
            if expanded || fullHeight > limitedHeight + 1 {
                Button(expanded ? "折りたたむ" : "もっと見る", systemImage: expanded ? "chevron.up" : "chevron.down") {
                    expanded.toggle()
                }
                .font(.subheadline).buttonStyle(.plain).foregroundStyle(AppDesign.externalLink)
                .accessibilityIdentifier(identifier + "-toggle")
            }
        }
    }

    private var fields: some View {
        let columns = width >= Self.twoColumnWidth
        return VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(rows(columns: columns).enumerated()), id: \.offset) { _, row in
                HStack(alignment: .top, spacing: 24) {
                    ForEach(Array(row.enumerated()), id: \.offset) { _, field in
                        fieldView(field).frame(maxWidth: .infinity, alignment: .leading)
                    }
                    if row.count == 1, columns, row[0].short { Color.clear.frame(maxWidth: .infinity) }
                }
            }
        }
    }

    /// 短い項目は 2 つずつ並べる。短くない項目は 1 行を使う。
    private func rows(columns: Bool) -> [[MessageCardData.Field]] {
        guard columns else { return card.fields.map { [$0] } }
        var rows: [[MessageCardData.Field]] = []
        var pending: MessageCardData.Field?
        for field in card.fields {
            if field.short {
                if let first = pending { rows.append([first, field]); pending = nil } else { pending = field }
            } else {
                if let first = pending { rows.append([first]); pending = nil }
                rows.append([field])
            }
        }
        if let pending { rows.append([pending]) }
        return rows
    }

    private func fieldView(_ field: MessageCardData.Field) -> some View {
        let value: Text = field.code
            ? Text(field.value).font(.system(.caption, design: .monospaced))
            : Text(field.value).font(.subheadline)
        return VStack(alignment: .leading, spacing: 2) {
            Text(field.title).font(.subheadline.weight(.semibold))
            if let url = MessageLinks.httpsURL(field.url) {
                Link(destination: url) { styled(value, code: field.code).foregroundStyle(AppDesign.externalLink) }
            } else {
                styled(value, code: field.code)
            }
        }
    }

    @ViewBuilder private func styled(_ text: Text, code: Bool) -> some View {
        if code {
            text.padding(.horizontal, 4).padding(.vertical, 1)
                .background(AppDesign.surface, in: RoundedRectangle(cornerRadius: 4))
                .overlay(RoundedRectangle(cornerRadius: 4).stroke(.secondary.opacity(0.25)))
        } else {
            text
        }
    }
}
