import SwiftUI
import UniformTypeIdentifiers

// MARK: - テキスト

/// 入力欄。値を持つだけで、自分では送らない（送信ボタンでまとめて送る）。
struct ComponentTextInputView: View {
    let component: Component
    let interaction: ComponentInteraction?
    let enabled: Bool

    private var id: String { component.customID ?? "" }

    var body: some View {
        let c = component
        let maximum = c.int("max_length") ?? 4000
        let text = Binding<String>(
            get: { if case .text(let value)? = interaction?.value(c.customID) { value } else { "" } },
            set: { interaction?.set(id, .text(Self.truncated($0, to: maximum))) })
        VStack(alignment: .leading, spacing: 2) {
            let placeholder = c.string("placeholder") ?? ""
            if c.int("style") == 2 || c.string("format") == "rich" {
                TextField(placeholder, text: text, axis: .vertical).lineLimit(3...8)
            } else {
                TextField(placeholder, text: text).keyboardType(keyboard(c.string("format")))
            }
            if let message = interaction?.fieldErrors[id] { ComponentFieldError(message: message) }
        }
        .textFieldStyle(.plain)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled(c.string("format") != nil && c.string("format") != "text")
        .padding(.horizontal, 10).padding(.vertical, 6)
        .frame(maxWidth: 320, alignment: .leading)
        .background(AppDesign.surface.opacity(0.6), in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(interaction?.fieldErrors[id] == nil ? Color.secondary.opacity(0.25) : .red))
        .disabled(!enabled).opacity(enabled ? 1 : 0.6)
        .accessibilityIdentifier("component-" + id)
    }

    /// サーバーと同じく Unicode スカラー値の数で切り詰める。
    static func truncated(_ text: String, to maximum: Int) -> String {
        guard text.unicodeScalars.count > maximum else { return text }
        var scalars = String.UnicodeScalarView()
        scalars.append(contentsOf: text.unicodeScalars.prefix(maximum))
        return String(scalars)
    }

    /// 数値は、負数と小数点を入れられる配列にする（数字だけのキーパッドでは入れられない）。
    private func keyboard(_ format: String?) -> UIKeyboardType {
        switch format {
        case "number": .numbersAndPunctuation
        case "email": .emailAddress
        case "url": .URL
        default: .default
        }
    }
}

// MARK: - 日付・時刻

/// 日付・時刻・日時。値は、日付が `yyyy-MM-dd`、時刻が `HH:mm`、日時が UNIX 秒の文字列（Web と同じ）。
/// 未設定（空）を表せるよう、設定してからピッカーを出す。
struct ComponentDateView: View {
    let component: Component
    let interaction: ComponentInteraction?
    let deferred: Bool
    /// 欄の操作。まとめて送らない欄でも、送信中に入力を続けられる（送るボタンだけ送信中は無効）。
    let enabled: Bool
    let busy: Bool
    let run: (@escaping @MainActor () -> Void) -> Void

    private var id: String { component.customID ?? "" }

