import SwiftUI

/// 依存を増やさない簡単なグラフ（棒・折れ線・面は線と図形、円は割合の帯）。Web の `Chart` と同じ計算で、SwiftUI Charts は使わない。
struct ComponentChartView: View {
    let component: Component
    private static let colors: [Color] = [
        Color(rgb: 0xF59E0B), Color(rgb: 0x3B82F6), Color(rgb: 0x10B981), Color(rgb: 0xEF4444), Color(rgb: 0x8B5CF6),
    ]

    private func color(_ index: Int) -> Color { Self.colors[index % Self.colors.count] }

    var body: some View {
        let c = component
        let title = c.string("title") ?? ""
        VStack(alignment: .leading, spacing: 4) {
            if !title.isEmpty { Text(title).font(.body.weight(.medium)) }
            if c.string("chart_type") == "pie" { pie(c) } else { plot(c) }
        }
        .frame(maxWidth: 384, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title)
        .accessibilityValue(summary(c))
        .accessibilityIdentifier("component-chart")
    }

    private func summary(_ c: Component) -> String {
        if c.string("chart_type") == "pie" { return c.segments.map { "\($0.label) \(Self.format($0.value))" }.joined(separator: "、") }
        return c.series.map { series in
            series.name + "：" + series.data.map { "\($0.label) \(Self.format($0.value))" }.joined(separator: "、")
        }.joined(separator: "。")
    }

    static func format(_ value: Double) -> String {
        value.rounded() == value && abs(value) < 1e15 ? String(Int(value)) : String(value)
    }

    private func pie(_ c: Component) -> some View {
        let segments = c.segments
        let total = Self.pieTotal(segments)
        return VStack(alignment: .leading, spacing: 4) {
            GeometryReader { geometry in
                HStack(spacing: 0) {
                    ForEach(Array(segments.enumerated()), id: \.offset) { index, segment in
                        Rectangle().fill(color(index)).frame(width: total > 0 ? geometry.size.width * max(0, segment.value) / total : 0)
                    }
                }
            }
            .frame(height: 16).clipShape(RoundedRectangle(cornerRadius: 4))
            legend(segments.enumerated().map { ($0.offset, "\($0.element.label): \(Self.format($0.element.value))") })
        }
    }

    /// 円グラフの分母。正の値の合計をそのまま使い、1 未満でも切り上げない。正の値がなければ 0。
    static func pieTotal(_ segments: [ChartPoint]) -> Double { segments.reduce(0) { $0 + max(0, $1.value) } }

    private func legend(_ items: [(Int, String)]) -> some View {
        ComponentFlow(spacing: 12) {
            ForEach(items, id: \.0) { index, text in
                HStack(spacing: 4) {
                    Circle().fill(color(index)).frame(width: 8, height: 8)
                    Text(text).font(.caption)
                }
            }
        }
    }

    private func plot(_ c: Component) -> some View {
        let series = c.series
        let categories = c.categories.isEmpty ? Self.uniqueLabels(series) : c.categories
        let values = series.flatMap { $0.data.map(\.value) }
        let maximum = max(0, values.max() ?? 0), minimum = min(0, values.min() ?? 0)
        let kind = c.string("chart_type")
        return VStack(alignment: .leading, spacing: 4) {
            Canvas { context, size in
                let pad: CGFloat = 4
                let span = (maximum - minimum) == 0 ? 1 : maximum - minimum
                func x(_ index: Int) -> CGFloat { CGFloat(ChartAxis.pointX(index: index, count: categories.count, width: Double(size.width), padding: Double(pad))) }
                func y(_ value: Double) -> CGFloat { size.height - pad - (size.height - 2 * pad) * CGFloat((value - minimum) / span) }
                for (seriesIndex, item) in series.enumerated() {
                    let points = categories.enumerated().map { index, category in
                        CGPoint(x: x(index), y: y(item.data.first { $0.label == category }?.value ?? 0))
                    }
                    guard !points.isEmpty else { continue }
                    if kind == "bar" {
                        let width = (size.width - 2 * pad) / CGFloat(max(1, categories.count)) / CGFloat(max(1, series.count)) * 0.8
                        for point in points {
                            let left = point.x - width * CGFloat(series.count) / 2 + CGFloat(seriesIndex) * width
                            let rect = CGRect(x: left, y: min(point.y, y(0)), width: width, height: abs(y(0) - point.y))
                            context.fill(Path(rect), with: .color(color(seriesIndex)))
                        }
                        continue
                    }
                    var line = Path()
                    line.move(to: points[0])
                    for point in points.dropFirst() { line.addLine(to: point) }
                    if kind == "area" {
                        var area = line
                        area.addLine(to: CGPoint(x: points[points.count - 1].x, y: y(minimum)))
                        area.addLine(to: CGPoint(x: points[0].x, y: y(minimum)))
                        area.closeSubpath()
                        context.fill(area, with: .color(color(seriesIndex).opacity(0.4)))
                    } else {
                        context.stroke(line, with: .color(color(seriesIndex)), lineWidth: 2)
                    }
                }
            }
            .aspectRatio(320.0 / 140.0, contentMode: .fit)
            axisLabels(categories)
            legend(series.enumerated().map { ($0.offset, $0.element.name) })
            let axes = [c.string("y_label"), c.string("x_label")].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " / ")
            if !axes.isEmpty { Text(axes).font(.caption).foregroundStyle(.secondary) }
        }
    }

    private static let minimumLabelWidth: Double = 48

    /// 横軸のラベル。幅に収まるときは従来どおり左右に並べ、収まらないときは間引いて、対応するデータ点と同じ x 位置に置く。
    /// 端でラベルが枠からはみ出すときは内側へ寄せ、データ点の x に目盛りを描いて対応を示す。
    /// 高さは、Dynamic Type に追従する `.caption` 1 行分（見えない文字で決める）。
    private func axisLabels(_ categories: [String]) -> some View {
        Text(" ").font(.caption).lineLimit(1).hidden()
            .frame(maxWidth: .infinity)
            .overlay {
                GeometryReader { geometry in
                    let width = geometry.size.width
                    let indices = ChartAxis.labelIndices(count: categories.count, width: width, minimumLabelWidth: Self.minimumLabelWidth)
                    if indices.count == categories.count {
                        HStack(spacing: 4) {
                            ForEach(Array(categories.enumerated()), id: \.offset) { index, category in
                                Text(category).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                                if index < categories.count - 1 { Spacer(minLength: 2) }
                            }
                        }
                        .frame(maxHeight: .infinity)
                    } else {
                        let slot = width / CGFloat(max(1, indices.count))
                        ZStack(alignment: .topLeading) {
                            ForEach(ChartAxis.placements(indices: indices, count: categories.count, width: width, labelWidth: slot), id: \.index) { place in
                                Rectangle().fill(.secondary).frame(width: 1, height: 3).position(x: place.point, y: 1.5)
                                Text(categories[place.index]).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                                    .frame(width: slot)
                                    .position(x: place.center, y: geometry.size.height / 2)
                            }
                        }
                    }
                }
            }
    }

    private static func uniqueLabels(_ series: [ChartSeries]) -> [String] {
        var seen = Set<String>()
        return series.flatMap { $0.data.map(\.label) }.filter { seen.insert($0).inserted }
    }
}
