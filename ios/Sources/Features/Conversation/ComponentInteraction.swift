import Foundation
import ZooCore

typealias ComponentInteraction = ZooCore.ComponentInteraction

extension ComponentInteraction {
    convenience init(document: ComponentDocument, target: Target, client: any ChatClient) {
        self.init(document: document, target: target, client: client) { urls, channelID in
            let drafts = try await DraftAttachment.importing(urls, convertsHEIC: false)
            var ids: [String] = []
            for draft in drafts {
                try Task.checkCancellation()
                ids.append(try await client.upload(draft, channelID: channelID))
            }
            return (ids, drafts.map(\.fileName))
        }
    }
}
