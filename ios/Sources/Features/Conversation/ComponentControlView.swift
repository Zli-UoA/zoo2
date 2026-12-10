import SwiftUI

/// 操作部品（ボタン・選択・入力・ピッカー）。Web の `Interactive` / `InteractiveControl`（`ComponentTree.tsx`）と同じ規則で、
/// 送り先のアプリがあるときだけ押せる。ないとき（Webhook・Slack の取り込み・転送カード）は、アプリが渡した値を押せない状態で見せる。
/// リンクボタン（`style` 5）は `url` を開くだけで、送らない。
struct ComponentControlView: View {
    let component: Component
    /// Label の中。入力は送信でまとめて送る。
    var labelled = false
    @Environment(\.openURL) private var openURL
    @Environment(\.componentContext) private var context
    @State private var pending: PendingConfirm?

    /// 開いている確認。文書が変わったら（`generation`）捨てる。
    private struct PendingConfirm {
        var confirm: ComponentConfirm
        var generation: Int
        var action: @MainActor () -> Void
    }

    private var interaction: ComponentInteraction? { context?.interaction }
    private var id: String { component.customID ?? "" }
    /// モーダル・Label の入力欄は送信でまとめて送る。メッセージの選択などは、選んだときに送る。
    private var deferred: Bool { labelled || interaction?.target.submit == true }
    /// アプリが指定した `disabled` と、送り先のアプリがないことは、どこでも無効にする。送信中は、まとめて送る欄以外を無効にする。
    private var enabled: Bool {
        guard let interaction, interaction.canInvoke, !component.isDisabled else { return false }
        return deferred || !interaction.busy
    }

    var body: some View {
        let c = component
        content(c)
            .alert(pending?.confirm.title ?? "", isPresented: Binding(get: { pending != nil }, set: { if !$0 { pending = nil } }),
                   presenting: pending) { pending in
                Button(pending.confirm.confirm, role: pending.confirm.isDanger ? .destructive : nil) {
                    // 文書が更新されていたら、古い値で送る処理は使わない。
                    if pending.generation == interaction?.generation { pending.action() }
                }
                Button(pending.confirm.deny, role: .cancel) {}
            } message: { pending in
                Text(pending.confirm.text)
            }
            .onChange(of: interaction?.generation) { _, _ in pending = nil }
    }

    @ViewBuilder private func content(_ c: Component) -> some View {
        switch c.type {
        case ComponentType.button: button(c)
        case ComponentType.stringSelect, ComponentType.overflow, ComponentType.radioGroup, ComponentType.checkboxGroup:
            ComponentChoiceView(component: c, interaction: interaction, enabled: enabled, deferred: deferred, choose: choose)
        case ComponentType.checkbox:
            let on = interaction?.value(c.customID) == .flag(true) || (interaction == nil && c.bool("default") == true)
            Button { choose(.flag(!on)) } label: {
                Image(systemName: on ? "checkmark.square.fill" : "square").imageScale(.large)
            }
            .buttonStyle(.plain).disabled(!enabled).opacity(enabled ? 1 : 0.6)
            .accessibilityLabel("チェックボックス").accessibilityValue(on ? "オン" : "オフ")
            .accessibilityIdentifier("component-" + id)
        case ComponentType.textInput:
            ComponentTextInputView(component: c, interaction: interaction, enabled: enabled)
        case ComponentType.datePicker, ComponentType.timePicker, ComponentType.dateTimePicker:
            ComponentDateView(component: c, interaction: interaction, deferred: deferred,
                              enabled: interaction?.canInvoke == true && !c.isDisabled, busy: interaction?.busy == true, run: run)
        case ComponentType.userSelect, ComponentType.channelSelect, ComponentType.mentionableSelect:
            ComponentEntitySelectView(component: c, interaction: interaction, enabled: enabled, choose: choose)
        case ComponentType.roleSelect:
            Text("この部品にはまだ対応していません").font(.caption).foregroundStyle(.secondary)
        case ComponentType.externalSelect:
            ComponentExternalSelectView(component: c, interaction: interaction, enabled: enabled, choose: choose)
        case ComponentType.fileUpload:
            ComponentFileUploadView(component: c, interaction: interaction, enabled: enabled && interaction?.target.channelID != nil)
        default:
            EmptyView()
        }
    }

