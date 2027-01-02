import AVFAudio
import SwiftUI
@preconcurrency import WebRTC

struct CallCountLabel: View {
    let count: Int

    var body: some View {
        Label("\(count)", systemImage: "headphones")
            .labelStyle(.titleAndIcon)
            .font(.subheadline.weight(.semibold))
            .monospacedDigit()
            .foregroundStyle(.green)
            .fixedSize()
            .accessibilityElement(children: .ignore)
    }
}

struct ChannelCallButton: View {
    let store: CallStore
    let channel: Channel

    var body: some View {
        let count = store.participantCount(in: channel.id)
        Button {
            if store.channel == nil { store.start(channel: channel) }
            else { store.showingCall = true }
        } label: {
            Group {
                if count > 0 { CallCountLabel(count: count) }
                else { Image(systemName: "headphones") }
            }
            .padding(.horizontal, count > 0 ? AppDesign.horizontalInset : 0)
            .frame(minWidth: AppDesign.minimumControlSize, minHeight: AppDesign.minimumControlSize)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(store.channel != nil && store.channel?.id != channel.id)
        .fixedSize(horizontal: true, vertical: false)
        .accessibilityLabel("音声通話")
        .accessibilityValue(count > 0 ? "\(count)人が参加中" : "")
        .accessibilityIdentifier("start-call")
    }
}

struct CallBanner: View {
    let workspace: WorkspaceStore
    @State private var joinTask: Task<Void, Never>?
    @State private var joinID = UUID()
    @State private var joining = false
    @State private var declining = false
    private var calls: CallStore { workspace.calls }
    var body: some View {
        VStack(spacing: 0) {
            if let channel = calls.channel {
                Button { calls.showingCall = true } label: {
                    HStack(spacing: AppDesign.spacing) {
                        Image(systemName: calls.muted ? "mic.slash.fill" : "headphones")
                        Text("\(workspace.name(for: channel))・\(calls.connectionStatus)")
                        Spacer()
                        Image(systemName: "chevron.right")
                    }
                    .font(.callout)
                    .padding(.horizontal, AppDesign.horizontalInset)
                    .frame(minHeight: AppDesign.minimumControlSize)
                    .contentShape(Capsule())
                    .glassEffect(.regular.interactive(), in: Capsule())
                }
                .buttonStyle(.plain)
                .padding(.horizontal, AppDesign.horizontalInset).padding(.vertical, 4)
                .accessibilityIdentifier("active-call")
            } else if !calls.invitations.isEmpty || !calls.unsupportedInvitations.isEmpty {
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    if let invite = calls.invitations.first(where: {
                        (ZooDate.parse($0.expires_at) ?? .distantPast) > context.date &&
                        (workspace.systemCalls?.canPresentInvitation($0, at: context.date) ?? true)
                    }) {
                        HStack(spacing: AppDesign.spacing) {
                            Label("\(workspace.people[invite.inviter_id]?.name ?? "メンバー")から通話", systemImage: "phone.fill")
                            Spacer()
                            Button("拒否") {
                                joinID = UUID()
                                joinTask?.cancel()
                                joining = false
                                if workspace.systemCalls?.decline(invite) != true {
                                    declining = true
                                    Task { await calls.decline(invite); declining = false }
                                }
                            }.disabled(declining).buttonStyle(.glass).accessibilityIdentifier("incoming-call-decline")
                            Button("参加") {
                                if workspace.systemCalls?.answer(invite) == true { return }
                                let operation = UUID()
                                joinID = operation
                                joining = true
                                joinTask = Task {
                                    defer { if joinID == operation { joining = false; joinTask = nil } }
                                    do {
                                        let channel = try await workspace.client.channel(id: invite.channel_id)
                                        try Task.checkCancellation()
                                        guard joinID == operation, calls.invitations.contains(where: { $0.id == invite.id }),
                                              (ZooDate.parse(invite.expires_at) ?? .distantPast) > .now else { return }
                                        calls.start(channel: channel, invitationID: invite.id)
                                    } catch { if !Task.isCancelled { workspace.report(error) } }
                                }
                            }.disabled(joining || declining).buttonStyle(.glassProminent)
                                .tint(AppDesign.primary).foregroundStyle(AppDesign.primaryForeground)
                                .accessibilityIdentifier("incoming-call-answer")
                        }
                        .font(.callout).padding(AppDesign.horizontalInset)
                        .glassEffect(.regular, in: RoundedRectangle(cornerRadius: AppDesign.cornerRadius))
                        .padding(.horizontal, AppDesign.horizontalInset).padding(.vertical, 4)
                    } else if calls.unsupportedInvitations.contains(where: {
                        (ZooDate.parse($0.expires_at) ?? .distantPast) > context.date
                    }) {
                        Label(CallInvitation.unsupportedRoomMessage, systemImage: "phone.down")
                            .font(.callout).padding(AppDesign.horizontalInset)
                            .accessibilityIdentifier("incoming-call-unsupported")
                    }
                }
            }
        }
        .onDisappear { joinID = UUID(); joinTask?.cancel(); joinTask = nil; joining = false }
    }
}

