import Foundation
import Observation

/// 操作部品の状態（入力値・送信中・エラー）と送信。Web の `ComponentTree` の `values`・`busy`・`error`・`invoke` に当たる。
/// 送るのはユーザーが操作したときだけで、同時に 1 件まで（送信中の操作は捨てる）。再送も自動ではしない。
@MainActor @Observable
public final class ComponentInteraction {
    public struct Target: Equatable {
        /// 操作の送り先のアプリ。`nil`（Webhook・Slack の取り込み・転送カード）なら、操作部品は押せない。
        public var appID: String?
        public var messageID: String?
        public var surfaceID: String?
        public var channelID: String?
        /// モーダル。入力をまとめて送信ボタンで送る。
        public var submit = false

        public init(appID: String? = nil, messageID: String? = nil, surfaceID: String? = nil,
                    channelID: String? = nil, submit: Bool = false) {
            self.appID = appID
            self.messageID = messageID
            self.surfaceID = surfaceID
            self.channelID = channelID
            self.submit = submit
        }
    }

    public static let actionFailed = "操作に失敗しました。権限と接続を確認してください。"

    public let target: Target
    private let client: any ChatComponentClient
    private let importFiles: @MainActor ([URL], String) async throws -> (ids: [String], names: [String])
    /// 送信が成功したとき（アプリの応答の画面を取りに行く）。
    @ObservationIgnored public var onInvoked: () -> Void = {}
    /// モーダルの送信が成功したとき。
    @ObservationIgnored public var onDone: () -> Void = {}
    @ObservationIgnored public var onExpiredSession: () -> Void = {}

    public private(set) var document: ComponentDocument
    public private(set) var values: [String: ComponentValue]
    public private(set) var busy = false
    public private(set) var error: String?
    public private(set) var fieldErrors: [String: String] = [:]
    public private(set) var uploading: Set<String> = []
    public private(set) var uploadErrors: [String: String] = [:]
    public private(set) var uploadNames: [String: [String]] = [:]
    /// ExternalSelect で選んだ候補の名前（検索結果の `label`。値だけでは表示できない）。
    public private(set) var optionLabels: [String: String] = [:]
    /// 文書が変わるたびに進む。開いていた確認や、遅れて終わった処理を捨てるのに使う。
    public private(set) var generation = 0

    public init(document: ComponentDocument, target: Target, client: any ChatComponentClient,
                importFiles: @escaping @MainActor ([URL], String) async throws -> (ids: [String], names: [String])) {
        self.importFiles = importFiles
        self.document = document
        self.target = target
        self.client = client
        values = ComponentInteractionModel.initialValues(document)
    }

    public var canInvoke: Bool { target.appID != nil }
    /// Label の入力欄をまとめて送る。モーダルと、Label のあるメッセージ。
    public var isForm: Bool { target.submit || (canInvoke && ComponentInteractionModel.hasLabel(document.components)) }

    /// アプリが文書を更新したら、入力値を新しい文書の初期値から作り直す。
    public func reset(to document: ComponentDocument) {
        guard document != self.document else { return }
        self.document = document
        values = ComponentInteractionModel.initialValues(document)
        busy = false
        error = nil
        fieldErrors = [:]
        uploading = []
        uploadErrors = [:]
        uploadNames = [:]
        optionLabels = [:]
        generation += 1
    }

    public func value(_ id: String?) -> ComponentValue? { id.flatMap { values[$0] } }

    public func set(_ id: String, _ value: ComponentValue) {
        values[id] = value
        fieldErrors[id] = nil
    }

    /// ボタンや、選んだときに送る部品。`value` は操作した部品の値。
    public func invoke(kind: String = "action", actionID: String?, value: ComponentValue?) async {
        guard canInvoke, !busy else { return }
        await send(kind: kind, actionID: actionID, acted: value)
    }

