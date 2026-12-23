import SwiftUI
import Synchronization

final class LinkPreviewMeasurements: Sendable {
    enum Target: Hashable {
        case link(URL)
        case forward(String)
    }
    private struct Key: Hashable {
        let target: Target
        let width: CGFloat
        let type: DynamicTypeSize
    }
    private let heights = Mutex<[Key: CGFloat]>([:])

    func height(for target: Target, width: CGFloat, type: DynamicTypeSize) -> CGFloat? {
        heights.withLock { $0[Key(target: target, width: width.rounded(), type: type)] }
    }

    func record(_ size: CGSize, for target: Target, type: DynamicTypeSize) {
        guard size.width.isFinite, size.width > 0, size.height.isFinite, size.height > 0 else { return }
        let key = Key(target: target, width: size.width.rounded(), type: type)
        heights.withLock {
            if $0[key] == nil, $0.count >= 256, let evicted = $0.keys.first { $0[evicted] = nil }
            $0[key] = size.height
        }
    }

    func clear() { heights.withLock { $0 = [:] } }
}

enum ChannelLinkInfo {
    case loading, unavailable(Bool), failed
    case channel(Channel)
    case message(Channel, Message)
}

extension WorkspaceStore {
    func linkInfo(_ url: URL) -> ChannelLinkInfo? {
        guard let target = MessageLink.target(url, serverURL: client.serverURL) else { return nil }
        if target.invalid { return .unavailable(true) }
        guard let channel = channels.first(where: { $0.id == target.channelID && $0.deleted_at == nil }) else {
            return hasLoaded ? .unavailable(target.messageID != nil || target.threadID != nil) : .loading
        }
        guard let id = target.messageID ?? target.threadID else { return .channel(channel) }
        if let message = loadedLinkedMessage(channelID: channel.id, messageID: id) { return .message(channel, message) }
        switch linkedMessages.state(channelID: channel.id, messageID: id)?.status ?? .loading {
        case .loading: return .loading
        case .failed: return .failed
        case .missing: return .unavailable(true)
        case .found(let message): return .message(channel, message)
        }
    }

    func shortLinkLabel(_ url: URL) -> String? {
        guard let target = MessageLink.target(url, serverURL: client.serverURL), !target.invalid,
              let channel = channels.first(where: { $0.id == target.channelID && $0.deleted_at == nil }) else { return nil }
        if let id = target.messageID ?? target.threadID,
           loadedLinkedMessage(channelID: channel.id, messageID: id) == nil,
           case .missing = linkedMessages.state(channelID: channel.id, messageID: id)?.status { return nil }
        let label = MessageLinks.channelLabel(channel)
        // 取得結果で本文の折り返しを変えないよう、投稿者はカードだけに表示する。
        if target.messageID != nil { return "💬 \(label) のメッセージ" }
        if target.threadID != nil { return "💬 \(label) のスレッド" }
        return label
    }

    func linkLabels(in document: MfmDocument) -> [String: String] {
        MessageLinks.urls(in: document, previewsOnly: false).reduce(into: [:]) { labels, url in
            labels[url.absoluteString] = shortLinkLabel(url)
        }
    }

    func watchMessageLinks(_ document: MfmDocument, external: Bool, persistExternal: Bool = false) async {
        await withTaskGroup(of: Void.self) { group in
            for target in MessageLinks.fetchedTargets(in: document, serverURL: client.serverURL) {
                guard channels.contains(where: { $0.id == target.channelID && $0.deleted_at == nil }),
                      let id = target.messageID ?? target.threadID,
                      loadedLinkedMessage(channelID: target.channelID, messageID: id) == nil else { continue }
                group.addTask { await self.linkedMessages.watch(channelID: target.channelID, messageID: id) }
            }
            if external {
                for url in MessageLinks.urls(in: document) where MessageLink.target(url, serverURL: client.serverURL) == nil {
                    group.addTask { await self.linkPreviews.watch(url, persist: persistExternal) }
                }
            }
        }
    }
}

struct MessageLinkPreviews: View {
    let message: Message
    let workspace: WorkspaceStore
    let document: MfmDocument
    let isVisible: Bool
    @State private var allowedContent: String?
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL

