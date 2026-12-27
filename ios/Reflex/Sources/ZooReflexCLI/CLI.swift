import Foundation
import ZooIntrospection

/// 取得側がエラーを握りつぶしても、実際の HTTP 通信を試みたセッションは失敗させる。
private final class BlockHTTP: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool {
        ["http", "https"].contains(request.url?.scheme?.lowercased())
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        FileHandle.standardError.write(Data("固定データの実行中に HTTP 通信が発生しました。\n".utf8))
        exit(1)
    }

    override func stopLoading() {}
}

@main
struct CLI {
    @MainActor
    static func main() async throws {
        guard URLProtocol.registerClass(BlockHTTP.self) else { throw URLError(.cannotLoadFromNetwork) }
        let session = Session { HeadlessWorkspace() }
        while let line = readLine() {
            let reply = try await session.respond(to: line)
            try FileHandle.standardOutput.write(contentsOf: Data((reply + "\n").utf8))
        }
    }
}
