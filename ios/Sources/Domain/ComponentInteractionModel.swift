import Foundation

/// 部品が持つ値。Web の `Value = string | string[] | boolean`。
enum ComponentValue: Hashable, Sendable {
    case text(String)
    case list([String])
    case flag(Bool)

    var json: JSONValue {
        switch self {
        case .text(let value): .string(value)
        case .list(let values): .array(values.map(JSONValue.string))
        case .flag(let value): .bool(value)
        }
    }

    /// 「選ばれていない」値（サーバーの `check_submission` の `empty`）。真偽値は空にならない。
    var isEmpty: Bool {
        switch self {
        case .text(let value): value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        case .list(let values): values.isEmpty
        case .flag: false
        }
    }
}

/// `confirm`（確認ダイアログ）。`style` が `danger` のときは、確認ボタンを破壊的な操作として出す。
struct ComponentConfirm: Hashable, Sendable {
    var title: String
    var text: String
    var confirm: String
    var deny: String
    var isDanger: Bool
}

extension Component {
    var customID: String? {
        guard let id = string("custom_id"), !id.isEmpty else { return nil }
        return id
    }

    /// 入力値を持つ部品か（Web の `isInput`）。
    var isInput: Bool {
        guard customID != nil else { return false }
        switch type {
        case ComponentType.textInput, ComponentType.stringSelect, ComponentType.userSelect, ComponentType.roleSelect,
             ComponentType.mentionableSelect, ComponentType.channelSelect, ComponentType.fileUpload, ComponentType.radioGroup,
             ComponentType.checkboxGroup, ComponentType.checkbox, ComponentType.externalSelect, ComponentType.datePicker,
             ComponentType.timePicker, ComponentType.dateTimePicker: return true
        default: return false
        }
    }

    /// 選択を配列で送る部品か（Web の `multiValue`）。
    var isMultiValue: Bool {
        switch type {
        case ComponentType.stringSelect, ComponentType.userSelect, ComponentType.roleSelect, ComponentType.mentionableSelect,
             ComponentType.channelSelect, ComponentType.externalSelect, ComponentType.checkboxGroup, ComponentType.fileUpload: true
        default: false
        }
    }

    var isDisabled: Bool { bool("disabled") == true }

    var confirmation: ComponentConfirm? {
        guard case .object(let object) = fields["confirm"], case .string(let title) = object["title"],
              case .string(let text) = object["text"], case .string(let confirm) = object["confirm"],
              case .string(let deny) = object["deny"] else { return nil }
        var danger = false
        if case .string("danger") = object["style"] { danger = true }
        return ComponentConfirm(title: title, text: text, confirm: confirm, deny: deny, isDanger: danger)
    }

    /// `options` か `initial_options` の生の値。`default` を見るために、`SelectOption` へ変える前の形で読む。
    fileprivate var rawOptions: (list: [(value: String, isDefault: Bool)], fromInitial: Bool) {
        var key = "options"
        var fromInitial = false
        if fields["options"] == nil { key = "initial_options"; fromInitial = true }
        guard case .array(let list) = fields[key] else { return ([], fromInitial) }
        return (list.prefix(100).compactMap { raw in
            guard case .object(let object) = raw, case .string(let value) = object["value"] else { return nil }
            var isDefault = false
            if case .bool(true) = object["default"] { isDefault = true }
            return (value, isDefault)
        }, fromInitial)
    }

    fileprivate var defaultValueIDs: [String] {
        guard case .array(let list) = fields["default_values"] else { return [] }
        return list.compactMap { raw in
            if case .object(let object) = raw, case .string(let id) = object["id"] { return id }
            return nil
        }
    }

    /// この部品の下にある部品（`components`・`accessory`・`inner`・`actions`・`cards`・グリッドの項目・表のボタン）。
    var children: [Component] {
        var all = components + actions + cards
        if let accessory { all.append(accessory) }
        if let inner { all.append(inner) }
        all += gridRows.flatMap { $0.map(\.component) }
        all += tableRows.flatMap { $0.compactMap(\.button) }
        return all
    }
}

