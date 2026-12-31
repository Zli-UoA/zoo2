import ZooCore

typealias ComponentType = ZooCore.ComponentType
typealias SelectOption = ZooCore.SelectOption
typealias TableCell = ZooCore.TableCell
typealias GridCell = ZooCore.GridCell
typealias ComponentTask = ZooCore.ComponentTask
typealias ChartPoint = ZooCore.ChartPoint
typealias ChartSeries = ZooCore.ChartSeries
typealias Component = ZooCore.Component
typealias ComponentDocument = ZooCore.ComponentDocument
typealias MessageComponents = ZooCore.MessageComponents

extension MessageComponents {
    static func parse(_ value: JSONValue?) -> ComponentDocument? {
        parseDecoded(MessageCards.decode(value))
    }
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
