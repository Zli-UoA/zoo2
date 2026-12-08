import SwiftUI

/// 操作部品（ボタン・選択・入力・ピッカー）。操作は未対応（#877）なので、押せない状態で、アプリが渡した値だけを見せる。
/// リンクボタン（`style` 5）だけは、`url` を開ける。
struct ComponentControlView: View {
    let component: Component
    @Environment(\.openURL) private var openURL
    @Environment(\.componentContext) private var context

    var body: some View {
        let c = component
        switch c.type {
        case ComponentType.button: button(c)
        case ComponentType.stringSelect, ComponentType.overflow, ComponentType.radioGroup:
            if c.type == ComponentType.radioGroup {
                choices(c, selected: "largecircle.fill.circle", unselected: "circle")
            } else if c.type == ComponentType.stringSelect, (c.int("max_values") ?? 1) > 1 {
                choices(c, selected: "checkmark.square.fill", unselected: "square")
            } else {
                field(c.type == ComponentType.overflow ? "…" : selectedLabel(c) ?? placeholder(c) ?? "選択してください", symbol: "chevron.up.chevron.down")
            }
        case ComponentType.checkboxGroup:
            choices(c, selected: "checkmark.square.fill", unselected: "square")
        case ComponentType.checkbox:
            Image(systemName: c.bool("default") == true ? "checkmark.square.fill" : "square")
                .foregroundStyle(.secondary).opacity(0.6).accessibilityLabel("チェックボックス")
                .accessibilityValue(c.bool("default") == true ? "オン" : "オフ").accessibilityHint("操作は Web 版で行えます")
        case ComponentType.textInput:
            field(c.string("value").flatMap { $0.isEmpty ? nil : $0 } ?? placeholder(c) ?? "", symbol: nil, tall: c.int("style") == 2 || c.string("format") == "rich")
        case ComponentType.datePicker, ComponentType.timePicker, ComponentType.dateTimePicker:
            let fallback = c.type == ComponentType.datePicker ? "日付" : c.type == ComponentType.timePicker ? "時刻" : "日時"
            let initial = c.string("initial_value").flatMap { $0.isEmpty ? nil : $0 }
            let shown = c.type == ComponentType.dateTimePicker ? initial.map { Self.localDateTime($0) } : initial
            field(shown ?? placeholder(c) ?? fallback, symbol: "calendar")
        case ComponentType.userSelect, ComponentType.channelSelect, ComponentType.mentionableSelect:
            // 既定値は、同期済みのユーザーとチャンネルから名前を引く（新しい取得はしない）。
            let labels = Self.entityLabels(c, people: context?.workspace.people ?? [:], channels: context?.workspace.channels ?? [])
            field(labels.isEmpty ? placeholder(c) ?? "選択してください" : labels.joined(separator: "、"), symbol: "chevron.up.chevron.down")
        case ComponentType.roleSelect:
            Text("この部品にはまだ対応していません").font(.caption).foregroundStyle(.secondary)
        case ComponentType.externalSelect:
            field(selectedLabel(c) ?? placeholder(c) ?? "検索", symbol: "magnifyingglass")
        case ComponentType.fileUpload:
            field("ファイルを選択", symbol: "paperclip")
        default:
            EmptyView()
        }
    }

    @ViewBuilder private func button(_ c: Component) -> some View {
        let label = c.buttonLabel
        if c.int("style") == 5 {
            // 押せない状態（disabled）のリンクボタンは、リンクにせず押せないボタンで出す
            if c.bool("disabled") == true {
                Button(label) {}.buttonStyle(.bordered).controlSize(.small).disabled(true)
            } else if let url = MessageLinks.httpsURL(c.string("url")) {
                Button(label) { openURL(url) }
                    .buttonStyle(.bordered).controlSize(.small)
                    .accessibilityAddTraits(.isLink)
            }
        } else {
            Button(label, role: c.int("style") == 4 ? .destructive : nil) {}
                .buttonStyle(.bordered).controlSize(.small).disabled(true)
                .accessibilityHint("操作は Web 版で行えます")
        }
    }

    private func placeholder(_ c: Component) -> String? {
        c.string("placeholder").flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
    }