/// 操作部品の状態と送信の規則。Web の `ComponentTree.tsx`（`initialValues`・`hasLabel`・`invoke`）と、
/// サーバーの `check_submission`・`check_value`（`backend/src/apps/ui.rs`）に合わせる。
enum ComponentInteractionModel {
    /// 木を深さ優先でたどった、すべての部品。
    static func walk(_ components: [Component]) -> [Component] {
        components.flatMap { [$0] + walk($0.children) }
    }

    /// 木のどこかに Label があるか。あれば、メッセージにも送信ボタンを付ける。
    static func hasLabel(_ components: [Component]) -> Bool {
        walk(components).contains { $0.type == ComponentType.label }
    }

    /// Label の中の入力の `custom_id`。メッセージでは、これだけを必須の確認の対象にする。
    static func labelledIDs(_ components: [Component]) -> Set<String> {
        Set(walk(components).compactMap { $0.type == ComponentType.label ? $0.inner?.customID : nil })
    }

    /// 文書の初期値。何も選ばれていない単一選択は、値を入れない（空文字を「選んだ値」として送らない）。
    static func initialValues(_ document: ComponentDocument) -> [String: ComponentValue] {
        var values: [String: ComponentValue] = [:]
        for c in walk(document.components) where c.isInput {
            guard let id = c.customID else { continue }
            // 旧形式の select は、選ぶまで値を持たない（Web の `LegacyBlocks` は選んだ値だけを文字列で送る）。
            if c.bool("legacy") == true, c.type == ComponentType.stringSelect { continue }
            switch c.type {
            case ComponentType.textInput: values[id] = .text(c.string("value") ?? "")
            case ComponentType.checkbox: values[id] = .flag(c.bool("default") == true)
            case ComponentType.datePicker, ComponentType.timePicker, ComponentType.dateTimePicker:
                values[id] = .text(c.string("initial_value") ?? "")
            default:
                let (options, fromInitial) = c.rawOptions
                // `initial_options` は、`default` がなくても最初から選ばれている。
                let chosen = options.filter { $0.isDefault || fromInitial }.map(\.value)
                let all = chosen + c.defaultValueIDs
                if c.isMultiValue { values[id] = .list(all) }
                else if let first = all.first { values[id] = .text(first) }
            }
        }
        return values
    }

    /// `invoke` の本文。キーは Web と同じものだけ（サーバーは未知のキーを拒む）。
    /// `values` は現在の全値に、操作した部品の値を上書きする。
    static func body(kind: String, surfaceID: String?, messageID: String?, channelID: String?, actionID: String?,
                     values: [String: ComponentValue], acted: ComponentValue?) -> [String: JSONValue] {
        var merged = values
        if let actionID, let acted { merged[actionID] = acted }
        var body: [String: JSONValue] = ["kind": .string(kind), "values": .object(merged.mapValues(\.json))]
        if let surfaceID { body["surface_id"] = .string(surfaceID) }
        if let messageID { body["message_id"] = .string(messageID) }
        if let channelID { body["channel_id"] = .string(channelID) }
        if let actionID { body["action_id"] = .string(actionID) }
        return body
    }

    /// サーバーが受け付ける `values` の大きさ（JSON にしたバイト数）の上限。
    static let maximumValuesBytes = 32768

    static func exceedsLimit(_ values: [String: ComponentValue]) -> Bool {
        let object = JSONValue.object(values.mapValues(\.json))
        return ((try? JSONEncoder().encode(object).count) ?? 0) > maximumValuesBytes
    }

    // MARK: - 検証

    /// 必須かどうか（サーバーの `check_submission` の `required`）。
    static func isRequired(_ c: Component) -> Bool {
        switch c.type {
        case ComponentType.textInput, ComponentType.radioGroup, ComponentType.fileUpload: c.bool("required") ?? true
        case ComponentType.checkboxGroup: c.bool("required") ?? (c.int("min_values") != 0)
        case ComponentType.stringSelect, ComponentType.userSelect, ComponentType.roleSelect, ComponentType.mentionableSelect,
             ComponentType.channelSelect, ComponentType.externalSelect, ComponentType.datePicker, ComponentType.timePicker,
             ComponentType.dateTimePicker: c.bool("required") ?? false
        default: false
        }
    }

