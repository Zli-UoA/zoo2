import CryptoKit
import Foundation
import ImageIO
import Observation
import UIKit

enum RemoteImagePolicy: Sendable {
    case refreshing
    case stored
    case reactionEmoji
    case cachedOnly
}

/// 画像の取得先がリダイレクトしたときの扱い。
enum RemoteImageRedirects: Sendable {
    /// https であれば、別のホストへも追従する。
    case follow
    /// 最初の URL と同じホストへの https だけに追従する。画像プロクシ経由の取得で、プロクシの外へ端末が接続しないようにする。
    case sameHost
}

@Observable @MainActor
final class RemoteImageState {
    fileprivate(set) var image: UIImage?
    @ObservationIgnored fileprivate var digest: Data?
    @ObservationIgnored fileprivate var hasValidators = false
    @ObservationIgnored fileprivate var refreshAfter: TimeInterval = 0
    @ObservationIgnored fileprivate var missingEmoji = false
    /// 恒久エラーはこのキャッシュ項目の寿命まで再試行しない。
    fileprivate var retryAfter: TimeInterval?
    @ObservationIgnored fileprivate var inlineThumbnail: (height: CGFloat, image: UIImage)?

    var lastLoadFailed: Bool { retryAfter != nil }

    fileprivate func canWatch(policy: RemoteImagePolicy) -> Bool {
        retryAfter != .infinity && (policy != .reactionEmoji || !missingEmoji)
    }

    func inlineImage(height: CGFloat) -> UIImage? {
        guard let image, image.size.height > 0, image.size.width > 0 else { return image }
        if let inlineThumbnail, inlineThumbnail.height == height { return inlineThumbnail.image }
        let scale = min(height / image.size.height, height * 4 / image.size.width)
        let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
        let thumbnail = UIGraphicsImageRenderer(size: size).image { _ in
            image.draw(in: CGRect(origin: .zero, size: size))
        }
        inlineThumbnail = (height, thumbnail)
        return thumbnail
    }
}

@MainActor
final class RemoteImageStore {
    let id = UUID()
    private let namespace: String
    private let disk: RemoteImageDiskCache
    private let session: URLSession
    private let now: @MainActor () -> Date
    private let uptime: @MainActor () -> TimeInterval
    private let sleep: @MainActor (TimeInterval) async throws -> Void
    private let states = NSCache<NSURL, RemoteImageState>()
    private final class WeakState {
        weak var value: RemoteImageState?
        init(_ value: RemoteImageState) { self.value = value }
    }
    private var liveStates: [URL: WeakState] = [:]
    /// 進行中の取得と、その結果を待つ表示元の数。表示元が 0 になれば取得を止める。
    @MainActor private final class Pending {
        let key: PendingKey
        var task: Task<Void, Never>?
        var viewers = 0
        init(key: PendingKey) { self.key = key }
    }
    @MainActor private final class Viewer { var released = false }
    /// 進行中の取得の合流キー。リダイレクトの扱いが違う要求は合流させず、別の取得にする。
    private struct PendingKey: Hashable { let url: URL; let redirects: RemoteImageRedirects }
    private var pending: [PendingKey: Pending] = [:]
    #if DEBUG
    var onRequestJoined: (() -> Void)?
    /// ディスクの読み取り直後に呼ぶ。テストが、読み取り後のキャンセルを決まった順序で起こすために使う。
    var afterDiskRead: (@MainActor () async -> Void)?
    #endif
    private var active = true
    nonisolated private static let refreshInterval: TimeInterval = 5 * 60
    nonisolated private static let maximumImageBytes = 8 * 1024 * 1024

