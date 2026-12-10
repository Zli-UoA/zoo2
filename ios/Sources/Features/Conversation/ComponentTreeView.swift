import SwiftUI

/// 部品の描画で共有する情報。MFM と絵文字の参照元の投稿、画像のプロクシ、`attachment://` の結び付け先、
/// 操作の状態（`interaction`。送り先のアプリがない描画では `nil`）を持つ。
struct ComponentContext {
    let message: Message
    let workspace: WorkspaceStore
    let isVisible: Bool
    let files: [AppFile]
    var interaction: ComponentInteraction?

    /// MFM の本文として描くための、本文だけを差し替えた投稿。絵文字は元の投稿の表示用データを使う。
    func text(_ content: String, path: String) -> Message {
        Message(id: message.id + "#" + path, user_id: message.user_id, channel_id: message.channel_id, content: content,
                created_at: message.created_at, display_data: message.display_data)
    }
}

private struct ComponentContextKey: EnvironmentKey {
    static let defaultValue: ComponentContext? = nil
}

extension EnvironmentValues {
    var componentContext: ComponentContext? {
        get { self[ComponentContextKey.self] }
        set { self[ComponentContextKey.self] = newValue }
    }
}

/// メッセージ部品の木。Web の `ComponentTree` と同じ構成で、操作部品（ボタン・選択・入力）は、送り先のアプリ（`target.appID`）が
/// あるときに押せる。入力値と送信の状態は、この木ごとに持つ（行がスクロールで消えると、入力途中の値は失われる）。
/// Label のある文書（メッセージ）とモーダルは、末尾の「送信」でまとめて送る。
struct ComponentTreeView: View {
    let document: ComponentDocument
    let message: Message
    let workspace: WorkspaceStore
    let isVisible: Bool
    var files: [AppFile] = []
    var identifier = "message-components"
    @State private var interaction: ComponentInteraction