    /// 送信前の検証。`custom_id` ごとの最初のエラーを返す。サーバーと同じ規則で、メッセージ（`labelsOnly`）では
    /// Label の中の入力だけを必須にする。検証に通っても、サーバーが最終的に確かめる。
    static func errors(in document: ComponentDocument, values: [String: ComponentValue], labelsOnly: Bool) -> [String: String] {
        let labelled = labelledIDs(document.components)
        var errors: [String: String] = [:]
        for c in walk(document.components) where c.isInput {
            guard let id = c.customID else { continue }
            let value = values[id]
            if let value, let problem = problem(c, value) { errors[id] = problem; continue }
            if labelsOnly, !labelled.contains(id) { continue }
            if isRequired(c), value?.isEmpty ?? true { errors[id] = "必須の項目です" }
        }
        return errors
    }

    /// 値 1 つの検証（サーバーの `check_value`）。空は「選ばなかった」として、必須の確認に任せる。
    static func problem(_ c: Component, _ value: ComponentValue) -> String? {
        switch c.type {
        case ComponentType.textInput:
            guard case .text(let text) = value else { return "入力を読み取れません" }
            // サーバーは Unicode スカラー値の数で数える（絵文字の ZWJ 連結などで、見た目の文字数とは異なる）。
            let length = text.unicodeScalars.count
            if length > (c.int("max_length") ?? 4000) { return "\(c.int("max_length") ?? 4000) 文字以内で入力してください" }
            if length > 0, length < (c.int("min_length") ?? 0) { return "\(c.int("min_length") ?? 0) 文字以上で入力してください" }
            guard !text.isEmpty else { return nil }
            switch c.string("format") {
            case "number":
                guard let number = Double(text.trimmingCharacters(in: .whitespaces)), number.isFinite else { return "数値で入力してください" }
                if c.bool("decimal") != true, number.rounded(.towardZero) != number { return "整数で入力してください" }
                if let minimum = c.number("min_value"), number < minimum { return "\(format(minimum)) 以上で入力してください" }
                if let maximum = c.number("max_value"), number > maximum { return "\(format(maximum)) 以下で入力してください" }
            case "email":
                let parts = text.split(separator: "@", omittingEmptySubsequences: false)
                guard parts.count == 2, !parts[0].isEmpty, parts[1].contains(".") else { return "メールアドレスの形式で入力してください" }
            case "url":
                guard text.hasPrefix("https://") || text.hasPrefix("http://") else { return "URL の形式で入力してください" }
            default: break
            }
            return nil
        case ComponentType.checkbox:
            if case .flag = value { return nil }
            return "チェックボックスの値が不正です"
        case ComponentType.datePicker, ComponentType.timePicker, ComponentType.dateTimePicker:
            if case .text(let text) = value, text.utf8.count <= 40 { return nil }
            return "日時の値が不正です"
        case ComponentType.radioGroup:
            if case .text = value { return nil }
            return "選択が不正です"
        default:
            // 旧形式の select は、選んだ値を文字列で持つ。
            if c.bool("legacy") == true, case .text = value { return nil }
            guard case .list(let list) = value else { return "選択が不正です" }
            guard !list.isEmpty else { return nil }
            let maximum = c.int("max_values") ?? (c.type == ComponentType.checkboxGroup ? c.options.count : 1)
            if Set(list).count != list.count || list.count > max(1, maximum) { return "選べる数を超えています" }
            if list.count < (c.int("min_values") ?? 1) { return "\(c.int("min_values") ?? 1) 件以上選んでください" }
            return nil
        }
    }

    private static func format(_ number: Double) -> String {
        // `Int` に収まらない値（サーバーが許す大きな境界）は変換でトラップするので、`Double` のまま整形する。
        if let whole = Int(exactly: number) { return String(whole) }
        return number.formatted(.number.grouping(.never).precision(.fractionLength(0...6)))
    }
}
