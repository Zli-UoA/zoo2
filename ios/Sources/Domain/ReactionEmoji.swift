import Foundation
import ZooCore

typealias ReactionEmoji = ZooCore.ReactionEmoji

extension ReactionEmoji {
    @MainActor static func kitchenCatalog() async -> KitchenCatalog? {
        let task = catalogTask ?? makeCatalogTask()
        catalogTask = task
        let catalog = await task.value
        if catalog == nil {
            catalogTask = nil
        } else {
            resolvedCatalog = catalog
        }
        return catalog
    }

    @MainActor static func kitchenImageURL(_ value: String) async -> URL? {
        guard let parts = kitchenParts(value), let catalog = await kitchenCatalog() else { return nil }
        return catalog.imageURL(left: parts[0], right: parts[1])
    }

    @MainActor static func cachedKitchenImageURL(_ value: String) -> URL? {
        guard let parts = kitchenParts(value) else { return nil }
        return resolvedCatalog?.imageURL(left: parts[0], right: parts[1])
    }

    @MainActor private static var resolvedCatalog: KitchenCatalog?

    @MainActor private static var catalogTask: Task<KitchenCatalog?, Never>?

    /// 失敗(nil)したタスクは保持せず、次の呼び出しで読み込み直す。
    @MainActor static func makeCatalogTask(
        resource: String = "emoji-kitchen", bundle: Bundle = .main
    ) -> Task<KitchenCatalog?, Never> {
        Task { @concurrent () -> KitchenCatalog? in
            guard let url = bundle.url(forResource: resource, withExtension: "json") else { return nil }
            return try? KitchenCatalog(data: Data(contentsOf: url))
        }
    }
}