    private var manual: Bool {
        message.ciphertext != nil || message.epoch != nil ||
        workspace.channels.first(where: { $0.id == message.channel_id }).map { workspace.linkChannelEncrypted($0) } == true
    }
    private var externalAllowed: Bool { !manual || allowedContent == message.content }
    private var persistExternal: Bool {
        guard !manual, let channel = workspace.channels.first(where: { $0.id == message.channel_id }) else { return false }
        return !channel.is_private && !channel.is_dm && channel.deleted_at == nil
    }
    private struct WatchKey: Equatable {
        let content: String
        let external: Bool
        let persistExternal: Bool
        let active: Bool
        let channels: [Channel]
        let loadedMessageIDs: [String]
    }

    var body: some View {
        let urls = MessageLinks.urls(in: document)
        VStack(alignment: .leading, spacing: 8) {
            ForEach(urls, id: \.self) { url in
                if let info = workspace.linkInfo(url) {
                    internalCard(info, url: url)
                } else if externalAllowed {
                    externalCard(url)
                }
            }
            if !externalAllowed && urls.contains(where: { MessageLink.target($0, serverURL: workspace.client.serverURL) == nil }) {
                Button("リンクのプレビューを読み込む") { allowedContent = message.content }
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
        .task(id: WatchKey(content: message.content, external: externalAllowed, persistExternal: persistExternal,
                           active: isVisible && scenePhase == .active, channels: workspace.channels,
                           loadedMessageIDs: MessageLinks.urls(in: document, previewsOnly: false).compactMap { url in
                               guard let target = MessageLink.target(url, serverURL: workspace.client.serverURL), let id = target.messageID ?? target.threadID else { return nil }
                               return workspace.loadedLinkedMessage(channelID: target.channelID, messageID: id)?.id
                           })) {
            guard isVisible, scenePhase == .active else { return }
            await workspace.watchMessageLinks(document, external: externalAllowed, persistExternal: persistExternal)
        }
    }

    @ViewBuilder private func internalCard(_ info: ChannelLinkInfo, url: URL) -> some View {
        switch info {
        case .loading: notice("リンク先を読み込み中", symbol: "clock", url: url, loading: true)
        case .failed: notice("リンク先を読み込めませんでした", symbol: "wifi.slash", url: url)
        case .unavailable(let message): notice(message ? "メッセージが見つかりません" : "チャンネルを表示できません", symbol: "eye.slash", url: url)
        case .channel(let channel):
            Button { openURL(url) } label: {
                VStack(alignment: .leading, spacing: 4) {
                    Text(MessageLinks.channelLabel(channel)).font(.subheadline.bold()).foregroundStyle(AppDesign.externalLink).lineLimit(1)
                    if workspace.linkChannelEncrypted(channel) { Label("暗号化チャンネル", systemImage: "lock.shield").font(.caption).foregroundStyle(.secondary) }
                    else if channel.is_private && !channel.is_dm { Label("非公開チャンネル", systemImage: "lock").font(.caption).foregroundStyle(.secondary) }
                    if let description = channel.description, !description.isEmpty { Text(description).font(.subheadline).foregroundStyle(.secondary).lineLimit(2) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }.buttonStyle(.plain).modifier(LinkCardStyle(target: .link(url), measurements: workspace.linkPreviewMeasurements))
        case .message(let channel, let linked):
            Button {
                guard let target = MessageLink.target(url, serverURL: workspace.client.serverURL) else { return }
                Task { _ = await workspace.openMessage(channelID: channel.id, messageID: target.messageID ?? linked.id,
                                                       threadID: linked.parent_id ?? target.threadID) }
            } label: {
                MessageEmbedContent(workspace: workspace, channel: channel, linked: linked)
            }.buttonStyle(.plain).modifier(LinkCardStyle(target: .link(url), measurements: workspace.linkPreviewMeasurements))
        }
    }

    private func notice(_ text: String, symbol: String, url: URL, loading: Bool = false) -> some View {
        Label(text, systemImage: symbol).font(.subheadline).foregroundStyle(.secondary)
            .lineLimit(loading ? 1 : nil)
            .frame(maxWidth: .infinity, alignment: .leading)
            .modifier(LinkCardStyle(target: .link(url), measurements: workspace.linkPreviewMeasurements, loading: loading))
    }

    private func externalCard(_ url: URL) -> some View {
        let state = workspace.linkPreviews.state(for: url)
        let data = state.data
        // 現在の設定が届くまでは、以前のプロクシを保存済み画像の検索にだけ使う。
        let endpoint = state.mediaEndpoint ?? state.cachedMediaEndpoint
        let policy: RemoteImagePolicy = state.mediaEndpoint == nil ? .cachedOnly : .refreshing
        let image = LinkPreviewStore.proxyURL(endpoint: endpoint, source: data?.thumbnail.flatMap(MessageLinks.safeURL))
        let icon = LinkPreviewStore.proxyURL(endpoint: endpoint, source: data?.icon.flatMap(MessageLinks.safeURL))
        return Button { openURL(url) } label: {
            HStack(alignment: .top, spacing: 10) {
                Color.clear.frame(width: 84).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text(String((data?.title.flatMap { $0.isEmpty ? nil : $0 } ?? url.absoluteString).prefix(300)))
                        .font(.subheadline.bold()).lineLimit(data == nil ? 1 : 2)
                    if let description = data?.description, !description.isEmpty {
                        Text(String(description.prefix(1000))).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                    }
                    HStack(spacing: 4) {
                        CachedRemoteImage(url: isVisible && scenePhase == .active ? icon : nil, policy: policy) { image in
                            if let image { image.resizable().scaledToFit() }
                        }.frame(width: 14, height: 14).accessibilityHidden(true)
                        Text(String((data?.sitename ?? url.host ?? "").prefix(300))).lineLimit(1)
                    }.font(.caption2).foregroundStyle(.secondary)
                }.frame(maxWidth: .infinity, alignment: .leading)
            }.foregroundStyle(.primary)
                .background(alignment: .leading) {
                    GeometryReader { geometry in
                        CachedRemoteImage(url: isVisible && scenePhase == .active ? image : nil, policy: policy) { image in
                            if let image { image.resizable().scaledToFill() }
                            else { Rectangle().fill(AppDesign.surface) }
                        }.frame(width: 84, height: geometry.size.height).clipped()
                    }.accessibilityHidden(true).allowsHitTesting(false)
                }
                .contentShape(Rectangle())
        }.buttonStyle(.plain)
            .modifier(LinkCardStyle(target: .link(url), measurements: workspace.linkPreviewMeasurements, loading: data == nil))
            .accessibilityIdentifier("link-preview-" + url.absoluteString)
    }
}

struct MessageEmbedContent: View {
    let workspace: WorkspaceStore
    let channel: Channel
    let linked: Message
    var hasForwards = false

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            AvatarView(name: linked.display_data?.author?.name ?? workspace.people[linked.user_id]?.name ?? "?", url: workspace.resolvedAuthor(linked.display_data?.author)?.avatarURL ?? workspace.people[linked.user_id]?.avatarURL, dimension: 28)
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline) {
                    Text(linked.display_data?.author?.name ?? workspace.people[linked.user_id]?.name ?? "不明なユーザー").font(.subheadline.bold()).lineLimit(1)
                    if let date = linked.date {
                        let format = Date.FormatStyle.dateTime.month(.abbreviated).day().hour().minute()
                        Text(date, format: Calendar.current.isDate(date, equalTo: .now, toGranularity: .year) ? format : format.year())
                            .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
                Text(MessageLinks.channelLabel(channel) + (linked.parent_id == nil ? "" : " のスレッド")).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                Text(MessageLinks.excerpt(linked, encrypted: workspace.linkChannelEncrypted(channel), hasForwards: hasForwards))
                    .font(.subheadline).lineLimit(3)
            }.frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

struct LinkCardStyle: ViewModifier {
    let target: LinkPreviewMeasurements.Target
    let measurements: LinkPreviewMeasurements
    var loading = false
    @Environment(\.dynamicTypeSize) private var type
    func body(content: Content) -> some View {
        LinkCardLayout(target: target, measurements: measurements, loading: loading, type: type) {
            content.padding(10).frame(maxWidth: 440, alignment: .leading)
        }
        .background(AppDesign.surface.opacity(0.4), in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(.secondary.opacity(0.25)))
    }
}

private struct LinkCardLayout: Layout {
    let target: LinkPreviewMeasurements.Target
    let measurements: LinkPreviewMeasurements
    let loading: Bool
    let type: DynamicTypeSize

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let content = subviews.first else { return .zero }
        let size = content.sizeThatFits(ProposedViewSize(width: proposal.width, height: nil))
        guard loading, let height = measurements.height(for: target, width: size.width, type: type) else { return size }
        return CGSize(width: size.width, height: max(size.height, height))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let content = subviews.first else { return }
        let natural = ProposedViewSize(width: bounds.width, height: nil)
        content.place(at: bounds.origin, anchor: .topLeading, proposal: natural)
        // 本文を保持せず、実際に配置した寸法だけを次回の読み込み表示へ引き継ぐ。
        if !loading { measurements.record(content.sizeThatFits(natural), for: target, type: type) }
    }
}