    /// 送信ボタン。入力を確かめ、通ったときだけ送る。
    public func submit() async {
        guard canInvoke, !busy else { return }
        // アップロード中の値は確定していない。古い添付 ID を送らないよう、終わるまで送らない。
        guard uploading.isEmpty else {
            error = "ファイルをアップロード中です。終わってから送信してください。"
            return
        }
        let problems = ComponentInteractionModel.errors(in: document, values: values, labelsOnly: !target.submit)
        fieldErrors = problems
        guard problems.isEmpty else {
            error = "入力内容を確認してください。"
            return
        }
        await send(kind: "submit", actionID: nil, acted: nil)
    }

    private func send(kind: String, actionID: String?, acted: ComponentValue?) async {
        guard let appID = target.appID else { return }
        var sent = values
        if let actionID, let acted { sent[actionID] = acted }
        guard !ComponentInteractionModel.exceedsLimit(sent) else {
            error = "入力が大きすぎて送れません。"
            return
        }
        let body = ComponentInteractionModel.body(kind: kind, surfaceID: target.surfaceID, messageID: target.messageID,
                                                  channelID: target.channelID, actionID: actionID, values: values, acted: acted)
        let epoch = generation
        busy = true
        error = nil
        defer { if epoch == generation { busy = false } }
        do {
            _ = try await client.invokeApp(appID: appID, body: body)
            onInvoked()
            if epoch == generation, kind == "submit" { onDone() }
        } catch ZooError.expiredSession {
            onExpiredSession()
        } catch {
            if epoch == generation { self.error = Self.actionFailed }
        }
    }

    // MARK: - ExternalSelect

    /// 値ごとに名前を持つ。確認で取り消されても、値と名前の組は食い違わない。
    public func setOptionLabel(_ id: String, value: String, label: String) { optionLabels[id + "\u{1F}" + value] = label }
    public func optionLabel(_ id: String, value: String) -> String? { optionLabels[id + "\u{1F}" + value] }

    /// 検索語に合う候補（`kind: "options"`）。共有の `busy`・`error` には触れず、失敗は握りつぶす（Web と同じ）。
    /// 返ってくるのは、アプリが答えたあとの候補。`nil` は、まだ・なし。
    public func searchOptions(actionID: String, query: String) async -> [SelectOption]? {
        guard let appID = target.appID else { return nil }
        let body = ComponentInteractionModel.body(kind: "options", surfaceID: target.surfaceID, messageID: target.messageID,
                                                  channelID: target.channelID, actionID: actionID, values: ["query": .text(query)], acted: nil)
        do {
            let result = try await client.invokeApp(appID: appID, body: body)
            guard let requestID = result.request_id, !Task.isCancelled else { return nil }
            guard let list = try await client.appOptions(appID: appID, requestID: requestID) else { return nil }
            return list.prefix(100).compactMap { raw in
                guard case .object(let object) = raw, case .string(let label) = object["label"],
                      case .string(let value) = object["value"] else { return nil }
                var description: String?
                if case .string(let text) = object["description"] { description = text }
                return SelectOption(label: label, value: value, description: description, emoji: nil)
            }
        } catch ZooError.expiredSession {
            onExpiredSession()
            return nil
        } catch { return nil }
    }

    // MARK: - FileUpload

    /// 選んだファイルを上げ、添付の ID を値にする。選び直したら置き換える。上限を超えた分は切り捨てる。
    public func upload(id: String, urls: [URL], maximum: Int) async {
        guard let channelID = target.channelID, !uploading.contains(id) else { return }
        let epoch = generation
        uploading.insert(id)
        uploadErrors[id] = nil
        // 選び直したら、前の添付はすぐ外す（置き換えに失敗しても、古い ID を送らない）。
        set(id, .list([]))
        uploadNames[id] = nil
        defer { if epoch == generation { uploading.remove(id) } }
        do {
            let result = try await importFiles(Array(urls.prefix(max(1, maximum))), channelID)
            // 古い文書の処理は、新しい文書には入れない。
            guard epoch == generation else { return }
            set(id, .list(result.ids))
            uploadNames[id] = result.names
        } catch ZooError.expiredSession {
            onExpiredSession()
        } catch {
            if epoch == generation { uploadErrors[id] = "ファイルを上げられませんでした。" }
        }
    }
}
