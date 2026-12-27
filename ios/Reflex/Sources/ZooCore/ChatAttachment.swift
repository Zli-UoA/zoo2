import Foundation
import Observation

@Observable @MainActor
public final class ChatAttachmentVisibility {
    public enum Action { case reveal(Bool), retry }
    public private(set) var revealed = false
    public private(set) var retry = 0
    private var automaticRetryUsed = false

    public init() {}

    public func canLoad(sensitive: Bool) -> Bool { !sensitive || revealed }

    public func send(action: Action) {
        switch action {
        case .reveal(let value): revealed = value
        case .retry: retry += 1
        }
    }

    public func shouldRetry(image: Bool) -> Bool {
        guard image, !automaticRetryUsed else { return false }
        automaticRetryUsed = true
        return true
    }
}

@Observable @MainActor
public final class ChatAttachmentExport<File> {
    public enum Destination: String, Decodable { case photos, files }
    public init() {}
    public struct Notice: Encodable {
        public let title: String
        public let message: String
    }
    public private(set) var isSaving = false
    public private(set) var presentsFileExport = false
    public private(set) var exportedFile: File?
    public var notice: Notice?
    @ObservationIgnored public private(set) var task: Task<Void, Never>?

    public func save(_ destination: Destination, allowed: @escaping @MainActor () -> Bool,
                     authorize: @escaping @MainActor () async throws -> Void,
                     download: @escaping @MainActor () async throws -> File,
                     write: @escaping @MainActor (File) async throws -> Void,
                     describe: @escaping @MainActor (Error) -> String?,
                     expired: @escaping @MainActor () -> Void) {
        guard allowed(), !isSaving, exportedFile == nil else { return }
        isSaving = true
        presentsFileExport = destination == .files
        // 開始済みの保存は、スクロールやプレビューを閉じる操作で中断しない。
        task = Task { [self] in
            notice = nil
            defer { isSaving = false; task = nil }
            do {
                if destination == .photos { try await authorize() }
                guard allowed() else { throw CancellationError() }
                let file = try await download()
                try Task.checkCancellation()
                guard allowed() else { throw CancellationError() }
                if destination == .photos {
                    try await write(file)
                    notice = Notice(title: "保存しました", message: "写真に保存しました。")
                } else {
                    exportedFile = file
                }
            } catch {
                guard !Task.isCancelled else { return }
                if case ZooError.expiredSession = error { expired() }
                else {
                    notice = Notice(title: "保存できませんでした",
                                    message: describe(error)
                                        ?? "添付ファイルを保存できませんでした。時間をおいて再度お試しください。")
                }
            }
        }
    }

    public func dismissFileExport() {
        task?.cancel()
        exportedFile = nil
        notice = nil
        presentsFileExport = false
    }
}
