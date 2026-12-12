import Foundation
import Synchronization
import Testing
@testable import Zoo

@MainActor @Suite("操作部品", .timeLimit(.minutes(1)))
struct ComponentInteractionTests {
    private func option(_ value: String, default isDefault: Bool = false) -> JSONValue {
        .object(["label": .string(value.uppercased()), "value": .string(value), "default": .bool(isDefault)])
    }

    private func doc(_ components: [JSONValue]) throws -> ComponentDocument {
        try #require(MessageComponents.parse(.object(["flags": .number(0), "components": .array(components)])))
    }

    private func label(_ inner: JSONValue) -> JSONValue {
        .object(["type": .number(18), "label": .string("項目"), "component": inner])
    }

    private func input(_ id: String, _ extra: [String: JSONValue] = [:]) -> JSONValue {
        .object(["type": .number(4), "custom_id": .string(id)].merging(extra) { _, new in new })
    }

    // MARK: - 初期値

    @Test("初期値: 入力・チェック・日時・選択。何も選ばれていない単一選択は値を入れない")
    func initialValues() throws {
        let document = try doc([
            input("text", ["value": .string("既定")]),
            .object(["type": .number(23), "custom_id": .string("check"), "default": .bool(true)]),
            .object(["type": .number(1003), "custom_id": .string("date"), "initial_value": .string("2026-01-02")]),
            .object(["type": .number(1004), "custom_id": .string("time")]),
            .object(["type": .number(3), "custom_id": .string("multi"), "options": .array([option("a", default: true), option("b")])]),
            .object(["type": .number(3), "custom_id": .string("none"), "options": .array([option("a")])]),
            .object(["type": .number(21), "custom_id": .string("radio"), "options": .array([option("a", default: true), option("b", default: true)])]),
            .object(["type": .number(21), "custom_id": .string("radio-none"), "options": .array([option("a")])]),
            .object(["type": .number(1001), "custom_id": .string("ext"), "initial_options": .array([option("x")])]),
            .object(["type": .number(5), "custom_id": .string("user"), "default_values": .array([.object(["id": .string("u1")])])]),
            .object(["type": .number(2), "custom_id": .string("button"), "label": .string("ボタン")]),
        ])
        let values = ComponentInteractionModel.initialValues(document)
        #expect(values["text"] == .text("既定"))
        #expect(values["check"] == .flag(true))
        #expect(values["date"] == .text("2026-01-02"))
        #expect(values["time"] == .text(""))
        #expect(values["multi"] == .list(["a"]))
        #expect(values["none"] == .list([]))
        #expect(values["radio"] == .text("a"))
        #expect(values["radio-none"] == nil)
        // `initial_options` は `default` がなくても選ばれている。
        #expect(values["ext"] == .list(["x"]))
        #expect(values["user"] == .list(["u1"]))
        #expect(values["button"] == nil)
    }

    @Test("Label は、グリッド・コンテナなど木のどこにあっても見つける")
    func findsLabels() throws {
        let nested = JSONValue.object(["type": .number(17), "components": .array([label(input("a"))])])
        #expect(ComponentInteractionModel.hasLabel(try doc([nested]).components))
        #expect(!ComponentInteractionModel.hasLabel(try doc([input("a")]).components))
        let grid = JSONValue.object(["type": .number(1014), "rows": .array([.array([.object(["component": label(input("g"))])])])])
        #expect(ComponentInteractionModel.labelledIDs(try doc([grid]).components) == ["g"])
    }

    // MARK: - 本文

    @Test("invoke の本文は Web と同じキーだけで、操作した値を全体の値に上書きする")
    func bodyShape() {
        let body = ComponentInteractionModel.body(kind: "action", surfaceID: nil, messageID: "m", channelID: "c", actionID: "go",
                                                  values: ["a": .text("x"), "go": .text("古い")], acted: .text("新しい"))
        #expect(Set(body.keys) == ["kind", "message_id", "channel_id", "action_id", "values"])
        #expect(body["values"] == .object(["a": .string("x"), "go": .string("新しい")]))
        let submit = ComponentInteractionModel.body(kind: "submit", surfaceID: "s", messageID: nil, channelID: nil, actionID: nil,
                                                    values: ["flag": .flag(true), "list": .list(["a"])], acted: nil)
        #expect(Set(submit.keys) == ["kind", "surface_id", "values"])
        #expect(submit["values"] == .object(["flag": .bool(true), "list": .array([.string("a")])]))
    }