    /// dateTimePicker の `initial_value`（UNIX 秒の文字列）を、端末のタイムゾーンの `yyyy-MM-ddTHH:mm` にする（Web と同じ）。
    /// 数値でなければ、そのまま返す。
    static func localDateTime(_ raw: String, timeZone: TimeZone = .current) -> String {
        guard let seconds = Double(raw), seconds.isFinite else { return raw }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = timeZone
        formatter.dateFormat = "yyyy-MM-dd'T'HH:mm"
        return formatter.string(from: Date(timeIntervalSince1970: seconds))
    }

    /// user / channel / mentionable select の既定値（`default_values` の id）の表示名。Web の `EntitySelect` と同じく、
    /// ユーザーは `@user_name`、チャンネルは `#channel_name`（削除済みを除く）、mentionable はユーザーだけ。
    /// 単一選択は最初の 1 件だけ。同期済みのデータで引けない id は出さない（Web でも選択済みに見えない）。
    static func entityLabels(_ c: Component, people: [String: Person], channels: [Channel]) -> [String] {
        guard case .array(let list) = c.fields["default_values"] else { return [] }
        let ids = list.compactMap { raw -> String? in
            if case .object(let object) = raw, case .string(let id) = object["id"] { return id }
            return nil
        }
        let many = (c.int("max_values") ?? 1) > 1
        let labels = (many ? ids : Array(ids.prefix(1))).compactMap { id -> String? in
            if c.type == ComponentType.channelSelect {
                return channels.first { $0.id == id && $0.deleted_at == nil }.map { "#" + $0.channel_name }
            }
            return people[id].map { "@" + $0.user_name }
        }
        return labels
    }

    /// 最初から選ばれている候補の名前。
    private func selectedLabel(_ c: Component) -> String? {
        guard case .array(let list) = c.fields["options"] else { return c.initialOptions.first?.label }
        for raw in list {
            if case .object(let object) = raw, case .bool(true) = object["default"], case .string(let label) = object["label"] { return label }
        }
        return c.initialOptions.first?.label
    }

    static func isSelected(_ option: SelectOption, in c: Component) -> Bool {
        guard case .array(let list) = c.fields["options"] else { return false }
        let defaults = list.compactMap { raw -> String? in
            if case .object(let object) = raw, case .string(let value) = object["value"], case .bool(true) = object["default"] { return value }
            return nil
        }
        // radioGroup は、Web の `initialValues` と同じく最初の既定値だけを選ぶ。チェックボックス系は複数を選べる。
        if c.type == ComponentType.radioGroup { return defaults.first == option.value }
        return defaults.contains(option.value)
    }

    private func choices(_ c: Component, selected: String, unselected: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(c.options.enumerated()), id: \.offset) { _, option in
                let on = Self.isSelected(option, in: c)
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Image(systemName: on ? selected : unselected).foregroundStyle(.secondary).accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 0) {
                        Text([option.emoji, option.label].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " ")).font(.subheadline)
                        if let description = option.description, !description.isEmpty {
                            Text(description).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
                // 候補ごとに、選ばれているかを VoiceOver へ伝える。
                .accessibilityElement(children: .combine)
                .accessibilityValue(on ? "選択済み" : "未選択")
                .accessibilityHint("操作は Web 版で行えます")
            }
        }
        .opacity(0.6)
        .accessibilityElement(children: .contain)
    }

    private func field(_ text: String, symbol: String?, tall: Bool = false) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Text(text).font(.subheadline).foregroundStyle(.secondary).lineLimit(tall ? 4 : 1)
                .frame(maxWidth: .infinity, minHeight: tall ? 56 : nil, alignment: .topLeading)
            if let symbol { Image(systemName: symbol).imageScale(.small).foregroundStyle(.secondary).accessibilityHidden(true) }
        }
        .padding(.horizontal, 10).padding(.vertical, 6)
        .frame(maxWidth: 320, alignment: .leading)
        .background(AppDesign.surface.opacity(0.6), in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(.secondary.opacity(0.25)))
        .opacity(0.6)
        .accessibilityElement(children: .combine)
        .accessibilityHint("操作は Web 版で行えます")
    }
}
