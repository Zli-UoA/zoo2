import Testing
import ZooCore

@Suite("暗号化の解錠と競合")
@MainActor
struct EncryptionAccessTests {
    @Test("古い確認で競合が判明した場合もロックし、解錠し直した後には古い通知を反映しない")
    func conflict() {
        let access = EncryptionAccess()
        access.unlocked()
        let first = access.beginRefresh()
        let second = access.beginRefresh()
        access.failed("競合", changed: true, request: first)
        #expect(!access.loaded(.unlocked, request: second))
        #expect(access.status == .locked(.mismatch))
        access.unlocked()
        access.failed("競合", changed: true, request: second)
        #expect(access.status == .unlocked)
        #expect(access.error == nil)
    }

    @Test("再読込を開始した順に反映し、古い通信失敗は表示しない")
    func reload() {
        let access = EncryptionAccess()
        let first = access.beginRefresh()
        let second = access.beginRefresh()
        #expect(access.loaded(.unlocked, request: second))
        access.failed("接続に失敗しました。", changed: false, request: first)
        #expect(access.error == nil)
        #expect(!access.loaded(.notSetUp, request: first))
        #expect(access.status == .notSetUp)
        #expect(!access.loaded(.unlocked, request: access.beginRefresh()))
    }
}