    @ViewBuilder private func button(_ c: Component) -> some View {
        let label = c.buttonLabel
        if c.int("style") == 5 {
            // 押せない状態（disabled）のリンクボタンは、リンクにせず押せないボタンで出す
            if c.isDisabled {
                Button(label) {}.buttonStyle(.bordered).controlSize(.small).disabled(true)
            } else if let url = MessageLinks.httpsURL(c.string("url")) {
                Button(label) { openURL(url) }
                    .buttonStyle(.bordered).controlSize(.small)
                    .accessibilityAddTraits(.isLink)
            }
        } else {
            let style = c.int("style") ?? 2
            Button(label, role: style == 4 ? .destructive : nil) {
                run { Task { await interaction?.invoke(actionID: id, value: .text(c.string("value") ?? "")) } }
            }
            .buttonStyle(.bordered).controlSize(.small)
            .tint(style == 1 ? Color.accentColor : style == 3 ? .green : nil)
            .disabled(!enabled || c.customID == nil)
        }
    }

    /// `confirm` があれば、確認してから実行する。なければ、すぐ実行する。
    private func run(_ action: @escaping @MainActor () -> Void) {
        guard let confirm = component.confirmation, let interaction else { return action() }
        pending = PendingConfirm(confirm: confirm, generation: interaction.generation, action: action)
    }

    private func holdsUntilValid(_ list: [String]) -> Bool {
        // 1 件以上選んでいて下限に届かないときだけ保留する。すべて外した（空）ときは、解除をアプリへ送る（サーバーは空配列を受理する）。
        guard !list.isEmpty else { return false }
        return ComponentInteractionModel.problem(component, .list(list)) != nil
    }

    /// 選んだ値。まとめて送る欄は値を持つだけ。ほかは、確認のあとで値を持ち、送る（「いいえ」なら値を残さない）。
    private func choose(_ value: ComponentValue) {
        guard let interaction else { return }
        if deferred { return interaction.set(id, value) }
        // 複数選択の途中（下限に足りない）は、端末に持つだけで送らない。条件を満たしたときに送る（サーバーは下限未満を拒否する）。
        if case .list(let list) = value, holdsUntilValid(list) { return interaction.set(id, value) }
        run {
            interaction.set(id, value)
            Task { await interaction.invoke(actionID: id, value: value) }
        }
    }
}

// MARK: - 選択（String・Overflow・Radio・Checkbox グループ）

struct ComponentChoiceView: View {
    let component: Component
    let interaction: ComponentInteraction?
    let enabled: Bool
    let deferred: Bool
    let choose: (ComponentValue) -> Void

    private var id: String { component.customID ?? "" }

    var body: some View {
        let c = component
        VStack(alignment: .leading, spacing: 4) {
            switch c.type {
            case ComponentType.radioGroup:
                choices(c, selected: "largecircle.fill.circle", unselected: "circle", multiple: false)
            case ComponentType.checkboxGroup:
                choices(c, selected: "checkmark.square.fill", unselected: "square", multiple: true)
            case ComponentType.stringSelect where (c.int("max_values") ?? 1) > 1:
                choices(c, selected: "checkmark.square.fill", unselected: "square", multiple: true)
            case ComponentType.overflow:
                Menu {
                    ForEach(Array(c.options.enumerated()), id: \.offset) { _, option in
                        Button(optionTitle(option)) { choose(.text(option.value)) }
                    }
                } label: {
                    ComponentFieldBox(text: "…", symbol: "chevron.up.chevron.down", enabled: enabled)
                }
                .disabled(!enabled).accessibilityLabel("その他の操作")
            default:
                menu(c)
            }
            if let message = interaction?.fieldErrors[id] { ComponentFieldError(message: message) }
        }
        .accessibilityIdentifier("component-" + id)
    }