    /// `target` に `appID` がなければ、操作部品は押せない状態で出す（Webhook・Slack の取り込み・転送カード）。
    init(document: ComponentDocument, message: Message, workspace: WorkspaceStore, isVisible: Bool, files: [AppFile] = [],
         identifier: String = "message-components", target: ComponentInteraction.Target = .init(), onDone: @escaping () -> Void = {}) {
        self.document = document
        self.message = message
        self.workspace = workspace
        self.isVisible = isVisible
        self.files = files
        self.identifier = identifier
        let interaction = ComponentInteraction(document: document, target: target, client: workspace.client)
        interaction.onInvoked = { [weak workspace] in workspace?.appSurfaces.watch() }
        interaction.onDone = onDone
        interaction.onExpiredSession = { [weak workspace] in workspace?.onExpiredSession?() }
        _interaction = State(initialValue: interaction)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(document.components.enumerated()), id: \.offset) { index, component in
                ComponentNodeView(component: component, path: String(index))
            }
            if interaction.isForm {
                Button("送信") { Task { await interaction.submit() } }
                    .buttonStyle(.borderedProminent).controlSize(.small).disabled(interaction.busy || !interaction.uploading.isEmpty)
                    .accessibilityIdentifier(identifier + "-submit")
            }
            if let error = interaction.error {
                Text(error).font(.caption).foregroundStyle(.red).accessibilityIdentifier(identifier + "-error")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .environment(\.componentContext, ComponentContext(message: message, workspace: workspace, isVisible: isVisible, files: files,
                                                          interaction: interaction))
        // アプリが文書を更新したら（操作の後の再取得など）、入力値を新しい文書の初期値から作り直す。
        .onChange(of: document) { _, new in interaction.reset(to: new) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(identifier)
    }
}

struct ComponentNodeView: View {
    let component: Component
    let path: String
    var body: some View {
        let c = component
        switch c.type {
        case ComponentType.textDisplay:
            if let content = c.content, !content.isEmpty { ComponentText(content: content, path: path) }
        case ComponentType.container:
            ComponentContainerView(component: c, path: path)
        case ComponentType.section:
            HStack(alignment: .center, spacing: 12) {
                ComponentChildren(components: c.components, path: path, spacing: 4)
                if let accessory = c.accessory {
                    if accessory.type == ComponentType.thumbnail {
                        ComponentImage(url: accessory.mediaURL("media"), alt: accessory.string("description"),
                                       spoiler: accessory.bool("spoiler") == true, shape: .square(64))
                    } else {
                        ComponentControlView(component: accessory)
                    }
                }
            }
        case ComponentType.mediaGallery:
            let items = Array(c.galleryItems.prefix(10))
            LazyVGrid(columns: Array(repeating: SwiftUI.GridItem(.flexible(), spacing: 4), count: items.count == 1 ? 1 : 2), spacing: 4) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    ComponentImage(url: item.url, alt: item.description, spoiler: item.spoiler, shape: .wide)
                }
            }
            .frame(maxWidth: 448)
        case ComponentType.file:
            ComponentFileView(component: c)
        case ComponentType.separator:
            if c.bool("divider") == false {
                Color.clear.frame(height: c.int("spacing") == 2 ? 16 : 4).accessibilityHidden(true)
            } else {
                Divider().padding(.vertical, c.int("spacing") == 2 ? 12 : 4)
            }
        case ComponentType.actionRow:
            ComponentFlow(spacing: 8) {
                ForEach(Array(c.components.enumerated()), id: \.offset) { _, item in ComponentControlView(component: item) }
            }
        case ComponentType.label:
            ComponentLabelView(component: c)
        case ComponentType.video:
            ComponentVideoView(component: c)
        case ComponentType.table:
            ComponentTableView(component: c, path: path)
        case ComponentType.alert:
            ComponentAlertView(component: c, path: path)
        case ComponentType.card:
            ComponentCardView(component: c, path: path)
        case ComponentType.carousel:
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: 8) {
                    ForEach(Array(c.cards.enumerated()), id: \.offset) { index, card in
                        ComponentCardView(component: card, path: path + "." + String(index)).frame(width: 240)
                    }
                }
            }
        case ComponentType.chart:
            ComponentChartView(component: c)
        case ComponentType.grid:
            ComponentGridView(component: c, path: path)
        case ComponentType.plan:
            VStack(alignment: .leading, spacing: 4) {
                if let title = c.string("title") { Text(title).font(.body.weight(.medium)) }
                ForEach(Array(c.tasks.enumerated()), id: \.offset) { index, task in
                    ComponentTaskRow(task: task, path: path + "." + String(index))
                }
            }
            .padding(8).frame(maxWidth: .infinity, alignment: .leading)
            .overlay(RoundedRectangle(cornerRadius: 6).stroke(.secondary.opacity(0.3)))
        case ComponentType.taskCard:
            ComponentTaskRow(task: c.asTask, path: path)
        case ComponentType.thumbnail:
            ComponentImage(url: c.mediaURL("media"), alt: c.string("description"), spoiler: c.bool("spoiler") == true, shape: .square(64))
        case ComponentType.unsupported:
            if let text = c.string("text"), !text.isEmpty {
                ComponentText(content: text, small: true, path: path)
                    .padding(.horizontal, 8).padding(.vertical, 4)
                    .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(.secondary.opacity(0.5), style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
                    .accessibilityHint("この部品にはまだ対応していません")
            }
        case ComponentType.button, ComponentType.overflow, ComponentType.stringSelect, ComponentType.textInput,
             ComponentType.userSelect, ComponentType.roleSelect, ComponentType.mentionableSelect, ComponentType.channelSelect,
             ComponentType.fileUpload, ComponentType.radioGroup, ComponentType.checkboxGroup, ComponentType.checkbox,
             ComponentType.externalSelect, ComponentType.datePicker, ComponentType.timePicker, ComponentType.dateTimePicker:
            ComponentControlView(component: c)
        default:
            EmptyView()
        }
    }
}