    @Test("values が 32768 バイトを超えたら送らない")
    func valueLimit() {
        #expect(!ComponentInteractionModel.exceedsLimit(["a": .text(String(repeating: "あ", count: 100))]))
        #expect(ComponentInteractionModel.exceedsLimit(["a": .text(String(repeating: "a", count: 40_000))]))
    }

    // MARK: - 検証

    @Test("送信前の検証: 必須・長さ・形式。メッセージでは Label の外の入力を必須にしない")
    func validation() throws {
        let document = try doc([
            label(input("name")),
            label(input("age", ["format": .string("number"), "min_value": .number(0), "max_value": .number(120), "required": .bool(false)])),
            label(input("mail", ["format": .string("email"), "required": .bool(false)])),
            label(input("site", ["format": .string("url"), "required": .bool(false)])),
            label(input("short", ["min_length": .number(3), "required": .bool(false)])),
            input("loose"),
            label(.object(["type": .number(21), "custom_id": .string("radio"), "options": .array([option("a")])])),
            label(.object(["type": .number(3), "custom_id": .string("select"), "options": .array([option("a")])])),
            label(.object(["type": .number(1003), "custom_id": .string("date"), "required": .bool(true)])),
        ])
        var values = ComponentInteractionModel.initialValues(document)
        var problems = ComponentInteractionModel.errors(in: document, values: values, labelsOnly: true)
        #expect(Set(problems.keys) == ["name", "radio", "date"], "必須の既定は TextInput と Radio。Select・数値・Label の外は対象外")
        problems = ComponentInteractionModel.errors(in: document, values: values, labelsOnly: false)
        #expect(Set(problems.keys) == ["name", "radio", "date", "loose"], "モーダルでは Label の外の入力も必須")

        values["name"] = .text("太郎"); values["radio"] = .text("a"); values["date"] = .text("2026-01-01"); values["loose"] = .text("x")
        values["age"] = .text("12.5"); values["mail"] = .text("a@b"); values["site"] = .text("ftp://x"); values["short"] = .text("ab")
        problems = ComponentInteractionModel.errors(in: document, values: values, labelsOnly: false)
        #expect(Set(problems.keys) == ["age", "mail", "site", "short"])
        values["age"] = .text("130")
        #expect(ComponentInteractionModel.errors(in: document, values: values, labelsOnly: false)["age"] != nil)
        values["age"] = .text("30"); values["mail"] = .text("a@b.c"); values["site"] = .text("https://x.test"); values["short"] = .text("abc")
        #expect(ComponentInteractionModel.errors(in: document, values: values, labelsOnly: false).isEmpty)
    }