    private static let publicSession: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--uitesting-workspace") {
            configuration.protocolClasses = [PreviewEmojiURLProtocol.self]
        }
        #endif
        configuration.urlCache = nil
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.httpMaximumConnectionsPerHost = 6
        configuration.timeoutIntervalForRequest = 15
        configuration.timeoutIntervalForResource = 30
        return URLSession(configuration: configuration, delegate: NoRedirects(), delegateQueue: nil)
    }()

    init(namespace: String, disk: RemoteImageDiskCache = .shared, session: URLSession? = nil,
         now: @escaping @MainActor () -> Date = { .now },
         uptime: (@MainActor () -> TimeInterval)? = nil,
         sleep: @escaping @MainActor (TimeInterval) async throws -> Void = { try await Task.sleep(for: .seconds($0)) }) {
        self.namespace = namespace
        self.disk = disk
        self.session = session ?? Self.publicSession
        self.now = now
        let origin = ContinuousClock.now
        self.uptime = uptime ?? {
            let elapsed = origin.duration(to: .now).components
            return Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18
        }
        self.sleep = sleep
        states.totalCostLimit = 32 * 1024 * 1024
        states.countLimit = 256
    }

    func state(for url: URL) -> RemoteImageState {
        if let state = states.object(forKey: url as NSURL) { return state }
        if let state = liveStates[url]?.value { cache(state, for: url); return state }
        if liveStates.count >= 512 { liveStates = liveStates.filter { $0.value.value != nil } }
        let state = RemoteImageState()
        liveStates[url] = WeakState(state)
        states.setObject(state, forKey: url as NSURL)
        return state
    }

    func load(_ url: URL, policy: RemoteImagePolicy = .refreshing, redirects: RemoteImageRedirects = .follow) async {
        guard active, !Task.isCancelled, Self.isValid(url) else { return }
        let key = PendingKey(url: url, redirects: redirects)
        while let entry = pending[key] {
            #if DEBUG
            onRequestJoined?()
            #endif
            await wait(for: entry)
            guard active, !Task.isCancelled else { return }
            if policy == .cachedOnly { return }
        }
        guard active, !Task.isCancelled else { return }
        let state = state(for: url)
        let time = uptime()
        guard state.retryAfter.map({ time >= $0 }) ?? true,
              state.image == nil || (policy == .refreshing && time >= state.refreshAfter) else { return }
        // 待っている表示元が残る間は取得を続け、全員が離れたら止める。結果は同じ画像を待つ別の行へも渡す。
        let entry = Pending(key: key)
        entry.task = Task { [weak self, weak entry] in
            guard let self else { return }
            defer { if let entry, pending[key] === entry { pending[key] = nil } }
            await fetch(url, state: state, policy: policy, redirects: redirects)
        }
        pending[key] = entry
        await wait(for: entry)
    }

    /// 取得の完了を待つ。待っている側がキャンセルされたら表示元から外し、最後の 1 つなら取得を止める。
    private func wait(for entry: Pending) async {
        guard let task = entry.task else { return }
        entry.viewers += 1
        let viewer = Viewer()
        await withTaskCancellationHandler {
            await task.value
        } onCancel: {
            Task { @MainActor [weak self] in self?.release(viewer, from: entry) }
        }
        release(viewer, from: entry)
    }

    private func release(_ viewer: Viewer, from entry: Pending) {
        guard !viewer.released else { return }
        viewer.released = true
        entry.viewers -= 1
        guard entry.viewers == 0 else { return }
        entry.task?.cancel()
        if pending[entry.key] === entry { pending[entry.key] = nil }
    }

    func watch(_ displayed: [URL: RemoteImageState], policy: RemoteImagePolicy = .refreshing,
               redirects: RemoteImageRedirects = .follow) async {
        guard active, !Task.isCancelled else { return }
        // body が監視した状態を表示中は保持し、退避後も同じ状態に取得結果を届ける。
        defer { withExtendedLifetime(displayed) {} }
        for state in displayed.values where state.missingEmoji && (state.retryAfter ?? 0) <= uptime() {
            state.missingEmoji = false
        }
        while active, !Task.isCancelled {
            await withTaskGroup(of: Void.self) { group in
                for (url, state) in displayed where state.canWatch(policy: policy) {
                    group.addTask { await self.load(url, policy: policy, redirects: redirects) }
                }
            }
            if policy == .cachedOnly { return }
            guard displayed.values.contains(where: { $0.canWatch(policy: policy) }) else { return }
            do { try await sleep(nextLoadDelay(for: displayed, policy: policy)) }
            catch { return }
        }
    }

    func nextLoadDelay(for displayed: [URL: RemoteImageState], policy: RemoteImagePolicy) -> TimeInterval {
        var delay = Self.refreshInterval
        let time = uptime()
        for state in displayed.values where state.canWatch(policy: policy) {
            guard policy == .refreshing || state.image == nil else { continue }
            let deadline: TimeInterval
            if let retryAfter = state.retryAfter { deadline = retryAfter }
            else if state.image != nil { deadline = state.refreshAfter }
            else { continue }
            delay = min(delay, max(0, deadline - time))
        }
        return delay
    }

    private func fetch(_ url: URL, state: RemoteImageState, policy: RemoteImagePolicy, redirects: RemoteImageRedirects) async {
        do {
            var saved = state.image == nil || state.hasValidators ? await disk.load(url, namespace: namespace) : nil
            #if DEBUG
            await afterDiskRead?()
            #endif
            try Task.checkCancellation()
            if state.image == nil, let cached = saved {
                if let decoded = try? await Self.decode(cached.bytes) {
                    try Task.checkCancellation()
                    guard active else { return }
                    let age = now().timeIntervalSince(cached.checkedAt)
                    let remaining = age >= 0 ? max(0, Self.refreshInterval - age) : 0
                    update(state, decoded: decoded, validators: cached.validators, refreshAfter: uptime() + remaining, url: url)
                    if policy != .refreshing || remaining > 0 { return }
                }
            }
            guard policy != .cachedOnly else { return }
            // 保存が失敗した場合は、古いディスク画像の確認結果で現在の画像を上書きしない。
            if state.image == nil || state.digest != saved?.bodyDigest { saved = nil }
            try Task.checkCancellation()
            let (data, validators) = try await Self.download(url, session: session, validators: saved?.validators,
                                                            policy: policy, redirects: redirects)
            let decoded: Decoded?
            if let data { decoded = try await Self.decode(data) }
            else { decoded = nil }
            try Task.checkCancellation()
            guard active, let bytes = data ?? saved?.bytes else { return }
            let checkedAt = now()
            update(state, decoded: decoded, validators: validators, refreshAfter: uptime() + Self.refreshInterval, url: url)
            // ディスクの空き容量不足でも、取得済み画像の表示は続ける。
            try? await disk.store(RemoteImageData(bytes: bytes, checkedAt: checkedAt, validators: validators,
                                                 bodyDigest: state.digest), for: url, namespace: namespace)
        } catch is PermanentImageError {
            if active, !Task.isCancelled { state.retryAfter = .infinity }
        } catch {
            guard active, !Task.isCancelled else { return }
            state.missingEmoji = error is UnavailableImageResponse
            state.retryAfter = uptime() + (state.missingEmoji ? 300 : 30)
        }
    }

    private func update(_ state: RemoteImageState, decoded: Decoded?, validators: RemoteImageValidators?, refreshAfter: TimeInterval, url: URL) {
        // 同じ内容の再取得で画像を差し替えると、描画や本文のレイアウトが再実行される。
        if let decoded, state.digest != decoded.digest {
            state.inlineThumbnail = nil
            state.image = decoded.image
            state.digest = decoded.digest
        }
        state.hasValidators = validators != nil
        state.refreshAfter = refreshAfter
        state.missingEmoji = false
        state.retryAfter = nil
        cache(state, for: url)
    }

    private func cache(_ state: RemoteImageState, for url: URL) {
        let image = state.image?.cgImage
        states.setObject(state, forKey: url as NSURL, cost: (image?.bytesPerRow ?? 0) * (image?.height ?? 0))
    }

    func close() {
        active = false
        for entry in pending.values { entry.task?.cancel() }
        pending.removeAll()
        liveStates.removeAll()
        states.removeAllObjects()
    }

    nonisolated private static func isValid(_ url: URL) -> Bool {
        url.scheme?.lowercased() == "https" && url.host?.isEmpty == false &&
            url.user == nil && url.password == nil && url.absoluteString.utf8.count <= 4096
    }

    private enum PermanentImageError: Error { case missing, invalidImage }

    private struct Decoded: Sendable { let image: UIImage; let digest: Data }

    @concurrent private static func decode(_ bytes: Data) async throws -> Decoded {
        try Task.checkCancellation()
        guard !bytes.isEmpty, bytes.count <= maximumImageBytes,
              let source = CGImageSourceCreateWithData(bytes as CFData, nil),
              CGImageSourceGetStatus(source) == .statusComplete,
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 512,
                kCGImageSourceShouldCacheImmediately: true
              ] as CFDictionary) else { throw PermanentImageError.invalidImage }
        return Decoded(image: UIImage(cgImage: image), digest: Data(SHA256.hash(data: bytes)))
    }

    private struct UnavailableImageResponse: Error {}

    @concurrent private static func download(_ url: URL, session: URLSession,
                                            validators: RemoteImageValidators?,
                                            policy: RemoteImagePolicy,
                                            redirects: RemoteImageRedirects = .follow) async throws -> (Data?, RemoteImageValidators?) {
        var current = url
        for _ in 0..<4 {
            guard isValid(current) else { throw ZooError.invalidResponse }
            var request = URLRequest(url: current, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
            request.httpShouldHandleCookies = false
            let digest = RemoteImageValidators.digest(current)
            let conditional = validators.flatMap { $0.urlDigest == digest ? $0 : nil }
            request.setValue(conditional?.etag, forHTTPHeaderField: "If-None-Match")
            request.setValue(conditional?.lastModified, forHTTPHeaderField: "If-Modified-Since")
            let (bytes, response) = try await session.bytes(for: request)
            defer { bytes.task.cancel() }
            guard let response = response as? HTTPURLResponse else { throw ZooError.invalidResponse }
            if [301, 302, 303, 307, 308].contains(response.statusCode),
               let location = response.value(forHTTPHeaderField: "Location"),
               let next = URL(string: location, relativeTo: current)?.absoluteURL {
                if redirects == .sameHost, next.host?.lowercased() != url.host?.lowercased() { throw ZooError.invalidResponse }
                current = next
                continue
            }
            if response.statusCode == 304, let conditional { return (nil, conditional) }
            if policy == .reactionEmoji, [404, 405, 410, 415, 501].contains(response.statusCode) {
                throw UnavailableImageResponse()
            }
            if response.statusCode == 404 || response.statusCode == 410 {
                // 連合画像プロキシの404は、配信元での消失が確認された応答と区別する。
                if url.deletingLastPathComponent().path.hasSuffix("/api/activitypub/emoji-images") {
                    throw ZooError.invalidResponse
                }
                throw PermanentImageError.missing
            }
            // Zoo は連合先で消えた画像も 502 で返す。一時的なゲートウェイ障害とは応答コードで区別する。
            if response.statusCode == 502, response.expectedContentLength <= 4096 {
                var body = Data()
                for try await byte in bytes.prefix(4096) { body.append(byte) }
                if let error = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
                   error["code"] as? String == "unsupported_federated_image" {
                    throw PermanentImageError.missing
                }
            }
            guard (200..<300).contains(response.statusCode) else { throw ZooError.invalidResponse }
            guard response.expectedContentLength <= maximumImageBytes else { throw PermanentImageError.invalidImage }
            var data = Data()
            for try await byte in bytes {
                if data.count >= maximumImageBytes { throw PermanentImageError.invalidImage }
                data.append(byte)
            }
            try Task.checkCancellation()
            let etag = response.value(forHTTPHeaderField: "ETag")
            let modified = response.value(forHTTPHeaderField: "Last-Modified")
            let validators = RemoteImageValidators(urlDigest: digest,
                etag: etag.flatMap { !$0.isEmpty && $0.utf8.count <= 1024 ? $0 : nil },
                lastModified: modified.flatMap { !$0.isEmpty && $0.utf8.count <= 256 ? $0 : nil })
            return (data, validators.etag != nil || validators.lastModified != nil ? validators : nil)
        }
        throw ZooError.invalidResponse
    }
}
