import SwiftUI

@MainActor
enum AppOrientation {
    private struct Grant {
        let scene: UIWindowScene
        /// 横向きだけに固定する（通話の映像の全画面）。false なら縦横を許す（添付の閲覧）。
        let landscapeOnly: Bool
    }

    private static var grants: [UUID: Grant] = [:]

    /// iPhone の通常画面は縦向きだけ（Info.plist は横向きも宣言し、ここで画面ごとに絞る）。
    /// 添付の閲覧中は縦横を許し、通話の映像の全画面の間は横向きに固定する。iPad は常にすべての向き。
    static func supportedOrientations(in scene: UIWindowScene?) -> UIInterfaceOrientationMask {
        guard UIDevice.current.userInterfaceIdiom == .phone else { return .all }
        let active = grants.values.filter { $0.scene === scene }
        if active.isEmpty { return .portrait }
        return active.contains { $0.landscapeOnly } ? .landscape : .allButUpsideDown
    }

    static func beginAttachment(_ id: UUID, in scene: UIWindowScene?) {
        begin(id, in: scene, landscapeOnly: false)
    }

    static func endAttachment(_ id: UUID) { end(id) }

    static func begin(_ id: UUID, in scene: UIWindowScene?, landscapeOnly: Bool) {
        guard let scene, grants[id] == nil else { return }
        grants[id] = Grant(scene: scene, landscapeOnly: landscapeOnly)
        update(scene)
    }

    static func end(_ id: UUID) {
        guard let grant = grants.removeValue(forKey: id) else { return }
        update(grant.scene)
    }

    private static func update(_ scene: UIWindowScene) {
        var controller = scene.keyWindow?.rootViewController
        while let current = controller {
            current.setNeedsUpdateOfSupportedInterfaceOrientations()
            controller = current.presentedViewController
        }
        // 閲覧終了後は端末を持ち直さなくても通常画面を縦向きへ戻す。
        scene.requestGeometryUpdate(.iOS(interfaceOrientations: supportedOrientations(in: scene)))
    }
}

/// 表示している間だけ向きの制限を緩める。画面が消える（閉じる・親ごと外れる）と元の向きへ戻す。
struct AttachmentOrientation: UIViewControllerRepresentable {
    var landscapeOnly = false

    func makeUIViewController(context: Context) -> Controller {
        let controller = Controller()
        controller.landscapeOnly = landscapeOnly
        return controller
    }
    func updateUIViewController(_ controller: Controller, context: Context) {}
    static func dismantleUIViewController(_ controller: Controller, coordinator: ()) {
        AppOrientation.end(controller.id)
    }

    final class Controller: UIViewController {
        let id = UUID()
        var landscapeOnly = false

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            AppOrientation.begin(id, in: view.window?.windowScene, landscapeOnly: landscapeOnly)
        }

        override func viewDidDisappear(_ animated: Bool) {
            super.viewDidDisappear(animated)
            AppOrientation.end(id)
        }
    }
}
