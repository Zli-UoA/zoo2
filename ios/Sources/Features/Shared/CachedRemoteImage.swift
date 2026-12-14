import SwiftUI

private struct RemoteImagesKey: EnvironmentKey {
    static let defaultValue: RemoteImageStore? = nil
}

extension EnvironmentValues {
    var remoteImages: RemoteImageStore? {
        get { self[RemoteImagesKey.self] }
        set { self[RemoteImagesKey.self] = newValue }
    }
}

struct CachedRemoteImage<Content: View>: View {
    let url: URL?
    var policy: RemoteImagePolicy = .refreshing
    var redirects: RemoteImageRedirects = .follow
    @ViewBuilder let content: (RemoteImageState?) -> Content
    @Environment(\.remoteImages) private var store
    @Environment(\.scenePhase) private var scenePhase

    init(stateFor url: URL?, policy: RemoteImagePolicy = .refreshing, redirects: RemoteImageRedirects = .follow,
         @ViewBuilder content: @escaping (RemoteImageState?) -> Content) {
        self.url = url
        self.policy = policy
        self.redirects = redirects
        self.content = content
    }

    init(url: URL?, policy: RemoteImagePolicy = .refreshing, redirects: RemoteImageRedirects = .follow,
         @ViewBuilder content: @escaping (Image?) -> Content) {
        self.init(stateFor: url, policy: policy, redirects: redirects) { state in content(state?.image.map(Image.init(uiImage:))) }
    }

    private struct LoadKey: Equatable {
        let storeID: UUID?
        let url: URL?
        let active: Bool
        let policy: RemoteImagePolicy
        let redirects: RemoteImageRedirects
    }

    var body: some View {
        let state = url.flatMap { store?.state(for: $0) }
        content(state)
            .task(id: LoadKey(storeID: store?.id, url: url, active: scenePhase == .active, policy: policy, redirects: redirects)) {
                guard scenePhase == .active, let store, let url, let state else { return }
                await store.watch([url: state], policy: policy, redirects: redirects)
            }
    }
}