struct CallView: View {
    @Bindable var store: CallStore
    let workspace: WorkspaceStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @State private var sheet: CallSheet?
    /// 横向きの全画面で拡大して見ている映像タイルの ID。
    @State private var fullScreenTileID: String?

    /// 招待・通信状況・参加者は、Android と同じくメニューから開くシートにする。
    private enum CallSheet: Identifiable {
        case invite(Channel), connection, participants
        var id: String {
            switch self {
            case .invite(let channel): "invite-\(channel.id)"
            case .connection: "connection"
            case .participants: "participants"
            }
        }
    }

    private var status: String {
        // 音声が通じているときだけ人数を出す。接続中・再接続中・失敗は、その状態を残す（人数は併記）。
        let state = store.connectionStatus
        guard store.ready, store.participants.count > 1 else { return state }
        return state == "通話中" ? "\(store.participants.count)人が参加中" : "\(state)（\(store.participants.count)人）"
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 24) {
                    if let channel = store.channel {
                        let tiles = store.videoTiles
                        if tiles.isEmpty {
                            CallPortrait()
                        } else {
                            // 映像があるときは、映像の面を上に広く取る（Android と同じ）。
                            CallVideoStage(tiles: tiles, mirrorsOwn: store.cameraFront, changingCamera: store.changingCamera,
                                           switchCamera: store.cameraSwitchable ? { store.switchCamera() } : nil,
                                           expand: { fullScreenTileID = $0 })
                                .containerRelativeFrame(.vertical) { length, _ in length * 0.45 }
                                .clipShape(RoundedRectangle(cornerRadius: AppDesign.cornerRadius))
                        }
                        header(channel)
                        outgoingInvitations
                        controls
                        Button { store.finish(); dismiss() } label: {
                            Label("通話を終了", systemImage: "phone.down.fill")
                                .frame(maxWidth: .infinity, minHeight: AppDesign.minimumControlSize)
                        }
                        .buttonStyle(.glassProminent).tint(.red)
                        .accessibilityIdentifier("call-end")
                    } else if store.error == nil {
                        Text("通話は終了しました。").foregroundStyle(.secondary)
                    }
                    if let error = store.error {
                        Text(error).foregroundStyle(.red).multilineTextAlignment(.center)
                            .accessibilityIdentifier("call-error")
                    }
                    if store.retryChannel != nil {
                        Button("再接続", systemImage: "arrow.clockwise") { store.retry() }
                            .buttonStyle(.glass).accessibilityIdentifier("call-retry")
                    }
                }
                .padding(.horizontal, 20).padding(.vertical, 16)
                .frame(maxWidth: 520)
                .frame(maxWidth: .infinity)
            }
            .background((colorScheme == .dark ? AppDesign.background : Color(.systemGroupedBackground)).ignoresSafeArea())
            .navigationTitle("音声通話").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { AppCloseButton { dismiss() } }
                if let channel = store.channel {
                    ToolbarItem(placement: .primaryAction) { menu(channel) }
                }
            }
            .sheet(item: $sheet) { sheet in
                switch sheet {
                case .invite(let channel): CallInviteView(store: store, workspace: workspace, channel: channel)
                case .connection: CallConnectionSheet(store: store)
                case .participants: CallParticipantsSheet(store: store, workspace: workspace)
                }
            }
            .onChange(of: store.ready) { _, ready in
                if !ready { sheet = nil }
            }
            .onChange(of: store.channel == nil) { _, ended in
                if ended { sheet = nil; fullScreenTileID = nil }
            }
            // 着信が届いたら全画面を閉じ、縦向きへ戻して応答の操作を見えるようにする。
            .onChange(of: store.invitations.count) { old, new in
                if new > old { fullScreenTileID = nil }
            }
            .fullScreenCover(isPresented: Binding(get: { fullScreenTileID != nil }, set: { if !$0 { fullScreenTileID = nil } })) {
                if let id = fullScreenTileID {
                    CallVideoFullScreen(store: store, tileID: id) { fullScreenTileID = nil }
                        .id(id)
                }
            }
        }
    }

    private func header(_ channel: Channel) -> some View {
        VStack(spacing: 6) {
            Text(workspace.name(for: channel)).font(.title2.weight(.semibold)).multilineTextAlignment(.center)
            Text(status).font(.callout).foregroundStyle(.secondary)
                .accessibilityIdentifier("call-connection-status")
            if !store.ready { ProgressView() }
            else if store.participants.count <= 1 {
                Text("ほかのメンバーの参加を待っています。").font(.callout).foregroundStyle(.secondary)
            }
            Text("ほかのアプリを開いても通話を続けられます。").font(.caption).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder private var outgoingInvitations: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let pending = store.pendingOutgoing(at: context.date)
            if !pending.isEmpty || store.invitationNotice != nil || store.invitationError != nil {
                VStack(spacing: AppDesign.spacing) {
                    ForEach(pending) { invitation in
                        HStack(spacing: AppDesign.spacing) {
                            Text("\(workspace.people[invitation.invitee_id]?.name ?? "メンバー")さんを呼び出し中…")
                            Spacer()
                            Button("取り消す") { Task { await store.cancelInvitation(invitation) } }
                                .disabled(!store.ready || store.cancellingInvitations.contains(invitation.id))
                                .accessibilityIdentifier("call-cancel-\(invitation.invitee_id)")
                        }
                    }
                    if let notice = store.invitationNotice { Text(notice).foregroundStyle(.secondary) }
                    if let error = store.invitationError { Text(error).foregroundStyle(.red) }
                }
                .font(.callout)
                .padding(AppDesign.horizontalInset)
                .callSurface(RoundedRectangle(cornerRadius: AppDesign.cornerRadius))
            }
        }
    }

    /// 並びは Android と同じく スピーカー・カメラ・ミュート（ミュートは最後）。切り替えは自分の映像の右上とメニューに置く。
    private var controls: some View {
        let showsCamera = store.channel != nil && store.ready && (store.roomMode == "sfu" || store.videoAvailable)
        return VStack(spacing: 12) {
            CallControlsLayout(spacing: 16) {
                if let channel = store.channel, !channel.is_dm {
                    CallToggle(title: "招待", systemImage: "person.badge.plus") { sheet = .invite(channel) }
                        .disabled(!store.ready)
                        .accessibilityLabel("メンバーを招待")
                        .accessibilityIdentifier("call-invite")
                }
                CallToggle(title: "スピーカー", systemImage: store.speakerEnabled ? "speaker.wave.2.fill" : "speaker.slash",
                           active: store.speakerEnabled) { store.toggleSpeaker() }
                    .disabled(!store.ready)
                    .accessibilityLabel(store.speakerEnabled ? "スピーカーをオフ" : "スピーカーをオン")
                if showsCamera {
                    let on = store.cameraOn || store.changingCamera
                    CallToggle(title: "カメラ", systemImage: store.cameraOn ? "video.fill" : "video.slash", active: on) { store.toggleCamera() }
                        .disabled(!store.videoAvailable)
                        .accessibilityLabel(on ? "カメラをオフにする" : "カメラをオンにする")
                        .accessibilityIdentifier("call-camera")
                }
                CallToggle(title: "ミュート", systemImage: store.muted ? "mic.slash.fill" : "mic", active: store.muted) { store.toggleMute() }
                    .disabled(!store.ready || store.changingMute)
                    .accessibilityLabel(store.muted ? "ミュートを解除" : "ミュート")
                    .accessibilityIdentifier("call-mute")
            }
            if showsCamera {
                if store.roomMode == "sfu" {
                    Text("大人数の通話では映像を使えません").font(.caption).foregroundStyle(.secondary)
                }
                if let error = store.cameraError {
                    Text(error).font(.caption).foregroundStyle(.red).accessibilityIdentifier("call-camera-error")
                }
            }
        }
    }

    private func menu(_ channel: Channel) -> some View {
        Menu {
            Button("参加者", systemImage: "person.2") { sheet = .participants }
                .accessibilityIdentifier("call-participants")
            Button("通信状況", systemImage: "waveform.path.ecg") { sheet = .connection }
                .accessibilityIdentifier("call-diagnostics")
            // 自分のタイルが小さくて右上のボタンを押しにくい画面でも切り替えられるよう、メニューにも置く（Android と同じ）。
            if store.cameraSwitchable, !store.changingCamera {
                Button("前面と背面のカメラを切り替える", systemImage: "arrow.triangle.2.circlepath.camera") { store.switchCamera() }
                    .accessibilityIdentifier("call-menu-camera-switch")
            }
        } label: {
            Image(systemName: "ellipsis")
        }
        .accessibilityLabel("その他の操作")
        .accessibilityIdentifier("call-menu")
    }
}

