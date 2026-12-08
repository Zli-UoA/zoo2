import Foundation

/// メッセージ部品（Discord Components V2 形式、docs/apps.md「メッセージ部品」）の型と読み取り。
/// 読み方は Web の `frontend/src/components/chat/components/parse.ts` と同じ。形が崩れていれば nil を返し、
/// 呼び出し側は本文を表示する。知らない type は「未対応の部品」として扱う。
enum ComponentType {
    static let actionRow = 1, button = 2, stringSelect = 3, textInput = 4, userSelect = 5, roleSelect = 6
    static let mentionableSelect = 7, channelSelect = 8, section = 9, textDisplay = 10, thumbnail = 11
    static let mediaGallery = 12, file = 13, separator = 14, container = 17, label = 18, fileUpload = 19
    static let radioGroup = 21, checkboxGroup = 22, checkbox = 23
    static let unsupported = 1000, externalSelect = 1001, overflow = 1002, datePicker = 1003, timePicker = 1004
    static let dateTimePicker = 1005, video = 1008, table = 1009, alert = 1010, card = 1011, carousel = 1012
    static let chart = 1013, grid = 1014, plan = 1015, taskCard = 1016
}

struct SelectOption: Hashable, Sendable {
    var label: String
    var value: String
    var description: String?
    var emoji: String?
}

struct TableCell: Hashable, Sendable {
    var text: String
    var number: Double?
    var button: Component?
}

struct GridCell: Hashable, Sendable {
    var width: Double?
    var align: String?
    var component: Component
}

struct ComponentTask: Hashable, Sendable {
    var title: String
    var status: String
    var details: String?
    var output: String?
    var sources: [Source]

    struct Source: Hashable, Sendable {
        var url: String
        var text: String
    }
}

struct ChartPoint: Hashable, Sendable {
    var label: String
    var value: Double
}

struct ChartSeries: Hashable, Sendable {
    var name: String
    var data: [ChartPoint]
}

/// 部品 1 つ。フィールドは Discord と同じ名前で、使う型ごとに一部だけを持つ。
/// 入れ子（`components`・`accessory`・`component`・`actions`・`cards`）と、表・グリッドの中の部品は読み込み時に整える。
struct Component: Hashable, Sendable {
    var type: Int
    var fields: [String: JSONValue]
    var components: [Component] = []
    var actions: [Component] = []
    var cards: [Component] = []
    var tableRows: [[TableCell]] = []
    var gridRows: [[GridCell]] = []
    // 再帰する値型は配列を介して持つ。
    private var accessoryList: [Component] = []
    private var innerList: [Component] = []

    init(type: Int, fields: [String: JSONValue] = [:]) {
        self.type = type
        self.fields = fields
    }

    /// Section の右側の部品（Thumbnail かボタン）。
    var accessory: Component? {
        get { accessoryList.first }
        set { accessoryList = newValue.map { [$0] } ?? [] }
    }

    /// Label の中の部品。
    var inner: Component? {
        get { innerList.first }
        set { innerList = newValue.map { [$0] } ?? [] }
    }

    func string(_ key: String) -> String? {
        if case .string(let value) = fields[key] { return value }
        return nil
    }

    func number(_ key: String) -> Double? {
        if case .number(let value) = fields[key] { return value }
        return nil
    }

    func int(_ key: String) -> Int? {
        number(key).flatMap { Int(exactly: $0) }
    }

    func bool(_ key: String) -> Bool? {
        if case .bool(let value) = fields[key] { return value }
        return nil
    }

    /// `{ "url": "..." }` の形の URL。
    func mediaURL(_ key: String) -> String? {
        if case .object(let object) = fields[key], case .string(let url) = object["url"] { return url }
        return nil
    }

    var content: String? { string("content") }

