import Foundation
import ZooCore

extension SearchItem {
    var createdDate: Date? { ZooDate.parse(created_at) }
}

extension NativeChatClient {
    func search(q: String, type: GlobalSearchKind, cursor: String?, limit: Int, filters: SearchRequestFilters) async throws -> SearchPage {
        var query = filters.queryItems
        query["q"] = q
        query["type"] = type.apiValue
        query["limit"] = String(limit)
        query["cursor"] = cursor
        let bytes = try await api.data("api/search", query: query)
        return try JSONDecoder().decode(SearchPage.self, from: bytes)
    }
}