/// 操作の円形ボタンを中央寄せで並べ、幅に収まらないときは次の行へ折り返す（狭い画面で見切れない）。
private struct CallControlsLayout: Layout {
    var spacing: CGFloat

    private func rows(_ subviews: Subviews, width: CGFloat) -> [[Int]] {
        var rows: [[Int]] = [[]]
        var used: CGFloat = 0
        for index in subviews.indices {
            let w = subviews[index].sizeThatFits(.unspecified).width
            let next = rows[rows.count - 1].isEmpty ? w : used + spacing + w
            if next > width, !rows[rows.count - 1].isEmpty {
                rows.append([index]); used = w
            } else {
                rows[rows.count - 1].append(index); used = next
            }
        }
        return rows
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        let rows = rows(subviews, width: width)
        let heights = rows.map { $0.map { subviews[$0].sizeThatFits(.unspecified).height }.max() ?? 0 }
        let widths = rows.map { row in row.reduce(CGFloat(0)) { $0 + subviews[$1].sizeThatFits(.unspecified).width } + spacing * CGFloat(max(0, row.count - 1)) }
        return CGSize(width: min(width, widths.max() ?? 0), height: heights.reduce(0, +) + spacing * CGFloat(max(0, rows.count - 1)))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for row in rows(subviews, width: bounds.width) {
            let sizes = row.map { subviews[$0].sizeThatFits(.unspecified) }
            let total = sizes.reduce(CGFloat(0)) { $0 + $1.width } + spacing * CGFloat(max(0, row.count - 1))
            var x = bounds.midX - total / 2
            for (offset, index) in row.enumerated() {
                subviews[index].place(at: CGPoint(x: x, y: y), anchor: .topLeading, proposal: .unspecified)
                x += sizes[offset].width + spacing
            }
            y += (sizes.map(\.height).max() ?? 0) + spacing
        }
    }
}

