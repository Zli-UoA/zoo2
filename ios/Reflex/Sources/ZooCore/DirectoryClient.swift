import Foundation

@MainActor
public protocol DirectoryClient: Sendable {
    func joinedThreads(before: String?, through: String?) async throws -> ChannelThreadPage
    func channelPins(allowOfflineFallback: Bool) async throws -> ChannelPins
    func observeChannelPinChanges(receive: @MainActor () -> Void) async throws
    func setChannelPinned(id: String, pinned: Bool, expectedVersion: Int64) async throws -> ChannelPins
    /// `fresh` が偽のときは、オフラインのため保存済みの名簿を返している。
    func directorySnapshot() async throws -> (people: [Person], fresh: Bool)
    func members(channelID: String) async throws -> [ChannelMembership]
    /// `boundary` が真のときは最初の未読の位置も返す（50 件より古い未読へ移動するときだけ使う。保存済みの値は使わない）。
    func readState(channelID: String, allowCached: Bool, boundary: Bool) async throws -> ChannelReadState
    func markChannelRead(channelID: String) async throws -> ChannelReadState
    func createChannel(id: String, name: String, description: String, isPrivate: Bool, encrypted: Bool) async throws -> Channel
    func updateChannel(id: String, name: String?, description: String) async throws -> Channel
    func archiveChannel(id: String) async throws -> Channel
    func unarchiveChannel(id: String) async throws -> Channel
    func leaveChannel(id: String) async throws
    func addChannelMember(id: String, userID: String) async throws
    func removeChannelMember(id: String, userID: String) async throws
    /// `participants` が false のとき、参加者一覧を付けない（参加状態だけを読む。ヘッダーの操作の判定用）。
    func threadDetails(id: String, participants: Bool) async throws -> ThreadDetails
    func changeThread(id: String, action: ThreadAction) async throws -> ThreadDetails
    func directMessage(userIDs: [String], encrypted: Bool) async throws -> Channel
    func joinChannel(id: String) async throws
}
