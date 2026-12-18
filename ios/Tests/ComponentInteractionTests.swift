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

    // MARK: - 本文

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
}