private extension View {
    /// 通話画面の面。ライトでは、グレーの背景の上で白く浮かせる（Android の inputSurface と同じ役割）。
    func callSurface<S: Shape>(_ shape: S, active: Bool = false) -> some View {
        modifier(CallSurface(shape: shape, active: active))
    }
}

private struct CallSurface<S: Shape>: ViewModifier {
    let shape: S
    let active: Bool
    @Environment(\.colorScheme) private var colorScheme

    func body(content: Content) -> some View {
        content.background(active ? AppDesign.primary : (colorScheme == .dark ? AppDesign.surface : Color(.systemBackground)), in: shape)
    }
}

/// 映像がないときの、通話の中央の表示（Android の CallAvatar と同じ位置と大きさ）。
private struct CallPortrait: View {
    var body: some View {
        Image(systemName: "headphones")
            .font(.system(size: 40))
            .frame(width: 88, height: 88)
            .callSurface(Circle())
            .padding(.vertical, 12)
            .accessibilityHidden(true)
    }
}

/// 丸いボタンと、その下の短い名前。入っている間は黄色（Android の CallToggle と同じ）。
private struct CallToggle: View {
    let title: String
    let systemImage: String
    var active = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(spacing: 6) {
                Image(systemName: systemImage)
                    .font(.title3)
                    .foregroundStyle(active ? AppDesign.primaryForeground : Color.primary)
                    .frame(width: 56, height: 56)
                    .callSurface(Circle(), active: active)
                Text(title).font(.caption.weight(.semibold)).foregroundStyle(.primary)
            }
            .frame(minWidth: 72)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

/// 映像タイルを並べる。1 枚なら 1 列、4 枚までなら 2 列、それより多ければ 3 列。
private struct CallVideoStage: View {
    let tiles: [CallVideoTile]
    let mirrorsOwn: Bool
    /// カメラの開始・切り替えの途中。切り替えのボタンを無効にする（VoiceOver にも伝わる）。
    let changingCamera: Bool
    /// 自分の映像の右上に出す、前面と背面の切り替え。nil なら出さない（カメラが 1 台だけ・切り替えに失敗した）。
    let switchCamera: (() -> Void)?
    /// タイルを横向きの全画面で開く。
    let expand: (String) -> Void

    var body: some View {
        GeometryReader { proxy in
            let columns = tiles.count <= 1 ? 1 : tiles.count <= 4 ? 2 : 3
            let rows = max(1, (tiles.count + columns - 1) / columns)
            let spacing: CGFloat = 4
            let width = (proxy.size.width - spacing * CGFloat(columns - 1)) / CGFloat(columns)
            let height = (proxy.size.height - spacing * CGFloat(rows - 1)) / CGFloat(rows)
            LazyVGrid(columns: Array(repeating: GridItem(.fixed(width), spacing: spacing), count: columns), spacing: spacing) {
                ForEach(tiles) { tile in
                    CallVideoTileView(tile: tile, mirrored: tile.kind == .own && mirrorsOwn, changingCamera: changingCamera,
                                      switchCamera: tile.kind == .own ? switchCamera : nil,
                                      expand: { expand(tile.id) })
                        .frame(width: width, height: height)
                }
            }
        }
        .background(.black)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("映像")
        .accessibilityIdentifier("call-video-stage")
    }
}

private struct CallVideoTileView: View {
    let tile: CallVideoTile
    let mirrored: Bool
    let changingCamera: Bool
    let switchCamera: (() -> Void)?
    let expand: () -> Void