    /// `emoji.name` と `label` をつなげた表示名。
    var buttonLabel: String {
        [Self.emojiName(fields["emoji"]), string("label")].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " ")
    }

    var options: [SelectOption] { Self.options(fields["options"]) }
    var initialOptions: [SelectOption] { Self.options(fields["initial_options"]) }

    var galleryItems: [(url: String?, description: String?, spoiler: Bool)] {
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

    var segments: [ChartPoint] { Self.points(fields["segments"], max: 50) }
    var categories: [String] {
        guard case .array(let values) = fields["categories"] else { return [] }
        // サーバーは件数を制限しない（部品全体の上限だけ）ので、データ点が参照するカテゴリを落とさない。
        return values.compactMap { if case .string(let value) = $0 { value } else { nil } }
    }
    /// サーバー（`crates/zoo-components/src/validate.rs`）が受け付ける系列の最大数。
    static let maximumChartSeries = 12
    var series: [ChartSeries] {
        guard case .array(let list) = fields["series"] else { return [] }
        return list.prefix(Self.maximumChartSeries).compactMap { raw in
            guard case .object(let object) = raw else { return nil }
            var name = ""
            if case .string(let value) = object["name"] { name = value }
            return ChartSeries(name: name, data: Self.points(object["data"], max: 200))
        }
    }

    var tasks: [ComponentTask] {
        guard case .array(let list) = fields["tasks"] else { return [] }
        return list.prefix(100).compactMap { raw in
            guard case .object(let object) = raw else { return nil }
            return Self.task(object)
        }
    }

    /// TaskCard は、部品そのものが Task の形で届く。
    var asTask: ComponentTask { Self.task(fields) }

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

struct ComponentDocument: Hashable, Sendable {
    var flags: Int
    var components: [Component]

    /// 本文を隠して部品だけを表示するか。
    var hidesContent: Bool { flags & MessageComponents.isComponentsV2 != 0 }
}

enum MessageComponents {
    static let isComponentsV2 = 1 << 15
    static let maximumDepth = 8
    static let maximumComponents = 500

    private static let names: [String: Int] = [
        "action_row": 1, "button": 2, "string_select": 3, "text_input": 4, "user_select": 5, "role_select": 6,
        "mentionable_select": 7, "channel_select": 8, "section": 9, "text_display": 10, "thumbnail": 11,
        "media_gallery": 12, "file": 13, "separator": 14, "container": 17, "label": 18, "file_upload": 19,
        "radio_group": 21, "checkbox_group": 22, "checkbox": 23,
    ]

    /// 保存した JSON（文字列か値）を読む。読めなければ nil。
    static func parse(_ value: JSONValue?) -> ComponentDocument? {
        guard case .object(let object) = MessageCards.decode(value), case .array(let list) = object["components"],
              list.count <= maximumComponents else { return nil }
        let components = list.compactMap { normalize($0, depth: 0) }
        guard !components.isEmpty else { return nil }
        var flags = 0
        if case .number(let raw) = object["flags"], raw.isFinite, abs(raw) < 4_294_967_296 { flags = Int(raw.rounded(.towardZero)) }
        return ComponentDocument(flags: flags, components: components)
    }

    /// `0xRRGGBB`。範囲外や整数でないものは nil。
    static func accent(_ value: Component?, key: String = "accent_color") -> UInt32? {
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
    init(text: String) { self.init(text: text, number: nil, button: nil) }
}

extension GridCell {
    init(component: Component) { self.init(width: nil, align: nil, component: component) }
}

/// グラフの横軸ラベルの間引き。データ点には全カテゴリを使い、ラベルだけを表示幅に収まる数にする。
enum ChartAxis {
    /// データ点（棒）の中心の x。`ComponentChartView.plot` の座標と同じ式。
    static func pointX(index: Int, count: Int, width: Double, padding: Double = 4) -> Double {
        padding + (width - 2 * padding) * (Double(index) + 0.5) / Double(max(1, count))
    }

    /// 間引いたラベルの置き場所。`point` は対応するデータ点の中心（目盛りの位置）、`center` はラベルの中心。
    /// ラベルが表示枠からはみ出すときだけ内側へ寄せ、目盛りで対応するデータ点を示す。
    static func placements(indices: [Int], count: Int, width: Double, labelWidth: Double) -> [(index: Int, point: Double, center: Double)] {
        indices.map { index in
            let point = pointX(index: index, count: count, width: width)
            let half = labelWidth / 2
            return (index, point, min(max(point, half), max(half, width - half)))
        }
    }

    /// 表示するラベルの添字（昇順）。幅に収まるなら全て。収まらないときは、先頭と末尾を含めて等間隔に選ぶ。
    static func labelIndices(count: Int, width: Double, minimumLabelWidth: Double) -> [Int] {
        guard count > 0 else { return [] }
        let slots = max(1, Int((width / max(1, minimumLabelWidth)).rounded(.down)))
        if count <= slots { return Array(0..<count) }
        if slots == 1 { return [0] }
        var seen = Set<Int>()
        return (0..<slots).map { Int((Double($0) * Double(count - 1) / Double(slots - 1)).rounded()) }.filter { seen.insert($0).inserted }
    }
}