    var body: some View {
        let c = component
        let raw: String = { if case .text(let value)? = interaction?.value(c.customID) { value } else { "" } }()
        let date = Self.date(raw, type: c.type)
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 8) {
                if let date {
                    DatePicker(c.string("label") ?? title, selection: Binding(get: { date }, set: { interaction?.set(id, .text(Self.string($0, type: c.type))) }),
                               displayedComponents: components(c.type))
                        .labelsHidden().disabled(!enabled)
                    Button("解除") { interaction?.set(id, .text("")) }.font(.caption).disabled(!enabled)
                } else {
                    Button { interaction?.set(id, .text(Self.string(.now, type: c.type))) } label: {
                        ComponentFieldBox(text: c.string("placeholder").flatMap { $0.isEmpty ? nil : $0 } ?? title + "を設定", symbol: "calendar", enabled: enabled)
                    }
                    .buttonStyle(.plain).disabled(!enabled)
                }
                if !deferred {
                    Button("送信") {
                        run { Task { await interaction?.invoke(actionID: c.customID, value: .text(raw)) } }
                    }
                    .buttonStyle(.bordered).controlSize(.small).disabled(!enabled || raw.isEmpty || busy)
                }
            }
            if let message = interaction?.fieldErrors[id] { ComponentFieldError(message: message) }
        }
        .accessibilityIdentifier("component-" + id)
    }

    private var title: String {
        component.type == ComponentType.datePicker ? "日付" : component.type == ComponentType.timePicker ? "時刻" : "日時"
    }

    private func components(_ type: Int) -> DatePickerComponents {
        type == ComponentType.datePicker ? .date : type == ComponentType.timePicker ? .hourAndMinute : [.date, .hourAndMinute]
    }

    /// 端末の暦や言語に左右されないよう、グレゴリオ暦・`en_US_POSIX` で読み書きする。
    private static func formatter(_ format: String) -> DateFormatter {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.timeZone = .current
        formatter.dateFormat = format
        return formatter
    }

    static func date(_ raw: String, type: Int) -> Date? {
        guard !raw.isEmpty else { return nil }
        switch type {
        case ComponentType.datePicker: return formatter("yyyy-MM-dd").date(from: raw)
        case ComponentType.timePicker: return formatter("HH:mm").date(from: raw)
        default: return Double(raw).flatMap { $0.isFinite ? Date(timeIntervalSince1970: $0) : nil }
        }
    }

    static func string(_ date: Date, type: Int) -> String {
        switch type {
        case ComponentType.datePicker: return formatter("yyyy-MM-dd").string(from: date)
        case ComponentType.timePicker: return formatter("HH:mm").string(from: date)
        // 分の単位（`datetime-local` と同じ）。
        default: return String(Int((date.timeIntervalSince1970 / 60).rounded(.down)) * 60)
        }
    }
}

// MARK: - ユーザー・チャンネル

/// user / channel / mentionable select。候補は同期済みのユーザーとチャンネルから作り、新しい取得はしない（Web の `EntitySelect`）。
struct ComponentEntitySelectView: View {
    let component: Component
    let interaction: ComponentInteraction?
    let enabled: Bool
    let choose: (ComponentValue) -> Void
    @Environment(\.componentContext) private var context
    @State private var presenting = false

    private var id: String { component.customID ?? "" }
    static let maximumCandidates = 500

    var body: some View {
        let c = component
        let chosen: [String] = { if case .list(let list)? = interaction?.value(c.customID) { list } else { [] } }()
        let options = candidates()
        let labels = ComponentControlView.entityLabels(ids: chosen, type: c.type, people: context?.workspace.people ?? [:],
                                                       channels: context?.workspace.channels ?? [])
        VStack(alignment: .leading, spacing: 2) {
            Button { presenting = true } label: {
                ComponentFieldBox(text: labels.isEmpty ? c.string("placeholder") ?? "選択してください" : labels.joined(separator: "、"),
                                  symbol: "chevron.up.chevron.down", enabled: enabled)
            }
            .buttonStyle(.plain).disabled(!enabled)
            if let message = interaction?.fieldErrors[id] { ComponentFieldError(message: message) }
        }
        .sheet(isPresented: $presenting) {
            ComponentOptionPicker(title: c.string("placeholder") ?? "選択", options: options, chosen: chosen,
                                  maximum: max(1, c.int("max_values") ?? 1)) { choose(.list($0)) }
        }
        .accessibilityIdentifier("component-" + id)
    }

    /// ユーザーは `@user_name`、チャンネルは `#channel_name`（削除済みとDMを除く）。mentionable はユーザーだけ。
    private func candidates() -> [SelectOption] {
        guard let workspace = context?.workspace else { return [] }
        if component.type == ComponentType.channelSelect {
            return workspace.channels.filter { $0.deleted_at == nil && !$0.is_dm }.prefix(Self.maximumCandidates)
                .map { SelectOption(label: "#" + $0.channel_name, value: $0.id, description: nil, emoji: nil) }
        }
        return workspace.people.values.sorted { $0.user_name.localizedStandardCompare($1.user_name) == .orderedAscending }
            .prefix(Self.maximumCandidates).map { SelectOption(label: "@" + $0.user_name, value: $0.id, description: nil, emoji: nil) }
    }
}

