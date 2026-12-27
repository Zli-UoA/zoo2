import Foundation

/// メッセージ部品（Discord Components V2 形式、docs/apps.md「メッセージ部品」）の型と読み取り。
/// 読み方は Web の `frontend/src/components/chat/components/parse.ts` と同じ。形が崩れていれば nil を返し、
/// 呼び出し側は本文を表示する。知らない type は「未対応の部品」として扱う。
public enum ComponentType {
    public static let actionRow = 1, button = 2, stringSelect = 3, textInput = 4, userSelect = 5, roleSelect = 6
    public static let mentionableSelect = 7, channelSelect = 8, section = 9, textDisplay = 10, thumbnail = 11
    public static let mediaGallery = 12, file = 13, separator = 14, container = 17, label = 18, fileUpload = 19
    public static let radioGroup = 21, checkboxGroup = 22, checkbox = 23
    public static let unsupported = 1000, externalSelect = 1001, overflow = 1002, datePicker = 1003, timePicker = 1004
    public static let dateTimePicker = 1005, video = 1008, table = 1009, alert = 1010, card = 1011, carousel = 1012
    public static let chart = 1013, grid = 1014, plan = 1015, taskCard = 1016
}

public struct SelectOption: Hashable, Sendable {
    public var label: String
    public var value: String
    public var description: String?
    public var emoji: String?

    public init(label: String, value: String, description: String?, emoji: String?) {
        self.label = label
        self.value = value
        self.description = description
        self.emoji = emoji
    }
}

public struct TableCell: Hashable, Sendable {
    public var text: String
    public var number: Double?
    public var button: Component?
}

public struct GridCell: Hashable, Sendable {
    public var width: Double?
    public var align: String?
    public var component: Component
}

public struct ComponentTask: Hashable, Sendable {
    public var title: String
    public var status: String
    public var details: String?
    public var output: String?
    public var sources: [Source]

    public struct Source: Hashable, Sendable {
        public var url: String
        public var text: String
    }
}

public struct ChartPoint: Hashable, Sendable {
    public var label: String
    public var value: Double

    public init(label: String, value: Double) {
        self.label = label
        self.value = value
    }
}

public struct ChartSeries: Hashable, Sendable {
    public var name: String
    public var data: [ChartPoint]
}

/// 部品 1 つ。フィールドは Discord と同じ名前で、使う型ごとに一部だけを持つ。
/// 入れ子（`components`・`accessory`・`component`・`actions`・`cards`）と、表・グリッドの中の部品は読み込み時に整える。
public struct Component: Hashable, Sendable {
    public var type: Int
    public var fields: [String: JSONValue]
    public var components: [Component] = []
    public var actions: [Component] = []
    public var cards: [Component] = []
    public var tableRows: [[TableCell]] = []
    public var gridRows: [[GridCell]] = []
    // 再帰する値型は配列を介して持つ。
    private var accessoryList: [Component] = []
    private var innerList: [Component] = []

    public init(type: Int, fields: [String: JSONValue] = [:]) {
        self.type = type
        self.fields = fields
    }

    /// Section の右側の部品（Thumbnail かボタン）。
    public var accessory: Component? {
        get { accessoryList.first }
        set { accessoryList = newValue.map { [$0] } ?? [] }
    }

    /// Label の中の部品。
    public var inner: Component? {
        get { innerList.first }
        set { innerList = newValue.map { [$0] } ?? [] }
    }

    public func string(_ key: String) -> String? {
        if case .string(let value) = fields[key] { return value }
        return nil
    }

    public func number(_ key: String) -> Double? {
        if case .number(let value) = fields[key] { return value }
        return nil
    }

    public func int(_ key: String) -> Int? {
        number(key).flatMap { Int(exactly: $0) }
    }

    public func bool(_ key: String) -> Bool? {
        if case .bool(let value) = fields[key] { return value }
        return nil
    }

    /// `{ "url": "..." }` の形の URL。
    public func mediaURL(_ key: String) -> String? {
        if case .object(let object) = fields[key], case .string(let url) = object["url"] { return url }
        return nil
    }

    public var content: String? { string("content") }