    private func optionTitle(_ option: SelectOption) -> String {
        [option.emoji, option.label].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " ")
    }

    private func menu(_ c: Component) -> some View {
        let options = c.options.isEmpty ? c.initialOptions : c.options
        // 旧形式の select は、選んだ値を文字列で送る（Web の `LegacyBlocks`）。
        let legacy = c.bool("legacy") == true
        let current: String? = {
            switch interaction?.value(c.customID) {
            case .list(let list)?: return list.first
            case .text(let text)?: return text
            default: return nil
            }
        }()
        let title = options.first { $0.value == current }?.label
        return Menu {
            Button("選択しない") { choose(legacy ? .text("") : .list([])) }
            ForEach(Array(options.enumerated()), id: \.offset) { _, option in
                Button(optionTitle(option)) { choose(legacy ? .text(option.value) : .list([option.value])) }
            }
        } label: {
            ComponentFieldBox(text: title ?? c.string("placeholder").flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
                              ?? c.string("label") ?? "選択してください", symbol: "chevron.up.chevron.down", enabled: enabled)
        }
        .disabled(!enabled)
    }

    private func choices(_ c: Component, selected: String, unselected: String, multiple: Bool) -> some View {
        let value = interaction?.value(c.customID)
        let chosen: Set<String> = {
            switch value {
            case .list(let list)?: return Set(list)
            case .text(let text)?: return [text]
            default: return []
            }
        }()
        let maximum = c.int("max_values") ?? (c.type == ComponentType.checkboxGroup ? c.options.count : 1)
        return VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(c.options.enumerated()), id: \.offset) { _, option in
                let on = chosen.contains(option.value)
                // 上限まで選んでいるときは、ほかを選べなくする（サーバーは上限を超えた送信を拒む）。
                let full = multiple && !on && chosen.count >= max(1, maximum)
                Button {
                    if multiple {
                        var list: [String] = []
                        if case .list(let current)? = value { list = current }
                        if on { list.removeAll { $0 == option.value } } else { list.append(option.value) }
                        choose(.list(list))
                    } else {
                        choose(.text(option.value))
                    }
                } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Image(systemName: on ? selected : unselected).foregroundStyle(on ? Color.accentColor : .secondary).accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 0) {
                            Text(optionTitle(option)).font(.subheadline)
                            if let description = option.description, !description.isEmpty {
                                Text(description).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        Spacer(minLength: 0)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!enabled || full)
                .opacity(enabled ? 1 : 0.6)
                .accessibilityElement(children: .combine)
                .accessibilityValue(on ? "選択済み" : "未選択")
                .accessibilityAddTraits(on ? .isSelected : [])
            }
        }
    }
}

// MARK: - 共通の見た目

/// 選択・検索・ファイルなどの入力欄の外枠。
struct ComponentFieldBox: View {
    let text: String
    let symbol: String?
    var enabled = true
    var tall = false

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Text(text).font(.subheadline).foregroundStyle(.secondary).lineLimit(tall ? 4 : 1)
                .frame(maxWidth: .infinity, minHeight: tall ? 56 : nil, alignment: .topLeading)
            if let symbol { Image(systemName: symbol).imageScale(.small).foregroundStyle(.secondary).accessibilityHidden(true) }
        }
        .padding(.horizontal, 10).padding(.vertical, 6)
        .frame(maxWidth: 320, alignment: .leading)
        .background(AppDesign.surface.opacity(0.6), in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(.secondary.opacity(0.25)))
        .opacity(enabled ? 1 : 0.6)
        .contentShape(Rectangle())
    }
}

struct ComponentFieldError: View {
    let message: String
    var body: some View {
        Text(message).font(.caption).foregroundStyle(.red)
    }
}

/// 表示専用の補助。dateTimePicker の `initial_value`（UNIX 秒の文字列）を、端末のタイムゾーンの `yyyy-MM-ddTHH:mm` にする（Web と同じ）。
/// 数値でなければ、そのまま返す。
extension ComponentControlView {
    static func localDateTime(_ raw: String, timeZone: TimeZone = .current) -> String {
        guard let seconds = Double(raw), seconds.isFinite else { return raw }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = Calendar(identifier: .gregorian)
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
        return entityLabels(ids: many ? ids : Array(ids.prefix(1)), type: c.type, people: people, channels: channels)
    }

    static func entityLabels(ids: [String], type: Int, people: [String: Person], channels: [Channel]) -> [String] {
        ids.compactMap { id -> String? in
            if type == ComponentType.channelSelect {
                return channels.first { $0.id == id && $0.deleted_at == nil }.map { "#" + $0.channel_name }
            }
            return people[id].map { "@" + $0.user_name }
        }
    }
}