struct ComponentChildren: View {
    let components: [Component]
    let path: String
    var spacing: CGFloat = 8

    var body: some View {
        VStack(alignment: .leading, spacing: spacing) {
            ForEach(Array(components.enumerated()), id: \.offset) { index, component in
                ComponentNodeView(component: component, path: path + "." + String(index))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: - 文字

/// 部品の文字は MFM として描く（本文と同じ描画）。
struct ComponentText: View {
    let content: String
    var small = false
    var weight: Font.Weight = .regular
    /// 指定すると、`small`・`weight` の代わりに使う。
    var font: Font?
    let path: String
    @Environment(\.componentContext) private var context
    @State private var renderState = MessageRenderState()

    var body: some View {
        if content.isEmpty {
            // 部品の空文字は空欄のまま。投稿用の代替文（「添付ファイルまたはアプリのメッセージ」）を出さない。
            Text("").frame(maxWidth: .infinity, alignment: .leading)
        } else if let context {
            MessageContentView(message: context.text(content, path: path), workspace: context.workspace, renderState: renderState,
                               isVisible: context.isVisible, showsLinkPreviews: false)
                .font(font ?? (small ? .caption.weight(weight) : .body.weight(weight)))
                .foregroundStyle(small ? AnyShapeStyle(.secondary) : AnyShapeStyle(.primary))
                .frame(maxWidth: .infinity, alignment: .leading)
        } else {
            Text(content).font(small ? .caption : .body).frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

// MARK: - コンテナ

private struct ComponentContainerView: View {
    let component: Component
    let path: String
    @State private var open: Bool

    init(component: Component, path: String) {
        self.component = component
        self.path = path
        _open = State(initialValue: component.bool("collapsed") != true)
    }

    var body: some View {
        let c = component
        let accent = MessageComponents.accent(c).map { Color(rgb: $0) } ?? AppDesign.primary
        VStack(alignment: .leading, spacing: 4) {
            if let title = c.string("title"), !title.isEmpty {
                if c.bool("collapsible") == true {
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        Image(systemName: open ? "chevron.down" : "chevron.right").imageScale(.small).accessibilityHidden(true)
                        ComponentText(content: title, weight: .medium, path: path + ".t")
                    }
                    .contentShape(Rectangle())
                    .onTapGesture { open.toggle() }
                    .accessibilityElement(children: .combine)
                    .accessibilityAddTraits(.isButton)
                    .accessibilityValue(open ? "展開済み" : "折りたたみ済み")
                    .accessibilityAction { open.toggle() }
                } else {
                    ComponentText(content: title, weight: .medium, path: path + ".t")
                }
            }
            if let subtitle = c.string("subtitle"), !subtitle.isEmpty {
                ComponentText(content: subtitle, small: true, path: path + ".s")
            }
            if open {
                ComponentSpoiler(spoiler: c.bool("spoiler") == true) {
                    ComponentChildren(components: c.components, path: path)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(EdgeInsets(top: 12, leading: 16, bottom: 12, trailing: 12))
        .background(AppDesign.surface.opacity(0.4))
        .overlay(alignment: .leading) { Rectangle().fill(accent).frame(width: 4) }
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(.secondary.opacity(0.25)))
        .frame(maxWidth: 576, alignment: .leading)
        .accessibilityElement(children: .contain)
    }
}

/// `spoiler` は押すまで中身を出さない（画像は取得もしない）。出したあとは、もう一度隠せる。
struct ComponentSpoiler<Content: View>: View {
    let spoiler: Bool
    @ViewBuilder let content: Content
    @State private var revealed = false

    var body: some View {
        if !spoiler {
            content
        } else if revealed {
            VStack(alignment: .leading, spacing: 8) {
                Button("画像を隠す") { revealed = false }
                    .buttonStyle(.bordered).controlSize(.small)
                content
            }
        } else {
            Button { revealed = true } label: {
                Text("画像を表示").font(.caption)
                    .padding(.horizontal, 8).padding(.vertical, 4)
                    .background(.background.opacity(0.85), in: RoundedRectangle(cornerRadius: 4))
                    .frame(maxWidth: .infinity, minHeight: 80)
                    .background(AppDesign.surface, in: RoundedRectangle(cornerRadius: 8))
                    .overlay(RoundedRectangle(cornerRadius: 8).stroke(.secondary.opacity(0.25)))
            }
            .buttonStyle(.plain)
            .accessibilityLabel("画像を表示")
        }
    }
}

// MARK: - 画像・ファイル・動画

/// 画像は、画像のプロクシ経由でだけ取る。プロクシが使えないときは、置き場所へ直接取りに行かず、説明とリンクだけを出す。
struct ComponentImage: View {
    enum Shape {
        case square(CGFloat)
        case wide
        case hero
        case icon
    }

    let url: String?
    var alt: String?
    var spoiler = false
    var shape: Shape = .wide
    @Environment(\.componentContext) private var context
    @Environment(\.scenePhase) private var scenePhase
    /// この画像が、いちばん近いスクロールの表示範囲に入っているか。Carousel の画面外のカードを取らない。
    @State private var onScreen = false

    var body: some View {
        let safe = MessageLinks.httpsURL(url)
        let loading = context?.isVisible == true && onScreen && scenePhase == .active
        Group {
            if let safe, let context {
                switch context.workspace.linkPreviews.media.status {
                case .unknown: shaped { Rectangle().fill(AppDesign.surface) }
                case .failed: link(safe)
                case .ready(let endpoint):
                    if let source = LinkPreviewStore.proxyURL(endpoint: endpoint, source: safe) {
                        // URL が変わったら、表示済みの状態を引き継がない（押すまで取得しない）。
                        ComponentSpoiler(spoiler: spoiler) {
                            shaped {
                                CachedRemoteImage(url: loading ? source : nil, redirects: .sameHost) { image in
                                    if let image { image.resizable().scaledToFill() } else { Rectangle().fill(AppDesign.surface) }
                                }
                            }
                            .accessibilityLabel(alt ?? "")
                        }
                        .id(source)
                    } else {
                        link(safe)
                    }
                }
            } else if let safe {
                link(safe)
            }
        }
        .onScrollVisibilityChange(threshold: 0.01) { onScreen = $0 }
        .task(id: loading) {
            guard let context, loading, safe != nil else { return }
            await context.workspace.linkPreviews.loadMediaEndpoint()
        }
    }

    private func link(_ url: URL) -> some View {
        Link(alt?.isEmpty == false ? alt! : url.absoluteString, destination: url).font(.caption)
    }

    @ViewBuilder private func shaped<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        switch shape {
        case .square(let size):
            content().frame(width: size, height: size).clipShape(RoundedRectangle(cornerRadius: 6))
        case .icon:
            content().frame(width: 24, height: 24).clipShape(RoundedRectangle(cornerRadius: 6))
        case .wide:
            Color.clear.aspectRatio(16.0 / 9, contentMode: .fit).overlay { content() }
                .clipShape(RoundedRectangle(cornerRadius: 6))
        case .hero:
            Color.clear.aspectRatio(16.0 / 9, contentMode: .fit).overlay { content() }.clipped()
        }
    }
}

private struct ComponentFileView: View {
    let component: Component
    @Environment(\.componentContext) private var context

    var body: some View {
        let url = component.mediaURL("file") ?? ""
        let name = component.string("name") ?? url.split(separator: "/").last.map(String.init) ?? "file"
        if url.hasPrefix("attachment://") {
            let key = String(url.dropFirst("attachment://".count))
            if let file = context?.files.first(where: { $0.name == key }) { AppFileButton(file: file) }
        } else if let safe = MessageLinks.httpsURL(url) {
            Link(name, destination: safe).font(.subheadline)
        } else {
            Text(name).font(.subheadline)
        }
    }
}

/// アプリが付けたファイル。押したときだけ、署名つきの URL を 1 回取って開く。
struct AppFileButton: View {
    let file: AppFile
    @Environment(\.componentContext) private var context
    @Environment(\.openURL) private var openURL
    @State private var loading = false
    @State private var failed = false

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Button { Task { await open() } } label: { Label(file.name, systemImage: "paperclip").font(.subheadline) }
                .buttonStyle(.plain).foregroundStyle(AppDesign.externalLink)
                .disabled(loading)
                .accessibilityIdentifier("app-file-" + file.id)
            if failed {
                Text("操作に失敗しました。権限と接続を確認してください。").font(.caption).foregroundStyle(.red)
            }
        }
    }

    private func open() async {
        guard !loading, let context else { return }
        loading = true; failed = false
        defer { loading = false }
        do {
            let url = try await context.workspace.client.appFileURL(id: file.id)
            guard url.scheme == "https" else { throw ZooError.invalidResponse }
            openURL(url)
        } catch {
            if !(error is CancellationError) { failed = true }
        }
    }
}

private struct ComponentVideoView: View {
    let component: Component

    var body: some View {
        let c = component
        let href = MessageLinks.httpsURL(c.string("title_url")) ?? MessageLinks.httpsURL(c.string("video_url"))
        VStack(alignment: .leading, spacing: 4) {
            if MessageLinks.httpsURL(c.string("thumbnail_url")) != nil {
                let image = ComponentImage(url: c.string("thumbnail_url"), alt: c.string("alt_text"), shape: .wide)
                    .overlay {
                        Image(systemName: "play.fill").foregroundStyle(.white)
                            .frame(width: 40, height: 40).background(.black.opacity(0.6), in: Circle())
                            .accessibilityHidden(true)
                    }
                if let href { Link(destination: href) { image } } else { image }
            }
            if let title = c.string("title") {
                if let href { Link(title, destination: href).font(.subheadline) } else { Text(title).font(.subheadline) }
            }
            if let description = c.string("description"), !description.isEmpty {
                Text(description).font(.caption).foregroundStyle(.secondary)
            }
            let credit = [c.string("author_name"), c.string("provider_name")].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
            if !credit.isEmpty { Text(credit).font(.caption).foregroundStyle(.secondary) }
        }
        .padding(8)
        .frame(maxWidth: 384, alignment: .leading)
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(.secondary.opacity(0.3)))
    }
}

// MARK: - 表・アラート・カード

private struct ComponentTableView: View {
    let component: Component
    let path: String
    @State private var sort: (column: Int, ascending: Bool)?
    @State private var pageIndex = 0

    var body: some View {
        let c = component
        let rows = c.tableRows
        let head = c.bool("header") == true ? rows.first : nil
        let all = c.bool("header") == true ? Array(rows.dropFirst()) : rows
        let ordered = sorted(all)
        // page_size が 0 や未指定のときは、全行を 1 ページにする
        let requested = c.int("page_size") ?? 0
        let size = max(1, requested != 0 ? requested : ordered.count)
        let pages = max(1, Int((Double(ordered.count) / Double(size)).rounded(.up)))
        // 文書の更新でページ数が減っても、範囲内のページを出す
        let page = min(pageIndex, pages - 1)
        let shown = Array(ordered[min(ordered.count, page * size)..<min(ordered.count, page * size + size)])
        let settings = columnSettings(c)
        VStack(alignment: .leading, spacing: 4) {
            if let caption = c.string("caption"), !caption.isEmpty {
                Text(caption).font(.caption).foregroundStyle(.secondary)
            }
            ScrollView(.horizontal, showsIndicators: true) {
                Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 6) {
                    if let head {
                        GridRow {
                            ForEach(Array(head.enumerated()), id: \.offset) { column, cell in
                                Button { sort = (column, sort?.column == column ? !(sort?.ascending ?? true) : true) } label: {
                                    HStack(spacing: 2) {
                                        ComponentText(content: cell.text, font: .subheadline.weight(.medium), path: path + ".h." + String(column))
                                            .frame(maxWidth: 320)
                                            .fixedSize(horizontal: true, vertical: false)
                                            .allowsHitTesting(false)
                                        if sort?.column == column {
                                            Image(systemName: sort?.ascending == true ? "chevron.up" : "chevron.down").imageScale(.small)
                                        }
                                    }
                                }
                                .buttonStyle(.plain)
                                .gridColumnAlignment(alignment(settings, column))
                            }
                        }
                        Divider()
                    }
                    ForEach(Array(shown.enumerated()), id: \.offset) { rowIndex, row in
                        GridRow {
                            ForEach(Array(row.enumerated()), id: \.offset) { column, cell in
                                Group {
                                    if let button = cell.button {
                                        ComponentControlView(component: button)
                                    } else {
                                        ComponentText(content: cell.text, path: path + "." + String(page * size + rowIndex) + "." + String(column))
                                            .frame(maxWidth: settings[safe: column]?.wrapped == true ? 240 : 320)
                                            .fixedSize(horizontal: true, vertical: false)
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if pages > 1 {
                HStack(spacing: 8) {
                    Button("前のページ", systemImage: "chevron.left") { pageIndex = page - 1 }
                        .labelStyle(.iconOnly).disabled(page == 0)
                    Text("\(page + 1) / \(pages) ページ").font(.caption)
                    Button("次のページ", systemImage: "chevron.right") { pageIndex = page + 1 }
                        .labelStyle(.iconOnly).disabled(page + 1 >= pages)
                }
                .buttonStyle(.borderless)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
    }

    private func sorted(_ rows: [[TableCell]]) -> [[TableCell]] {
        guard let sort else { return rows }
        return rows.enumerated().sorted { lhs, rhs in
            let x = lhs.element[safe: sort.column], y = rhs.element[safe: sort.column]
            let result: ComparisonResult
            if let a = x?.number, let b = y?.number { result = a < b ? .orderedAscending : a > b ? .orderedDescending : .orderedSame }
            else { result = (x?.text ?? "").localizedCompare(y?.text ?? "") }
            // 同じ値は元の並びを保つ（Array.sort と同じ安定ソート）
            if result == .orderedSame { return lhs.offset < rhs.offset }
            return sort.ascending ? result == .orderedAscending : result == .orderedDescending
        }.map(\.element)
    }

    private struct Column { var align: String?; var wrapped: Bool }

    private func columnSettings(_ c: Component) -> [Column] {
        guard case .array(let list) = c.fields["column_settings"] else { return [] }
        return list.prefix(50).map { raw in
            guard case .object(let object) = raw else { return Column(align: nil, wrapped: false) }
            var align: String?
            if case .string(let value) = object["align"] { align = value }
            var wrapped = false
            if case .bool(let value) = object["is_wrapped"] { wrapped = value }
            return Column(align: align, wrapped: wrapped)
        }
    }

    private func alignment(_ settings: [Column], _ column: Int) -> HorizontalAlignment {
        switch settings[safe: column]?.align {
        case "center": .center
        case "right": .trailing
        default: .leading
        }
    }
}

private extension Array {
    subscript(safe index: Int) -> Element? { indices.contains(index) ? self[index] : nil }
}

private struct ComponentAlertView: View {
    let component: Component
    let path: String

    var body: some View {
        let level = component.string("level")
        let tint: Color? = switch level {
        case "error": .red
        case "warning": .orange
        case "success": .green
        default: nil
        }
        ComponentText(content: component.content ?? "", path: path)
            .padding(.horizontal, 12).padding(.vertical, 8)
            .background((tint ?? Color.secondary).opacity(tint == nil ? 0.12 : 0.1), in: RoundedRectangle(cornerRadius: 6))
            .overlay(RoundedRectangle(cornerRadius: 6).stroke((tint ?? Color.secondary).opacity(tint == nil ? 0.2 : 0.5)))
            .accessibilityElement(children: .contain)
            .accessibilityLabel(level == "error" ? "エラー" : level == "warning" ? "警告" : level == "success" ? "成功" : "")
    }
}

private struct ComponentCardView: View {
    let component: Component
    let path: String

    var body: some View {
        let c = component
        VStack(alignment: .leading, spacing: 4) {
            if let hero = c.mediaURL("hero_image") {
                ComponentImage(url: hero, shape: .hero)
            }
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    if let icon = c.mediaURL("icon") { ComponentImage(url: icon, shape: .icon) }
                    if let title = c.string("title"), !title.isEmpty {
                        ComponentText(content: title, weight: .medium, path: path + ".t")
                    }
                }
                if let subtitle = c.string("subtitle"), !subtitle.isEmpty { ComponentText(content: subtitle, small: true, path: path + ".s") }
                if let body = c.string("body"), !body.isEmpty { ComponentText(content: body, path: path + ".b") }
                if let subtext = c.string("subtext"), !subtext.isEmpty { ComponentText(content: subtext, small: true, path: path + ".x") }
                if !c.actions.isEmpty {
                    ComponentFlow(spacing: 8) {
                        ForEach(Array(c.actions.enumerated()), id: \.offset) { _, action in ComponentControlView(component: action) }
                    }
                    .frame(maxWidth: .infinity, alignment: .trailing)
                }
            }
            .padding(8)
        }
        .frame(maxWidth: 384, alignment: .leading)
        .background(AppDesign.surface.opacity(0.4))
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(.secondary.opacity(0.25)))
        .accessibilityElement(children: .contain)
    }
}

private struct ComponentTaskRow: View {
    let task: ComponentTask
    let path: String

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 8) {
                Text(mark).foregroundStyle(task.status == "error" ? Color.red : Color.primary).accessibilityHidden(true)
                Text(task.title).font(.subheadline)
            }
            .accessibilityElement(children: .combine)
            .accessibilityValue(status)
            if let details = task.details, !details.isEmpty { ComponentText(content: details, small: true, path: path + ".d") }
            if let output = task.output, !output.isEmpty { ComponentText(content: output, small: true, path: path + ".o") }
            ForEach(Array(task.sources.enumerated()), id: \.offset) { _, source in
                if let url = MessageLinks.httpsURL(source.url) { Link(source.text, destination: url).font(.caption) }
            }
        }
    }

    private var mark: String {
        switch task.status {
        case "complete": "✓"
        case "error": "✕"
        case "in_progress": "…"
        default: "○"
        }
    }

    private var status: String {
        switch task.status {
        case "complete": "完了"
        case "error": "エラー"
        case "in_progress": "進行中"
        default: "未着手"
        }
    }
}

// MARK: - ラベル・グリッド

private struct ComponentLabelView: View {
    let component: Component

    var body: some View {
        let c = component
        let checkbox = c.inner?.type == ComponentType.checkbox
        let texts = VStack(alignment: .leading, spacing: 1) {
            if let label = c.string("label") { Text(label).font(.subheadline.weight(.medium)) }
            if let description = c.string("description"), !description.isEmpty {
                Text(description).font(.caption).foregroundStyle(.secondary)
            }
        }
        if checkbox {
            HStack(spacing: 8) {
                if let inner = c.inner { ComponentControlView(component: inner, labelled: true) }
                texts
            }
        } else {
            VStack(alignment: .leading, spacing: 4) {
                texts
                if let inner = c.inner { ComponentControlView(component: inner, labelled: true) }
            }
        }
    }
}

private struct ComponentGridView: View {
    let component: Component
    let path: String

    var body: some View {
        let c = component
        VStack(alignment: .leading, spacing: 8) {
            if let label = c.string("label"), !label.isEmpty { Text(label).font(.subheadline.weight(.medium)) }
            ForEach(Array(c.gridRows.enumerated()), id: \.offset) { rowIndex, row in
                VStack(alignment: .leading, spacing: 8) {
                    WeightedRow(weights: row.map { CGFloat($0.width ?? 2) }) {
                        ForEach(Array(row.enumerated()), id: \.offset) { column, item in
                            ComponentNodeView(component: item.component, path: path + "." + String(rowIndex) + "." + String(column))
                                .multilineTextAlignment(item.align == "center" ? .center : item.align == "end" ? .trailing : .leading)
                                .frame(maxWidth: .infinity, alignment: item.align == "center" ? .center : item.align == "end" ? .trailing : .leading)
                        }
                    }
                    if c.string("grid_lines") == "rows" { Divider() }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// 項目を重みに比例した幅で横に並べる。狭いときは縦に積む（Web の `@md` で切り替える）。
private struct WeightedRow: Layout {
    let weights: [CGFloat]
    private static let stackBelow: CGFloat = 400
    private static let spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? 320
        let frames = frames(subviews: subviews, width: width)
        return CGSize(width: width, height: frames.map(\.maxY).max() ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let frames = frames(subviews: subviews, width: bounds.width)
        for (subview, frame) in zip(subviews, frames) {
            subview.place(at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY), anchor: .topLeading,
                          proposal: ProposedViewSize(width: frame.width, height: nil))
        }
    }

    private func frames(subviews: Subviews, width: CGFloat) -> [CGRect] {
        guard !subviews.isEmpty else { return [] }
        if width < Self.stackBelow {
            var y: CGFloat = 0
            return subviews.map { subview in
                let height = subview.sizeThatFits(ProposedViewSize(width: width, height: nil)).height
                defer { y += height + Self.spacing }
                return CGRect(x: 0, y: y, width: width, height: height)
            }
        }
        let total = max(1, subviews.indices.reduce(CGFloat(0)) { $0 + (weights[safe: $1] ?? 2) })
        let available = width - Self.spacing * CGFloat(subviews.count - 1)
        var x: CGFloat = 0
        return subviews.indices.map { index in
            let itemWidth = available * (weights[safe: index] ?? 2) / total
            let height = subviews[index].sizeThatFits(ProposedViewSize(width: itemWidth, height: nil)).height
            defer { x += itemWidth + Self.spacing }
            return CGRect(x: x, y: 0, width: itemWidth, height: height)
        }
    }
}

/// 折り返して並べる。ボタンや凡例など、幅がまちまちの項目用。
struct ComponentFlow: Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let frames = frames(subviews: subviews, width: proposal.width ?? .infinity)
        return CGSize(width: frames.map(\.maxX).max() ?? 0, height: frames.map(\.maxY).max() ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for (subview, frame) in zip(subviews, frames(subviews: subviews, width: bounds.width)) {
            subview.place(at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY), anchor: .topLeading,
                          proposal: ProposedViewSize(frame.size))
        }
    }

    private func frames(subviews: Subviews, width: CGFloat) -> [CGRect] {
        var x: CGFloat = 0, y: CGFloat = 0, rowHeight: CGFloat = 0
        return subviews.map { subview in
            var size = subview.sizeThatFits(.unspecified)
            if width.isFinite, size.width > width { size = subview.sizeThatFits(ProposedViewSize(width: width, height: nil)) }
            if x > 0, x + size.width > width { x = 0; y += rowHeight + spacing; rowHeight = 0 }
            defer { x += size.width + spacing; rowHeight = max(rowHeight, size.height) }
            return CGRect(x: x, y: y, width: size.width, height: size.height)
        }
    }
}