    /// `emoji.name` と `label` をつなげた表示名。
    public var buttonLabel: String {
        [Self.emojiName(fields["emoji"]), string("label")].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " ")
    }

    public var options: [SelectOption] { Self.options(fields["options"]) }
    public var initialOptions: [SelectOption] { Self.options(fields["initial_options"]) }

    public var galleryItems: [(url: String?, description: String?, spoiler: Bool)] {
        guard case .array(let items) = fields["items"] else { return [] }
        return items.compactMap { raw in
            guard case .object(let item) = raw else { return nil }
            var url: String?
            if case .object(let media) = item["media"], case .string(let value) = media["url"] { url = value }
            var description: String?
            if case .string(let value) = item["description"] { description = value }
            var spoiler = false
            if case .bool(let value) = item["spoiler"] { spoiler = value }
            return (url, description, spoiler)
        }
    }

    public var segments: [ChartPoint] { Self.points(fields["segments"], max: 50) }
    public var categories: [String] {
        guard case .array(let values) = fields["categories"] else { return [] }
        // サーバーは件数を制限しない（部品全体の上限だけ）ので、データ点が参照するカテゴリを落とさない。
        return values.compactMap { if case .string(let value) = $0 { value } else { nil } }
    }
    /// サーバー（`crates/zoo-components/src/validate.rs`）が受け付ける系列の最大数。
    public static let maximumChartSeries = 12
    public var series: [ChartSeries] {
        guard case .array(let list) = fields["series"] else { return [] }
        return list.prefix(Self.maximumChartSeries).compactMap { raw in
            guard case .object(let object) = raw else { return nil }
            var name = ""
            if case .string(let value) = object["name"] { name = value }
            return ChartSeries(name: name, data: Self.points(object["data"], max: 200))
        }
    }

    public var tasks: [ComponentTask] {
        guard case .array(let list) = fields["tasks"] else { return [] }
        return list.prefix(100).compactMap { raw in
            guard case .object(let object) = raw else { return nil }
            return Self.task(object)
        }
    }

    /// TaskCard は、部品そのものが Task の形で届く。
    public var asTask: ComponentTask { Self.task(fields) }

    private static func task(_ object: [String: JSONValue]) -> ComponentTask {
        func text(_ key: String) -> String? { if case .string(let value) = object[key] { value } else { nil } }
        var sources: [ComponentTask.Source] = []
        if case .array(let list) = object["sources"] {
            for raw in list {
                guard case .object(let item) = raw, case .string(let url) = item["url"] else { continue }
                var label = url
                if case .string(let value) = item["text"] { label = value }
                sources.append(.init(url: url, text: label))
            }
        }
        return ComponentTask(title: text("title") ?? "", status: text("status") ?? "", details: text("details"),
                             output: text("output"), sources: sources)
    }

    private static func points(_ value: JSONValue?, max: Int) -> [ChartPoint] {
        guard case .array(let list) = value else { return [] }
        return list.prefix(max).compactMap { raw in
            guard case .object(let object) = raw, case .number(let number) = object["value"], number.isFinite else { return nil }
            var label = ""
            if case .string(let text) = object["label"] { label = text }
            return ChartPoint(label: label, value: number)
        }
    }

    private static func options(_ value: JSONValue?) -> [SelectOption] {
        guard case .array(let list) = value else { return [] }
        return list.prefix(100).compactMap { raw in
            guard case .object(let object) = raw, case .string(let label) = object["label"],
                  case .string(let value) = object["value"] else { return nil }
            var description: String?
            if case .string(let text) = object["description"] { description = text }
            return SelectOption(label: label, value: value, description: description, emoji: emojiName(object["emoji"]))
        }
    }

    private static func emojiName(_ value: JSONValue?) -> String? {
        if case .object(let emoji) = value, case .string(let name) = emoji["name"] { return name }
        return nil
    }

}

public struct ComponentDocument: Hashable, Sendable {
    public var flags: Int
    public var components: [Component]

    public init(flags: Int, components: [Component]) {
        self.flags = flags
        self.components = components
    }

    /// 本文を隠して部品だけを表示するか。
    public var hidesContent: Bool { flags & MessageComponents.isComponentsV2 != 0 }
}

