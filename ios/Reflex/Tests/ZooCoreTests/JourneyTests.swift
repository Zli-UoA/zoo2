import Foundation
import Testing

@Suite("CLI の画面操作")
final class JourneyTests {
    typealias Object = [String: Any]

    static var journeys: [String] {
        Bundle.module.urls(forResourcesWithExtension: "json", subdirectory: "Journeys")?
            .map { $0.deletingPathExtension().lastPathComponent }.sorted() ?? []
    }

    @Test("操作シナリオがテスト用バンドルに含まれる")
    func bundledJourneys() throws {
        try #require(!Self.journeys.isEmpty, "Journeys に JSON シナリオが見つかりません。")
    }

    @Test("固定データで操作し、各応答の指定項目だけを照合する", arguments: journeys)
    func journey(_ name: String) async throws {
        let url = try #require(Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Journeys"))
        let steps = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [Object])
        try #require(!steps.isEmpty, "\(name) に操作がありません。")
        try await runCLI(name: name, steps: steps)
    }

    @Test("入出力がパイプの容量を超えても各操作の応答を読み取れる")
    func longSession() async throws {
        let text = String(repeating: "あ", count: 24_000)
        try await runCLI(name: "長い入力", steps: [
            ["command": "do", "action": "selectTab", "input": ["tab": "search"], "expect": ["name": "search"]],
            ["command": "do", "action": "setText", "input": ["text": text], "expect": ["state": ["text": text]]],
            ["command": "do", "action": "setText", "input": ["text": text], "expect": ["state": ["text": text]]],
        ])
    }

    private func runCLI(name: String, steps: [Object]) async throws {
        let process = Process()
        process.executableURL = Bundle(for: Self.self).bundleURL.deletingLastPathComponent().appendingPathComponent("zoo-reflex")
        let input = Pipe(), output = Pipe()
        process.standardInput = input
        process.standardOutput = output
        try process.run()
        defer { try? input.fileHandleForWriting.close() }
        var replies = output.fileHandleForReading.bytes.lines.makeAsyncIterator()
        // 先に全件書くと、長いシナリオでは両側のパイプが満杯になって互いに待ち続ける。
        for (index, step) in steps.enumerated() {
            var command = step
            let expected = try #require(command.removeValue(forKey: "expect") as? Object)
            var data = try JSONSerialization.data(withJSONObject: command)
            data.append(0x0A)
            try input.fileHandleForWriting.write(contentsOf: data)
            let context = "\(name) の \(index + 1) 件目、操作 \(step["action"] ?? "ls")"
            let next = try await replies.next()
            let line = try #require(next, "\(context) に応答がありません。")
            let reply = try #require(JSONSerialization.jsonObject(with: Data(line.utf8)) as? Object)
            if expected["error"] == nil { try #require(reply["error"] == nil, "\(context) で \(reply)") }
            try check(expected, in: reply, context: context)
        }
        try input.fileHandleForWriting.close()
        let extra = try await replies.next()
        #expect(extra == nil)
        process.waitUntilExit()
        try #require(process.terminationStatus == 0)
    }

    private func check(_ expected: Object, in reply: Object, context: String) throws {
        for (key, value) in expected {
            let field = "\(context).\(key)"
            if let nested = value as? Object {
                try check(nested, in: #require(reply[key] as? Object, "\(field) がありません。\(reply)"), context: field)
            } else if value is NSNull {
                try #require(reply[key] == nil || reply[key] is NSNull, "\(field) が残っています。\(reply)")
            } else {
                try #require((value as? NSObject)?.isEqual(reply[key]) == true, "\(field) の期待値は \(value)、応答は \(reply)")
            }
        }
    }
}