/// 候補を検索して選ぶシート。単一選択は選んだら閉じ、複数選択は「完了」で閉じる。
struct ComponentOptionPicker: View {
    let title: String
    let options: [SelectOption]
    let chosen: [String]
    let maximum: Int
    let apply: ([String]) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var selection: [String]

    init(title: String, options: [SelectOption], chosen: [String], maximum: Int, apply: @escaping ([String]) -> Void) {
        self.title = title
        self.options = options
        self.chosen = chosen
        self.maximum = maximum
        self.apply = apply
        _selection = State(initialValue: chosen)
    }

    var body: some View {
        NavigationStack {
            let shown = query.isEmpty ? options : options.filter { $0.label.localizedCaseInsensitiveContains(query) }
            List(Array(shown.enumerated()), id: \.offset) { _, option in
                let on = selection.contains(option.value)
                Button {
                    if maximum == 1 {
                        apply(on ? [] : [option.value])
                        dismiss()
                    } else if on {
                        selection.removeAll { $0 == option.value }
                    } else if selection.count < maximum {
                        selection.append(option.value)
                    }
                } label: {
                    HStack {
                        Text(option.label)
                        Spacer()
                        if on { Image(systemName: "checkmark").foregroundStyle(Color.accentColor) }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
            .overlay { if shown.isEmpty { ContentUnavailableView("候補がありません", systemImage: "magnifyingglass") } }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "検索")
            .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("閉じる") { dismiss() } }
                if maximum > 1 {
                    ToolbarItem(placement: .confirmationAction) { Button("完了") { apply(selection); dismiss() } }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

// MARK: - 外部の候補

/// ExternalSelect。検索語を 400 ms 待ってから、アプリへ候補を問い合わせる（`kind: "options"`）。
/// 古い検索語の応答は使わない。共有の送信中・エラーには触れない（Web と同じ）。
struct ComponentExternalSelectView: View {
    let component: Component
    let interaction: ComponentInteraction?
    let enabled: Bool
    let choose: (ComponentValue) -> Void
    @State private var presenting = false

    private var id: String { component.customID ?? "" }

    var body: some View {
        let c = component
        let chosen: [String] = { if case .list(let list)? = interaction?.value(c.customID) { list } else { [] } }()
        let names = chosen.map { label($0) }
        VStack(alignment: .leading, spacing: 2) {
            Button { presenting = true } label: {
                ComponentFieldBox(text: names.isEmpty ? c.string("placeholder") ?? "検索" : names.joined(separator: "、"),
                                  symbol: "magnifyingglass", enabled: enabled)
            }
            .buttonStyle(.plain).disabled(!enabled)
            if let message = interaction?.fieldErrors[id] { ComponentFieldError(message: message) }
        }
        .sheet(isPresented: $presenting) {
            ExternalSelectSheet(component: c, interaction: interaction, chosen: chosen.map { SelectOption(label: label($0), value: $0, description: nil, emoji: nil) },
                                maximum: max(1, c.int("max_values") ?? 1)) { options in
                // 名前は値ごとに控える。確認を「やめる」にしても、値と名前は食い違わない。
                for option in options { interaction?.setOptionLabel(id, value: option.value, label: option.label) }
                choose(.list(options.map(\.value)))
            }
        }
        .accessibilityIdentifier("component-" + id)
    }

    private func label(_ value: String) -> String {
        interaction?.optionLabel(id, value: value) ?? component.initialOptions.first { $0.value == value }?.label ?? value
    }
}

private struct ExternalSelectSheet: View {
    let component: Component
    let interaction: ComponentInteraction?
    let maximum: Int
    let apply: ([SelectOption]) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var options: [SelectOption]
    /// 選んだ候補。検索語が変わって候補が入れ替わっても残す。
    @State private var selection: [SelectOption]

    init(component: Component, interaction: ComponentInteraction?, chosen: [SelectOption], maximum: Int, apply: @escaping ([SelectOption]) -> Void) {
        self.component = component
        self.interaction = interaction
        self.maximum = maximum
        self.apply = apply
        _options = State(initialValue: component.initialOptions)
        _selection = State(initialValue: chosen)
    }

    /// サーバーが受け付ける検索語の長さ（`backend/domains/apps/src/ui.rs`）。
    static let maximumQueryLength = 100

    var body: some View {
        NavigationStack {
            List {
                if maximum == 1, !selection.isEmpty {
                    Button("選択を外す") { apply([]); dismiss() }
                }
                // 選んだ項目は、今の検索結果になくても出して、外せるようにする。
                let hidden = selection.filter { chosen in !options.contains { $0.value == chosen.value } }
                ForEach(Array((hidden + options).enumerated()), id: \.offset) { _, option in
                    let on = selection.contains { $0.value == option.value }
                    Button {
                        if maximum == 1 {
                            apply([option])
                            dismiss()
                        } else if on {
                            selection.removeAll { $0.value == option.value }
                        } else if selection.count < maximum {
                            selection.append(option)
                        }
                    } label: {
                        HStack {
                            VStack(alignment: .leading) {
                                Text(option.label)
                                if let description = option.description, !description.isEmpty {
                                    Text(description).font(.caption).foregroundStyle(.secondary)
                                }
                            }
                            Spacer()
                            if on { Image(systemName: "checkmark").foregroundStyle(Color.accentColor) }
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(on ? .isSelected : [])
                }
            }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "検索")
            .navigationTitle(component.string("placeholder") ?? "検索").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("閉じる") { dismiss() } }
                if maximum > 1 {
                    ToolbarItem(placement: .confirmationAction) { Button("完了") { apply(selection); dismiss() } }
                }
            }
            // 検索語が変わるたびに前の待ちと問い合わせを取り消し、最後の語だけを問い合わせる。シートが閉じれば取り消される。
            .task(id: query) {
                let term = ComponentTextInputView.truncated(query, to: Self.maximumQueryLength)
                guard term.unicodeScalars.count >= (component.int("min_query_length") ?? 3) else { return }
                do { try await Task.sleep(for: .milliseconds(400)) } catch { return }
                guard let id = component.customID, let found = await interaction?.searchOptions(actionID: id, query: term),
                      !Task.isCancelled else { return }
                options = found
            }
        }
        .presentationDetents([.medium, .large])
    }
}

// MARK: - ファイル

/// FileUpload。選んだファイルを上げ、添付の ID を値にする（送信でまとめて送る）。
struct ComponentFileUploadView: View {
    let component: Component
    let interaction: ComponentInteraction?
    let enabled: Bool
    @State private var importing = false

    private var id: String { component.customID ?? "" }

    var body: some View {
        let c = component
        let maximum = max(1, c.int("max_values") ?? 1)
        let uploading = interaction?.uploading.contains(id) == true
        let names = interaction?.uploadNames[id] ?? []
        VStack(alignment: .leading, spacing: 2) {
            Button { importing = true } label: {
                ComponentFieldBox(text: uploading ? "アップロード中…" : names.isEmpty ? "ファイルを選択" : names.joined(separator: "、"),
                                  symbol: "paperclip", enabled: enabled && !uploading)
            }
            .buttonStyle(.plain).disabled(!enabled || uploading)
            if let message = interaction?.uploadErrors[id] ?? interaction?.fieldErrors[id] { ComponentFieldError(message: message) }
        }
        .fileImporter(isPresented: $importing, allowedContentTypes: Self.types(c), allowsMultipleSelection: maximum > 1) { result in
            guard case .success(let urls) = result, !urls.isEmpty else { return }
            Task { await interaction?.upload(id: id, urls: urls, maximum: maximum) }
        }
        .accessibilityIdentifier("component-" + id)
    }

    /// `file_types`（`image`・`video`・`audio` か拡張子）を、選べる種類にする。なければ、すべて。
    static func types(_ c: Component) -> [UTType] {
        guard case .array(let list) = c.fields["file_types"] else { return [.item] }
        let types = list.compactMap { raw -> UTType? in
            guard case .string(let name) = raw else { return nil }
            switch name {
            case "image": return .image
            case "video": return .movie
            case "audio": return .audio
            default: return UTType(filenameExtension: name.trimmingCharacters(in: CharacterSet(charactersIn: ".*")))
            }
        }
        return types.isEmpty ? [.item] : types
    }
}