    var body: some View {
        Group {
            if tile.hidesPreview {
                Color.black.overlay { Image(systemName: "video.slash").foregroundStyle(.white).accessibilityHidden(true) }
            } else {
                CallVideoRenderer(track: tile.track, fit: tile.kind == .screen)
                    .scaleEffect(x: mirrored ? -1 : 1, y: 1)
            }
        }
            .background(.black)
            .clipShape(RoundedRectangle(cornerRadius: 6))
            .overlay(alignment: .bottomLeading) {
                VStack(alignment: .leading, spacing: 2) {
                    if let note = tile.note {
                        Text(note).font(.caption2).accessibilityIdentifier("call-video-quality")
                    }
                    Text(tile.name).font(.caption.weight(.semibold)).lineLimit(1)
                }
                .foregroundStyle(.white)
                .padding(.horizontal, 6).padding(.vertical, 3)
                .background(.black.opacity(0.55), in: RoundedRectangle(cornerRadius: 4))
                .padding(4)
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("call-video-\(tile.id)")
            .overlay(alignment: .topTrailing) {
                if let switchCamera {
                    Button(action: switchCamera) {
                        Image(systemName: "arrow.triangle.2.circlepath.camera")
                            .font(.system(size: 20))
                            .foregroundStyle(.white)
                            .frame(width: 36, height: 36)
                            .background(.black.opacity(0.55), in: Circle())
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(changingCamera)
                    .opacity(changingCamera ? 0.5 : 1)
                    .accessibilityLabel("前面と背面のカメラを切り替える")
                    .accessibilityIdentifier("call-camera-switch")
                }
            }
            .overlay(alignment: .topLeading) {
                Button(action: expand) {
                    Image(systemName: "arrow.up.left.and.arrow.down.right")
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(.white)
                        .frame(width: 36, height: 36)
                        .background(.black.opacity(0.55), in: Circle())
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(tile.name)の映像を全画面で拡大して見る")
                .accessibilityIdentifier("call-video-expand-\(tile.id)")
            }
    }
}

/// 映像タイルを横向きの全画面で出し、拡大・移動できるようにする。
/// 向きは AppOrientation で、この画面がある間だけ横向きに固定する（iPhone。iPad は制限しない）。
/// 閉じる・通話が終わる・着信で親が閉じると、viewDidDisappear／dismantle で元の縦向きへ戻る。
#if DEBUG
struct CallVideoZoomPreview: View {
    let store: CallStore

    var body: some View {
        CallVideoFullScreen(store: store, tileID: "preview") {}
    }
}
#endif

private struct CallVideoFullScreen: View {
    let store: CallStore
    let tileID: String
    let close: () -> Void
    @State private var zoom = CallVideoZoom()
    /// ピンチ・ドラッグの開始時の値。ジェスチャーの値は開始からの相対値なので、ここに掛け合わせる。
    @State private var pinchBase: Double?
    @State private var dragBase: CGSize?

    private var tile: CallVideoTile? { store.videoTiles.first { $0.id == tileID } }

    var body: some View {
        GeometryReader { proxy in
            let size = proxy.size
            ZStack {
                Color.black
                #if DEBUG
                if tileID == "preview", let data = PreviewImage.data(for: "/wide.png"), let frame = UIImage(data: data) {
                    Image(uiImage: frame).resizable().scaledToFit()
                        .scaleEffect(zoom.scale).offset(zoom.offset)
                }
                #endif
                if let tile {
                    // 鏡像は内側でかけ、拡大・移動は外側でかける（指の動きと映像の動きをそろえる）。
                    // 全画面では切り抜かずに全体を見せるため、カメラも scaleAspectFit にする。
                    CallVideoRenderer(track: tile.track, fit: true)
                        .scaleEffect(x: tile.kind == .own && store.cameraFront ? -1 : 1, y: 1)
                        .scaleEffect(zoom.scale)
                        .offset(zoom.offset)
                        .accessibilityLabel("\(tile.name)の映像")
                        .accessibilityValue("\(zoom.percent)%")
                        .accessibilityIdentifier("call-video-fullscreen-\(tile.id)")
                }
            }
            .frame(width: size.width, height: size.height)
            .clipped()
            .contentShape(Rectangle())
            .gesture(
                MagnifyGesture()
                    .onChanged { value in
                        let base = pinchBase ?? zoom.scale
                        pinchBase = base
                        zoom.setScale(base * value.magnification, in: size)
                    }
                    .onEnded { _ in pinchBase = nil }
                    .simultaneously(with: DragGesture(minimumDistance: 1)
                        .onChanged { value in
                            let base = dragBase ?? zoom.offset
                            dragBase = base
                            zoom.setOffset(CGSize(width: base.width + value.translation.width,
                                                  height: base.height + value.translation.height), in: size)
                        }
                        .onEnded { _ in dragBase = nil })
            )
            .onTapGesture(count: 2) { withAnimation(.snappy) { zoom.reset() } }
            .accessibilityAction(named: "100%に戻す") { zoom.reset() }
            .overlay(alignment: .topLeading) {
                Button(action: close) {
                    Image(systemName: "xmark")
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(.white)
                        .frame(width: 36, height: 36)
                        .background(.black.opacity(0.55), in: Circle())
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("全画面を閉じる")
                .accessibilityIdentifier("call-video-fullscreen-close")
                .padding(8)
            }
            .overlay(alignment: .bottom) {
                CallVideoZoomControls(zoom: $zoom, size: size)
                    .padding(.bottom, 8)
            }
        }
        // 映像は画面いっぱいに出し、閉じる・拡大の操作は安全領域（ノッチ・ホームインジケーター）の内側に置く。
        .background(Color.black.ignoresSafeArea())
        .statusBarHidden()
        // ホームインジケーターは薄くするだけにする（隠し切ると下端のスワイプが 2 回になり、操作の邪魔になる）。
        .persistentSystemOverlays(.hidden)
        .background { AttachmentOrientation(landscapeOnly: true).frame(width: 0, height: 0) }
        .onChange(of: tile == nil) { _, missing in
            // 相手が映像を止めた・退出したら閉じる。
            if missing { close() }
        }
        .onAppear { if tile == nil { close() } }
        .accessibilityIdentifier("call-video-fullscreen")
    }
}

/// 「− ・スライダー・＋」と倍率。スライダーは対数で、100%〜800% を動かす。
private struct CallVideoZoomControls: View {
    @Binding var zoom: CallVideoZoom
    let size: CGSize

    var body: some View {
        HStack(spacing: 8) {
            Button { withAnimation(.snappy) { zoom.zoomOut(in: size) } } label: {
                Image(systemName: "minus").frame(width: 44, height: 44).contentShape(Rectangle())
            }
            .disabled(!zoom.canZoomOut)
            .accessibilityLabel("縮小")
            .accessibilityIdentifier("call-video-zoom-out")
            Slider(value: Binding(get: { CallVideoZoom.sliderPosition(for: zoom.scale) },
                                  set: { zoom.setSliderPosition($0, in: size) }),
                   in: 0...1)
                .frame(width: 200)
                .accessibilityLabel("拡大率")
                .accessibilityValue("\(zoom.percent)%")
                .accessibilityIdentifier("call-video-zoom-slider")
            Button { withAnimation(.snappy) { zoom.zoomIn(in: size) } } label: {
                Image(systemName: "plus").frame(width: 44, height: 44).contentShape(Rectangle())
            }
            .disabled(!zoom.canZoomIn)
            .accessibilityLabel("拡大")
            .accessibilityIdentifier("call-video-zoom-in")
            Text("\(zoom.percent)%")
                .font(.callout.monospacedDigit())
                .frame(minWidth: 52, alignment: .trailing)
                .accessibilityHidden(true) // 倍率はスライダーの値として読み上げる
        }
        .buttonStyle(.plain)
        .foregroundStyle(.white)
        .tint(.white)
        .padding(.horizontal, 12)
        .background(.black.opacity(0.55), in: Capsule())
    }
}

/// WebRTC の映像を Metal で描く。トラックが変わったら描画先を付け替える。
private struct CallVideoRenderer: UIViewRepresentable {
    let track: RTCVideoTrack
    let fit: Bool

    final class Coordinator {
        var track: RTCVideoTrack?
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> RTCMTLVideoView {
        let view = RTCMTLVideoView(frame: .zero)
        view.videoContentMode = fit ? .scaleAspectFit : .scaleAspectFill
        view.clipsToBounds = true
        track.add(view)
        context.coordinator.track = track
        return view
    }

    func updateUIView(_ view: RTCMTLVideoView, context: Context) {
        view.videoContentMode = fit ? .scaleAspectFit : .scaleAspectFill
        // receiver.track は読むたびに別のインスタンスを返すので、isEqual で比べる。
        // 外すときは、付けたときのインスタンスで外す（インスタンスごとに描画先を持つため）。
        guard context.coordinator.track != track else { return }
        context.coordinator.track?.remove(view)
        track.add(view)
        context.coordinator.track = track
    }

    static func dismantleUIView(_ view: RTCMTLVideoView, coordinator: Coordinator) {
        coordinator.track?.remove(view)
        coordinator.track = nil
    }
}

/// 通信状況。開いている間だけ統計を取得し、閉じたら止める。
private struct CallConnectionSheet: View {
    let store: CallStore
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    VStack(alignment: .leading, spacing: 4) {
                        if store.videoAvailable {
                            Picker("映像の送信", selection: Binding(get: { store.qualityLimit }, set: { store.qualityLimit = $0 })) {
                                Text("自動").tag(CallQualityLevel.high)
                                Text("通信量を節約").tag(CallQualityLevel.medium)
                                Text("音声優先").tag(CallQualityLevel.low)
                            }.pickerStyle(.menu)
                        }
                        Text("自分").bold()
                        CallDiagnosticsRow(label: "接続状態", value: store.connectionStatus, id: "call-diagnostics-state")
                        CallDiagnosticsRow(label: "ミュート", value: store.muted ? "あり" : "なし", id: "call-diagnostics-muted")
                        // マイクのデバイス名は表示しない。トラックの状態だけを出す。
                        CallDiagnosticsRow(label: "マイク", value: store.microphoneState ?? "-", id: "call-diagnostics-mic")
                    }
                    VStack(alignment: .leading, spacing: 4) {
                        Text("サーバー").bold()
                        CallDiagnosticsRow(label: "通話サーバー", value: store.ready ? "接続済み" : "未接続", id: "call-diagnostics-server")
                        TimelineView(.periodic(from: .now, by: 1)) { context in
                            CallDiagnosticsRow(label: "最終 heartbeat",
                                               value: CallDiagnosticsFormat.heartbeat(lastSuccess: store.lastHeartbeatAt, now: context.date),
                                               id: "call-diagnostics-heartbeat")
                        }
                        CallDiagnosticsRow(label: "失敗回数", value: "\(store.heartbeatFailures)", id: "call-diagnostics-heartbeat-failures")
                        CallDiagnosticsRow(label: "ICE サーバー",
                                           value: store.iceServerKinds.isEmpty ? "-" : store.iceServerKinds.joined(separator: ", "),
                                           id: "call-diagnostics-ice")
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        Text("参加者との通信").bold()
                        if store.diagnostics.isEmpty {
                            Text("接続中の参加者はいません").foregroundStyle(.secondary)
                                .accessibilityIdentifier("call-diagnostics-no-peers")
                        }
                        ForEach(store.diagnostics) { peer in
                            CallPeerDiagnosticsView(
                                name: store.participants.first { $0.id == peer.id }?.name ?? "参加者", peer: peer)
                        }
                    }
                }
                .font(.callout)
                .padding(20)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("call-diagnostics-sheet")
            }
            .navigationTitle("通信状況").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { AppCloseButton { dismiss() } } }
            .task {
                while !Task.isCancelled {
                    await store.refreshDiagnostics()
                    do { try await Task.sleep(for: .seconds(2)) } catch { return }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

private struct CallParticipantsSheet: View {
    let store: CallStore
    let workspace: WorkspaceStore
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            AppForm {
                Section("参加者（\(store.participants.count)人）") {
                    ForEach(store.participants) { person in
                        HStack(spacing: AppDesign.spacing) {
                            AvatarView(name: person.name, url: workspace.people[person.user_id]?.avatarURL)
                            Text(person.name)
                            if let state = store.peerStates[person.id], state != .connected {
                                Text(state.label).font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                            if person.is_muted { Image(systemName: "mic.slash.fill").accessibilityLabel("ミュート中") }
                        }
                    }
                }
            }
            .navigationTitle("参加者").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { AppCloseButton { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
    }
}

private struct CallDiagnosticsRow: View {
    let label: String
    let value: String
    var id: String?

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(label).foregroundStyle(.secondary)
            Spacer(minLength: 0)
            Text(value).fontWeight(.medium).lineLimit(1).truncationMode(.tail)
                .accessibilityIdentifier(id ?? "")
        }
    }
}

private struct CallPeerDiagnosticsView: View {
    let name: String
    let peer: CallPeerDiagnostics

    private var qualityColor: Color {
        switch peer.stats.quality {
        case .good: .green
        case .fair: .orange
        case .poor: .red
        case .unknown: .secondary.opacity(0.4)
        }
    }

    var body: some View {
        let stats = peer.stats
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 8) {
                Circle().fill(qualityColor).frame(width: 8, height: 8).accessibilityHidden(true)
                Text(name).fontWeight(.medium).lineLimit(1)
                Spacer(minLength: 0)
                Text(stats.quality.label).foregroundStyle(.secondary)
                    .accessibilityIdentifier("call-diagnostics-peer-quality-\(peer.id)")
            }
            CallDiagnosticsRow(label: "接続状態", value: "\(peer.state.label) / \(peer.iceState)")
            CallDiagnosticsRow(label: "経路", value: stats.candidateType ?? "-")
            CallDiagnosticsRow(label: "遅延", value: CallDiagnosticsFormat.ms(stats.rttMs))
            CallDiagnosticsRow(label: "音声ロス（受信・累計）", value: CallDiagnosticsFormat.percent(stats.lossRatio))
            CallDiagnosticsRow(label: "音声ロス（送信・直近）", value: CallDiagnosticsFormat.percent(stats.outboundLossRatio))
            CallDiagnosticsRow(label: "ジッタ", value: CallDiagnosticsFormat.ms(stats.jitterMs))
            CallDiagnosticsRow(label: "受信", value: CallDiagnosticsFormat.kbps(stats.inboundKbps))
            CallDiagnosticsRow(label: "送信", value: CallDiagnosticsFormat.kbps(stats.outboundKbps))
        }
        .padding(8)
        .overlay(RoundedRectangle(cornerRadius: 6).stroke(.secondary.opacity(0.25)))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("call-diagnostics-peer-\(peer.id)")
    }
}

private struct CallInviteView: View {
    let store: CallStore
    let workspace: WorkspaceStore
    let channel: Channel
    @Environment(\.dismiss) private var dismiss
    @State private var selected: Set<String> = []

    var body: some View {
        NavigationStack {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                let members = workspace.channelMembers[channel.id] ?? []
                let candidates = store.invitationCandidates(members: members, at: context.date)
                let chosen = selected.intersection(candidates.map(\.id))
                let slots = store.invitationSlots(at: context.date)
                AppList {
                    Section {
                        Text("\(channel.channel_name)の通話に招待します。")
                        Text(slots == 0 ? "通話は満員です。" : "あと\(slots)人まで招待できます。")
                            .foregroundStyle(.secondary)
                    }
                    Section("メンバー") {
                        if let error = workspace.memberErrors[channel.id] {
                            Text(error).foregroundStyle(.red)
                            Button("再読み込み") { Task { await workspace.loadMembers(channelID: channel.id) } }
                        } else if workspace.channelMembers[channel.id] == nil {
                            ProgressView("メンバーを読み込み中…").frame(maxWidth: .infinity)
                        } else if candidates.isEmpty {
                            Text("招待できるメンバーはいません。")
                        } else {
                            ForEach(candidates) { person in
                                Button {
                                    if selected.contains(person.id) { selected.remove(person.id) }
                                    else { selected.insert(person.id) }
                                } label: {
                                    HStack(spacing: AppDesign.spacing) {
                                        // 招待画面を開いた後のステータスの変更も、名簿の最新の行で示す（期限の監視と同じ順で決める）。
                                        PersonRow(person: workspace.statusRow(person), workspace: workspace)
                                        Spacer()
                                        Image(systemName: chosen.contains(person.id) ? "checkmark.circle.fill" : "circle")
                                    }.contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .disabled(store.inviting || (!chosen.contains(person.id) && chosen.count >= slots))
                                .accessibilityLabel(person.name)
                                .accessibilityValue(chosen.contains(person.id) ? "選択済み" : "未選択")
                                .accessibilityIdentifier("call-invite-member-\(person.id)")
                            }
                        }
                    }
                    if let error = store.invitationError {
                        Section { Text(error).foregroundStyle(.red).accessibilityIdentifier("call-invite-error") }
                    }
                }
                .onChange(of: candidates.map(\.id)) { _, ids in selected.formIntersection(ids) }
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        AppCloseButton { dismiss() }.accessibilityIdentifier("call-invite-close")
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button(store.inviting ? "送信中…" : "招待する") {
                            Task {
                                if await store.invite(userIDs: chosen, members: members, channelID: channel.id) { dismiss() }
                            }
                        }
                        .disabled(!store.ready || store.inviting || chosen.isEmpty || chosen.count > slots || workspace.memberErrors[channel.id] != nil)
                        .accessibilityIdentifier("call-send-invitations")
                    }
                }
            }
            .navigationTitle("メンバーを招待").navigationBarTitleDisplayMode(.inline)
            .task { await workspace.loadMembers(channelID: channel.id) }
            // 表示中の候補のうち、名簿から読めない行の期限で表示を消せるようにする。
            .statusExpiries(workspace.channelMembers[channel.id] ?? [], workspace: workspace)
        }
    }
}
