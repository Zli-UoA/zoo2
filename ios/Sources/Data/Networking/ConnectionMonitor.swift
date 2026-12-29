import Foundation
import Network

/// 端末の回線の有無を知らせる（`NWPathMonitor`）。在席の共有処理が、回線のない間の送信・照会を止めるのに使う。
enum ConnectionMonitor {
    /// 回線の有無の変化。購読を始めると、まず現在の状態を流す。購読を終えると監視も止める。
    static func updates() -> AsyncStream<Bool> {
        AsyncStream { continuation in
            let box = MonitorBox()
            box.monitor.pathUpdateHandler = { path in continuation.yield(path.status == .satisfied) }
            continuation.onTermination = { _ in box.monitor.cancel() }
            box.monitor.start(queue: DispatchQueue(label: "works.zli.zoo.connection-monitor"))
        }
    }

    /// 監視は専用のキューでだけ呼び出しを受けるので、閉包の間で渡してよい。
    private final class MonitorBox: @unchecked Sendable {
        let monitor = NWPathMonitor()
    }
}