    @Test("decimal が真なら小数を通し、選択の個数と重複を確かめる")
    func decimalAndCounts() throws {
        let decimal = try #require(try doc([input("n", ["format": .string("number"), "decimal": .bool(true)])]).components.first)
        #expect(ComponentInteractionModel.problem(decimal, .text("1.5")) == nil)
        #expect(ComponentInteractionModel.problem(decimal, .text("abc")) != nil)
        let select = try #require(try doc([.object(["type": .number(3), "custom_id": .string("s"), "max_values": .number(2),
                                                     "options": .array([option("a"), option("b"), option("c")])])]).components.first)
        #expect(ComponentInteractionModel.problem(select, .list(["a", "b"])) == nil)
        #expect(ComponentInteractionModel.problem(select, .list(["a", "b", "c"])) != nil)
        #expect(ComponentInteractionModel.problem(select, .list(["a", "a"])) != nil)
        #expect(ComponentInteractionModel.problem(select, .list([])) == nil)
    }

    // MARK: - 通信

    private func makeHarness(_ respond: @escaping @Sendable (URLRequest) async throws -> (Int, [String: String], Data)) throws -> ChatHarness {
        let harness = try ChatHarness()
        harness.stub(respond)
        return harness
    }

    @Test("invoke は /api/apps/{id}/invoke へ、Envelope のない応答を読む")
    func invokeRequest() async throws {
        let harness = try makeHarness { request in
            #expect(request.url?.path == "/api/apps/app-1/invoke")
            #expect(request.httpMethod == "POST")
            let payload = try JSONDecoder().decode([String: JSONValue].self, from: StubProtocol.body(request))
            #expect(payload["kind"] == .string("action"))
            return (200, [:], Data(#"{"event_id":"e1","request_id":null}"#.utf8))
        }
        defer { harness.close() }
        let result = try await harness.client.invokeApp(appID: "app-1", body: ["kind": .string("action")])
        #expect(result == AppInvokeResult(event_id: "e1", request_id: nil))
    }

    @Test("アプリや要求の ID にパスの区切りや .. を入れさせない")
    func rejectsUnsafeSegments() async throws {
        let harness = try makeHarness { _ in
            Issue.record("不正な ID は送らない")
            return (200, [:], Data("{}".utf8))
        }
        defer { harness.close() }
        for id in ["", "..", "a/b", "a b", "a?x=1", String(repeating: "a", count: 101)] {
            await #expect(throws: ZooError.self) { try await harness.client.invokeApp(appID: id, body: [:]) }
        }
        await #expect(throws: ZooError.self) { try await harness.client.appOptions(appID: "app", requestID: "../x") }
    }

    @Test("詳細・コメントの依頼は、決まったキーだけを送る")
    func entityRequest() async throws {
        let harness = try makeHarness { request in
            #expect(request.url?.path == "/api/apps/app-1/entities/requests")
            let payload = try JSONDecoder().decode([String: String].self, from: StubProtocol.body(request))
            #expect(payload == ["kind": "details", "url": "https://example.test/1", "message_id": "m", "channel_id": "c"])
            return (200, [:], Data(#"{"ok":true}"#.utf8))
        }
        defer { harness.close() }
        try await harness.client.requestAppEntity(appID: "app-1", kind: "details", url: "https://example.test/1", messageID: "m", channelID: "c")
    }

    @Test("候補の応答の null は「候補なし」")
    func optionsNull() async throws {
        let harness = try makeHarness { request in
            #expect(request.url?.path == "/api/apps/app-1/options/req-1")
            return (200, [:], Data(#"{"options":null}"#.utf8))
        }
        defer { harness.close() }
        #expect(try await harness.client.appOptions(appID: "app-1", requestID: "req-1") == nil)
    }

    // MARK: - 状態と送信

    private func interaction(_ document: ComponentDocument, target: ComponentInteraction.Target, client: any ChatClient) -> ComponentInteraction {
        ComponentInteraction(document: document, target: target, client: client)
    }

    @Test("操作は 1 件ずつ。送信中の操作は捨てる")
    func singleFlight() async throws {
        let count = Mutex(0)
        let gate = AsyncStream<Void>.makeStream()
        let harness = try makeHarness { _ in
            count.withLock { $0 += 1 }
            var iterator = gate.stream.makeAsyncIterator()
            _ = await iterator.next()
            return (200, [:], Data(#"{"event_id":"e","request_id":null}"#.utf8))
        }
        defer { harness.close() }
        let document = try doc([.object(["type": .number(2), "custom_id": .string("go"), "label": .string("実行")])])
        let target = ComponentInteraction.Target(appID: "app-1", messageID: "m", channelID: "c")
        let model = interaction(document, target: target, client: harness.client)
        let first = Task { await model.invoke(actionID: "go", value: .text("")) }
        try await Task.sleep(for: .milliseconds(100))
        #expect(model.busy)
        await model.invoke(actionID: "go", value: .text(""))
        gate.continuation.yield(())
        await first.value
        #expect(count.withLock { $0 } == 1)
        #expect(!model.busy)
    }

    @Test("action はボタンの value を送り、成功すると画面の取得を依頼する。失敗は決まった文言にする")
    func actionResult() async throws {
        let bodies = Mutex<[[String: JSONValue]]>([])
        let status = Mutex(200)
        let harness = try makeHarness { request in
            let payload = try JSONDecoder().decode([String: JSONValue].self, from: StubProtocol.body(request))
            bodies.withLock { $0.append(payload) }
            let code = status.withLock { $0 }
            return (code, [:], Data(code == 200 ? #"{"event_id":"e","request_id":null}"#.utf8 : #"{"error":"x"}"#.utf8))
        }
        defer { harness.close() }
        let document = try doc([input("name"), .object(["type": .number(2), "custom_id": .string("go"), "label": .string("実行"), "value": .string("v")])])
        let model = interaction(document, target: .init(appID: "app-1", messageID: "m", channelID: "c"), client: harness.client)
        let invoked = Mutex(0)
        model.onInvoked = { invoked.withLock { $0 += 1 } }
        model.set("name", .text("太郎"))
        await model.invoke(actionID: "go", value: .text("v"))
        #expect(invoked.withLock { $0 } == 1)
        #expect(model.error == nil)
        let sent = try #require(bodies.withLock { $0.first })
        #expect(sent["values"] == .object(["name": .string("太郎"), "go": .string("v")]))
        #expect(sent["message_id"] == .string("m") && sent["channel_id"] == .string("c") && sent["surface_id"] == nil)
        // 403 / 404 は操作の失敗として出し、ログアウトにはしない。
        status.withLock { $0 = 403 }
        var expired = false
        model.onExpiredSession = { expired = true }
        await model.invoke(actionID: "go", value: .text("v"))
        #expect(model.error == ComponentInteraction.actionFailed)
        #expect(!expired)
        #expect(invoked.withLock { $0 } == 1)
    }

    @Test("送り先のアプリがなければ、何も送らない")
    func noAppNoRequest() async throws {
        let harness = try makeHarness { _ in
            Issue.record("アプリのない描画は送らない")
            return (200, [:], Data("{}".utf8))
        }
        defer { harness.close() }
        let document = try doc([.object(["type": .number(2), "custom_id": .string("go"), "label": .string("実行")])])
        let model = interaction(document, target: .init(), client: harness.client)
        await model.invoke(actionID: "go", value: .text(""))
        await model.submit()
        #expect(!model.canInvoke && !model.isForm)
    }

    @Test("送信: Label があるメッセージは送信ボタンを持つ。検証に通らなければ送らず、通れば submit を 1 回送る")
    func submitFlow() async throws {
        let bodies = Mutex<[[String: JSONValue]]>([])
        let harness = try makeHarness { request in
            bodies.withLock { $0.append((try? JSONDecoder().decode([String: JSONValue].self, from: StubProtocol.body(request))) ?? [:]) }
            return (200, [:], Data(#"{"event_id":"e","request_id":null}"#.utf8))
        }
        defer { harness.close() }
        let document = try doc([label(input("name"))])
        let model = interaction(document, target: .init(appID: "app-1", messageID: "m", channelID: "c"), client: harness.client)
        #expect(model.isForm)
        var done = 0
        model.onDone = { done += 1 }
        await model.submit()
        #expect(bodies.withLock { $0.isEmpty })
        #expect(model.fieldErrors["name"] != nil)
        model.set("name", .text("太郎"))
        #expect(model.fieldErrors["name"] == nil)
        await model.submit()
        let sent = try #require(bodies.withLock { $0.first })
        #expect(sent["kind"] == .string("submit") && sent["action_id"] == nil)
        #expect(sent["values"] == .object(["name": .string("太郎")]))
        #expect(done == 1)
    }

    @Test("文書が変わったら値を作り直し、世代を進める。同じ文書では何もしない")
    func resetOnDocumentChange() throws {
        let first = try doc([input("a", ["value": .string("1")])])
        let model = interaction(first, target: .init(appID: "app-1"), client: PreviewChatClient())
        model.set("a", .text("編集"))
        model.reset(to: first)
        #expect(model.value("a") == .text("編集") && model.generation == 0)
        model.reset(to: try doc([input("a", ["value": .string("2")])]))
        #expect(model.value("a") == .text("2") && model.generation == 1)
    }

    @Test("ExternalSelect は候補の取得に共有の busy・error を使わない。応答がなければ nil")
    func externalOptions() async throws {
        let paths = Mutex<[String]>([])
        let harness = try makeHarness { request in
            paths.withLock { $0.append(request.url?.path ?? "") }
            if request.url?.path.hasSuffix("/invoke") == true {
                let payload = try JSONDecoder().decode([String: JSONValue].self, from: StubProtocol.body(request))
                #expect(payload["kind"] == .string("options") && payload["action_id"] == .string("ext"))
                #expect(payload["values"] == .object(["query": .string("さくら")]))
                return (200, [:], Data(#"{"event_id":"e","request_id":"req-1"}"#.utf8))
            }
            return (200, [:], Data(#"{"options":[{"label":"さくら","value":"s1"},{"bad":1}]}"#.utf8))
        }
        defer { harness.close() }
        let document = try doc([.object(["type": .number(1001), "custom_id": .string("ext")])])
        let model = interaction(document, target: .init(appID: "app-1", messageID: "m", channelID: "c"), client: harness.client)
        let found = await model.searchOptions(actionID: "ext", query: "さくら")
        #expect(found == [SelectOption(label: "さくら", value: "s1", description: nil, emoji: nil)])
        #expect(!model.busy && model.error == nil)
        #expect(paths.withLock { $0 } == ["/api/apps/app-1/invoke", "/api/apps/app-1/options/req-1"])
    }

    // MARK: - 画面（モーダル・一時の返信）

    @Test("画面の取得は、操作の直後だけ見張り、残っていなければ止まる。バックグラウンドでは取らない")
    func surfacePolling() async throws {
        let calls = Mutex(0)
        let harness = try makeHarness { request in
            #expect(request.url?.path == "/api/app-surfaces")
            calls.withLock { $0 += 1 }
            return (200, [:], Data("[]".utf8))
        }
        defer { harness.close() }
        let surfaces = AppSurfaces(client: harness.client)
        surfaces.watch()
        try await Task.sleep(for: .milliseconds(200))
        #expect(calls.withLock { $0 } == 0, "前面でなければ取らない")
        surfaces.resume()
        try await Task.sleep(for: .milliseconds(300))
        let first = calls.withLock { $0 }
        #expect(first == 1)
        surfaces.suspend()
        surfaces.watch()
        try await Task.sleep(for: .milliseconds(200))
        #expect(calls.withLock { $0 } == first)
        surfaces.shutdown()
    }

    @Test("画面の一覧を読み、モーダルと一時の返信を分ける。閉じるのはサーバーで消せたときだけ")
    func surfaceList() async throws {
        let deleted = Mutex<[String]>([])
        let failDelete = Mutex(false)
        let harness = try makeHarness { request in
            if request.httpMethod == "DELETE" {
                if failDelete.withLock({ $0 }) { return (500, [:], Data("{}".utf8)) }
                deleted.withLock { $0.append(request.url?.path ?? "") }
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            }
            let rows = #"""
            [{"id":"m1","kind":"modal","app_id":"app-1","name":"フォーム","channel_id":null,"document":{"components":[{"type":10,"content":"a"}]}},
             {"id":"e1","kind":"ephemeral","app_id":"app-1","name":"返信","channel_id":"c1","document":{"blocks":[{"type":"text","text":"b"}]}},
             {"id":"e2","kind":"ephemeral","app_id":"app-1","name":"返信","channel_id":"c2","document":{}}]
            """#
            return (200, [:], Data(rows.utf8))
        }
        defer { harness.close() }
        let surfaces = AppSurfaces(client: harness.client)
        surfaces.resume()
        try await Task.sleep(for: .milliseconds(300))
        #expect(surfaces.modal?.id == "m1")
        #expect(surfaces.ephemerals(in: "c1").map(\.id) == ["e1"])
        #expect(surfaces.ephemerals(in: nil).isEmpty)
        #expect(surfaces.ephemerals(in: "c1").first?.legacyBlocks == [.text("b")])
        failDelete.withLock { $0 = true }
        await surfaces.dismiss("e1")
        #expect(surfaces.ephemerals(in: "c1").count == 1)
        failDelete.withLock { $0 = false }
        await surfaces.dismiss("e1")
        #expect(surfaces.ephemerals(in: "c1").isEmpty)
        #expect(deleted.withLock { $0 } == ["/api/app-surfaces/e1"])
        surfaces.shutdown()
    }

    // MARK: - 旧形式のブロック・日時

    @Test("旧形式のブロックは、操作できる部品にする。input は required を明示したときだけ必須")
    func legacyBlocks() throws {
        let blocks = MessageCards.blocks(.array([
            .object(["type": .string("button"), "action_id": .string("go"), "label": .string("実行"), "value": .string("v")]),
            .object(["type": .string("input"), "action_id": .string("name"), "label": .string("名前")]),
            .object(["type": .string("input"), "action_id": .string("req"), "label": .string("必須"), "required": .bool(true)]),
            .object(["type": .string("select"), "action_id": .string("kind"), "label": .string("種類"), "options": .array([.string("a"), .string("b")])]),
        ]))
        let controls = blocks.compactMap(\.control)
        #expect(controls.count == 4)
        #expect(controls[0].customID == "go" && controls[0].string("value") == "v")
        #expect(!ComponentInteractionModel.isRequired(controls[1]))
        #expect(ComponentInteractionModel.isRequired(controls[2]))
        #expect(controls[3].options.map(\.value) == ["a", "b"])
    }

    @Test("旧形式の select は、選んだ値を文字列で送り、選ぶまでは値を持たない")
    func legacySelectSendsText() throws {
        let blocks = MessageCards.blocks(.array([
            .object(["type": .string("select"), "action_id": .string("kind"), "label": .string("種類"), "options": .array([.string("a")])]),
        ]))
        let document = LegacyBlocksView.document(blocks)
        #expect(ComponentInteractionModel.initialValues(document).isEmpty)
        let select = try #require(document.components.first)
        #expect(ComponentInteractionModel.problem(select, .text("a")) == nil)
        let body = ComponentInteractionModel.body(kind: "action", surfaceID: nil, messageID: "m", channelID: "c", actionID: "kind",
                                                  values: [:], acted: .text("a"))
        #expect(body["values"] == .object(["kind": .string("a")]))
    }

    @Test("文字数はサーバーと同じ Unicode スカラー値で数える")
    func scalarLength() throws {
        let field = try #require(try doc([input("t", ["max_length": .number(5)])]).components.first)
        let family = "👨‍👩‍👧"   // 見た目は 1 文字、スカラー値は 5
        #expect(family.count == 1 && family.unicodeScalars.count == 5)
        #expect(ComponentInteractionModel.problem(field, .text(family)) == nil)
        #expect(ComponentInteractionModel.problem(field, .text(family + "a")) != nil)
        #expect(ComponentTextInputView.truncated(family + "abc", to: 5) == family)
    }

    @Test("アップロード中は送信しない。選び直した時点で古い添付を外し、失敗しても残さない")
    func uploadBlocksSubmit() async throws {
        let sent = Mutex(0)
        let started = AsyncStream<String>.makeStream()
        let gate = AsyncStream<Void>.makeStream()
        let harness = try makeHarness { request in
            if request.url?.path.hasSuffix("/invoke") == true {
                sent.withLock { $0 += 1 }
                return (200, [:], Data(#"{"event_id":"e","request_id":null}"#.utf8))
            }
            started.continuation.yield(request.url?.path ?? "")
            var iterator = gate.stream.makeAsyncIterator()
            _ = await iterator.next()
            return (500, [:], Data("{}".utf8))
        }
        defer { harness.close() }
        let document = try doc([label(.object(["type": .number(Double(ComponentType.fileUpload)), "custom_id": .string("f")]))])
        let target = ComponentInteraction.Target(appID: "app-1", messageID: "m", channelID: PreviewChatClient.channelID)
        let model = interaction(document, target: target, client: harness.client)
        model.set("f", .list(["old-attachment"]))
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".txt")
        try Data("x".utf8).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let uploading = Task {
            defer { started.continuation.finish() }
            await model.upload(id: "f", urls: [file], maximum: 1)
        }
        var requests = started.stream.makeAsyncIterator()
        let path = await requests.next()
        #expect(path == "/api/attachments/presign")
        #expect(model.uploading.contains("f"))
        #expect(model.value("f") == .list([]), "選び直した時点で、古い添付は外す")
        await model.submit()
        #expect(sent.withLock { $0 } == 0, "アップロード中は送らない")
        #expect(model.error == "ファイルをアップロード中です。終わってから送信してください。")
        gate.continuation.finish()
        await uploading.value
        #expect(model.uploadErrors["f"] != nil)
        #expect(model.value("f") == .list([]), "失敗しても古い ID は戻らない")
    }

    @Test("Int に収まらない数値の境界でも落ちずに、範囲のエラーを返す")
    func hugeNumberBoundary() throws {
        let field = try #require(try doc([input("n", ["format": .string("number"), "decimal": .bool(true), "max_value": .number(1e30)])]).components.first)
        #expect(ComponentInteractionModel.problem(field, .text("2e30")) != nil)
        let small = try #require(try doc([input("n", ["format": .string("number"), "max_value": .number(5)])]).components.first)
        #expect(ComponentInteractionModel.problem(small, .text("9")) == "5 以下で入力してください")
        let fine = try #require(try doc([input("n", ["format": .string("number"), "decimal": .bool(true), "min_value": .number(0.0000001)])]).components.first)
        #expect(ComponentInteractionModel.problem(fine, .text("0")) == "1e-07 以上で入力してください")
    }

    @Test("ExternalSelect の名前は値ごとに持つ")
    func optionLabelsPerValue() throws {
        let model = interaction(try doc([input("x")]), target: .init(appID: "app-1"), client: PreviewChatClient())
        model.setOptionLabel("x", value: "a", label: "A")
        model.setOptionLabel("x", value: "b", label: "B")
        #expect(model.optionLabel("x", value: "a") == "A" && model.optionLabel("x", value: "b") == "B")
        #expect(model.optionLabel("x", value: "c") == nil)
    }

    @Test("close は呼んだ時点でモーダルを外し、消せなければ、また出す")
    func closeIsImmediate() async throws {
        let gate = AsyncStream<Void>.makeStream()
        let harness = try makeHarness { request in
            if request.httpMethod == "DELETE" {
                var iterator = gate.stream.makeAsyncIterator()
                _ = await iterator.next()
                return (500, [:], Data("{}".utf8))
            }
            return (200, [:], Data(#"[{"id":"m1","kind":"modal","app_id":"app-1","name":"フォーム","channel_id":null,"document":{}}]"#.utf8))
        }
        defer { harness.close() }
        let surfaces = AppSurfaces(client: harness.client)
        surfaces.resume()
        try await Task.sleep(for: .milliseconds(300))
        #expect(surfaces.modal?.id == "m1")
        surfaces.close("m1")
        #expect(surfaces.modal == nil, "同期的に外れる。次のモーダルを選ぶときに、同じものを選ばない")
        gate.continuation.yield(())
        try await Task.sleep(for: .milliseconds(300))
        #expect(surfaces.modal?.id == "m1", "消せなかったので、また出す")
        surfaces.shutdown()
    }

    @Test("閉じる途中のモーダルは出し直さず、消せなかったら、また出す")
    func dismissingModal() async throws {
        let fail = Mutex(true)
        let gate = AsyncStream<Void>.makeStream()
        let harness = try makeHarness { request in
            if request.httpMethod == "DELETE" {
                var iterator = gate.stream.makeAsyncIterator()
                _ = await iterator.next()
                return fail.withLock { $0 } ? (500, [:], Data("{}".utf8)) : (200, [:], Data(#"{"ok":true}"#.utf8))
            }
            return (200, [:], Data(#"[{"id":"m1","kind":"modal","app_id":"app-1","name":"フォーム","channel_id":null,"document":{}}]"#.utf8))
        }
        defer { harness.close() }
        let surfaces = AppSurfaces(client: harness.client)
        surfaces.resume()
        try await Task.sleep(for: .milliseconds(300))
        #expect(surfaces.modal?.id == "m1")
        let closing = Task { await surfaces.dismiss("m1") }
        try await Task.sleep(for: .milliseconds(100))
        #expect(surfaces.modal == nil, "消している間は、同じ画面を出し直さない")
        gate.continuation.yield(())
        await closing.value
        #expect(surfaces.modal?.id == "m1", "消せなかったので、また出す")
        fail.withLock { $0 = false }
        let again = Task { await surfaces.dismiss("m1") }
        try await Task.sleep(for: .milliseconds(100))
        gate.continuation.yield(())
        await again.value
        #expect(surfaces.modal == nil && surfaces.surfaces.isEmpty)
        surfaces.shutdown()
    }

    @Test("日時は暦や言語に左右されず、日付は yyyy-MM-dd、時刻は HH:mm、日時は分単位の UNIX 秒で読み書きする")
    func dateFormats() throws {
        let date = try #require(ComponentDateView.date("2026-03-05", type: ComponentType.datePicker))
        #expect(ComponentDateView.string(date, type: ComponentType.datePicker) == "2026-03-05")
        let time = try #require(ComponentDateView.date("07:09", type: ComponentType.timePicker))
        #expect(ComponentDateView.string(time, type: ComponentType.timePicker) == "07:09")
        let moment = try #require(ComponentDateView.date("1700000030", type: ComponentType.dateTimePicker))
        #expect(ComponentDateView.string(moment, type: ComponentType.dateTimePicker) == "1699999980")
        #expect(ComponentDateView.date("", type: ComponentType.datePicker) == nil)
        #expect(ComponentDateView.date("not a date", type: ComponentType.datePicker) == nil)
    }
}