public enum MessageComponents {
    public static let isComponentsV2 = 1 << 15
    public static let maximumDepth = 8
    public static let maximumComponents = 500

    private static let names: [String: Int] = [
        "action_row": 1, "button": 2, "string_select": 3, "text_input": 4, "user_select": 5, "role_select": 6,
        "mentionable_select": 7, "channel_select": 8, "section": 9, "text_display": 10, "thumbnail": 11,
        "media_gallery": 12, "file": 13, "separator": 14, "container": 17, "label": 18, "file_upload": 19,
        "radio_group": 21, "checkbox_group": 22, "checkbox": 23,
    ]

    /// 変換済みの JSON から部品の階層を作る。
    public static func parseDecoded(_ value: JSONValue?) -> ComponentDocument? {
        guard case .object(let object) = value, case .array(let list) = object["components"],
              list.count <= maximumComponents else { return nil }
        let components = list.compactMap { normalize($0, depth: 0) }
        guard !components.isEmpty else { return nil }
        var flags = 0
        if case .number(let raw) = object["flags"], raw.isFinite, abs(raw) < 4_294_967_296 { flags = Int(raw.rounded(.towardZero)) }
        return ComponentDocument(flags: flags, components: components)
    }

    /// `0xRRGGBB`。範囲外や整数でないものは nil。
    public static func accent(_ value: Component?, key: String = "accent_color") -> UInt32? {
        guard let number = value?.int(key), (0...0xFFFFFF).contains(number) else { return nil }
        return UInt32(number)
    }

    private static func normalize(_ value: JSONValue?, depth: Int) -> Component? {
        guard case .object(let raw) = value, depth <= maximumDepth else { return nil }
        let type: Int
        switch raw["type"] {
        case .number(let number)?:
            guard let exact = Int(exactly: number) else { return nil }
            type = exact
        case .string(let name)?:
            guard let known = names[name] else { return nil }
            type = known
        default: return nil
        }
        var component = Component(type: type, fields: raw)
        func list(_ key: String) -> [Component] {
            guard case .array(let values) = raw[key] else { return [] }
            return values.compactMap { normalize($0, depth: depth + 1) }
        }
        component.components = list("components")
        component.actions = list("actions")
        component.cards = list("cards")
        if raw["accessory"] != nil { component.accessory = normalize(raw["accessory"], depth: depth + 1) }
        if raw["component"] != nil { component.inner = normalize(raw["component"], depth: depth + 1) }
        if type == ComponentType.table { component.tableRows = tableRows(raw["rows"], depth: depth) }
        if type == ComponentType.grid { component.gridRows = gridRows(raw["rows"], depth: depth) }
        return component
    }

    private static func tableRows(_ value: JSONValue?, depth: Int) -> [[TableCell]] {
        guard case .array(let rows) = value else { return [] }
        return rows.prefix(1000).compactMap { raw in
            guard case .array(let cells) = raw else { return nil }
            return cells.prefix(50).map { cell in
                guard case .object(let object) = cell else { return TableCell(text: "") }
                var parsed = TableCell(text: "")
                if case .string(let text) = object["text"] { parsed.text = text }
                if case .number(let number) = object["number"], number.isFinite { parsed.number = number }
                if object["button"] != nil { parsed.button = normalize(object["button"], depth: depth + 1) }
                return parsed
            }
        }
    }

    private static func gridRows(_ value: JSONValue?, depth: Int) -> [[GridCell]] {
        guard case .array(let rows) = value else { return [] }
        return rows.prefix(100).compactMap { raw in
            guard case .array(let items) = raw else { return nil }
            return items.prefix(12).compactMap { item in
                guard case .object(let object) = item, let component = normalize(object["component"], depth: depth + 1) else { return nil }
                var parsed = GridCell(component: component)
                if case .number(let width) = object["width"], width.isFinite { parsed.width = width }
                if case .string(let align) = object["align"] { parsed.align = align }
                return parsed
            }
        }
    }
}

extension TableCell {
    public init(text: String) { self.init(text: text, number: nil, button: nil) }
}

extension GridCell {
    public init(component: Component) { self.init(width: nil, align: nil, component: component) }
}
