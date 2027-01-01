import { effect, lifecycle, network, resource, signal, Text, untracked, View, Scroll, List, Image, Picker, openUrl, wakeCount, type ListRef, type Signal } from "nsh";
import { Sheet } from "nsh/base";
import { BackHandler } from "nsh/mobile";
import { CheckboxField, SegmentedTabs, sheetPopupClass, sheetScrollMaxHeight, TextField, UiButton } from "../ui/controls";
import { EmojiPickerSheet } from "../emojis/EmojiPickerSheet";
import { t } from "nsh/i18n";
import { type Session } from "../src/session";
import { countNewHomePosts, homeEntryId, mergeHomeTimelineWindow } from "../src/homeTimeline";
import { type ApubFollow, type ApubSearchUser, type HomeImageInput, type HomePost } from "../src/types";
import { HOME_TIMELINES, HOME_VISIBILITIES, type HomeTimeline, type HomeVisibility } from "../app/prelude";
import { ApubSearchResult, HomeEmpty, HomePostRow, HomeProfileView, type HomeTimelineState, type PendingHomeImage, homePostBody, homePostName } from "./HomeParts";

export function HomePane(props: {
  session: Session;
  onOpenSettings?: () => void;
  onBack?: () => void;
  openRequest?: Signal<{
    kind: "post" | "profile";
    id: string;
    nonce: number;
  } | null>;
}) {
  const session = props.session;
  const timeline = signal<HomeTimeline>("home");
  const posts = signal<HomePost[]>([]);
  const loading = signal(true);
  const loadingMore = signal(false);
  const error = signal<string | null>(null);
  const newPosts = signal(0);
  const composer = signal("");
  const visibility = signal<HomeVisibility>("unlisted");
  const apub = signal(true);
  const posting = signal(false);
  const replyTarget = signal<HomePost | null>(null);
  const quoteTarget = signal<HomePost | null>(null);
  const selectedPostId = signal<string | null>(null);
  const profileActor = signal<string | null>(null);
  const profileReturnPost = signal("");
  const profileRefreshTick = signal(0);
  const searchOpen = signal(false);
  const searchQuery = signal("");
  const searchResults = signal<ApubSearchUser[] | null>(null);
  const searchPending = signal(false);
  const searchError = signal<string | null>(null);
  const apubFollows = signal<ApubFollow[]>([]);
  const apubFederationEnabled = signal(false);
  const apubControlsLoaded = signal(false);
  const apubControlsLoading = signal(false);
  const apubControlsError = signal<string | null>(null);
  const followBusyActor = signal<string | null>(null);
  const followActionError = signal<string | null>(null);
  let apubSearchVersion = 0;
  const pendingImages = signal<PendingHomeImage[]>([]);
  const imagesUploading = signal(false);
  const homeEmojiOpen = signal(false);
  const imageError = signal<string | null>(null);
  let imageKeySeq = 0;
  let listRef: ListRef | null = null;
  let timelineState: HomeTimelineState | null = null;
  const detail = resource(selectedPostId, async (id) => {
    if (!id) return [];
    const result = await session.fetchHomeThread(id);
    if (!result.ok || !result.posts) {
      throw new Error(result.error ?? t("home.postUnavailable"));
    }
    return result.posts;
  });
  const detailError = () => {
    const failed = detail.error();
    if (!failed) return null;
    return failed instanceof Error ? failed.message : String(failed);
  };

  const allPosts = () => posts();
  const isLoading = () => loading() || loadingMore();
  const loadError = () => {
    if (error()) return error();
    const failed = detail.error();
    if (failed) return failed instanceof Error ? failed.message : String(failed);
    return null;
  };
  const lastId = () => {
    const list = allPosts();
    if (list.length === 0) return null;
    const last = list[list.length - 1];
    return homeEntryId(last);
  };

  async function refreshTimeline(state: HomeTimelineState, retain: boolean) {
    if (timelineState !== state) return;
    if (state.busy) {
      if (retain) state.queued = true;
      return;
    }
    state.busy = true;
    try {
      const current = posts();
      const fetched = await session.fetchHomeTimeline(state.timeline, null);
      if (timelineState !== state) return;
      if (!fetched.ok || !fetched.posts) {
        error.set(fetched.error ?? t("home.empty"));
        return;
      }
      const head = fetched.posts;
      const headIds = new Set(head.map(homeEntryId));
      const complete = head.length < 50;
      const checkedIds = retain && current.length > 0 ? state.visibleIds.slice(0, 100) : [];
      const missingIds = complete
        ? []
        : checkedIds.filter((id) => !headIds.has(id));
      let checked: HomePost[] = [];
      let checkedOk = true;
      if (missingIds.length > 0) {
        const result = await session.fetchHomeEntries(missingIds, state.timeline);
        if (timelineState !== state) return;
        if (!result.ok || !result.posts) {
          checkedOk = false;
        } else {
          checked = result.posts;
        }
      }
      const atTop = state.scrollY < 80;
      const previous = state.lastHead.length > 0 ? state.lastHead : current;
      const added =
        retain && current.length > 0 ? countNewHomePosts(head, previous) : 0;
      if (!atTop && added > 0) {
        newPosts.update((count) => count + added);
      }
      state.lastHead = head;
      if (atTop) newPosts.set(0);
      const rows = retain
        ? mergeHomeTimelineWindow(
            current,
            head,
            complete ? current.map(homeEntryId) : checkedOk ? checkedIds : [],
            checked,
            complete || atTop,
          )
        : head;
      posts.set(rows);
      error.set(null);
      if (atTop && added > 0) {
        state.scrollY = 0;
        listRef?.scrollToOffset({ offset: 0, animated: false });
      }
    } catch (failure) {
      if (timelineState === state) {
        error.set(failure instanceof Error ? failure.message : String(failure));
      }
    } finally {
      if (timelineState === state) {
        state.busy = false;
        if (!retain) loading.set(false);
        if (state.queued) {
          state.queued = false;
          void refreshTimeline(state, true);
        }
      }
    }
  }

  const requestTimelineRefresh = (retain: boolean) => {
    const state = timelineState;
    if (!state) return;
    if (state.busy) {
      if (retain) state.queued = true;
      return;
    }
    void refreshTimeline(state, retain);
  };

  effect(() => {
    const current = timeline();
    let state: HomeTimelineState | null = null;
    untracked(() => {
      posts.set([]);
      loading.set(true);
      loadingMore.set(false);
      error.set(null);
      newPosts.set(0);
      listRef?.scrollToOffset({ offset: 0, animated: false });
      state = {
        timeline: current,
        lastHead: [],
        visibleIds: [],
        scrollY: 0,
        busy: false,
        queued: false,
      };
      timelineState = state;
      void refreshTimeline(state, false);
    });
    return () => {
      if (state && timelineState === state) timelineState = null;
    };
  });

  const loadMore = async () => {
    const state = timelineState;
    if (!state || loadingMore()) return;
    const list = posts();
    if (list.length === 0) return;
    const last = list[list.length - 1];
    const cursor = homeEntryId(last);
    loadingMore.set(true);
    error.set(null);
    const result = await session.fetchHomeTimeline(state.timeline, cursor);
    if (timelineState !== state) return;
    loadingMore.set(false);
    if (!result.ok || !result.posts) {
      error.set(result.error ?? t("home.empty"));
      return;
    }
    const current = posts();
    const ids = new Set(current.map(homeEntryId));
    posts.set([
      ...current,
      ...result.posts.filter((post) => !ids.has(homeEntryId(post))),
    ]);
  };

  const addHomeImages = async () => {
    if (imagesUploading() || posting()) return;
    const remaining = 10 - pendingImages().length;
    if (remaining <= 0) return;
    imageError.set(null);
    let picked;
    try {
      picked = await Picker.pickImages({ multiple: true, limit: remaining });
    } catch (failure) {
      imageError.set(failure instanceof Error ? failure.message : String(failure));
      return;
    }
    if (picked.length === 0) return;
    imagesUploading.set(true);
    for (const pickedImage of picked) {
      const file = pickedImage.file;
      const contentType = file.type.trim() || "application/octet-stream";
      if (
        !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(contentType) ||
        file.size <= 0 ||
        file.size > 8 * 1024 * 1024 ||
        pendingImages().length >= 10
      ) {
        imageError.set(t("home.imageInvalid"));
        continue;
      }
      const key = `img-${++imageKeySeq}`;
      const previewUrl = URL.createObjectURL(file);
      pendingImages.update((list) => [
        ...list,
        {
          key,
          name: file.name,
          previewUrl,
          id: null,
          width: pickedImage.size.width,
          height: pickedImage.size.height,
          description: "",
          sensitive: false,
        },
      ]);
      const result = await session.uploadHomeImage(file);
      if (!result.ok || !result.image) {
        pendingImages.update((list) => list.filter((item) => item.key !== key));
        URL.revokeObjectURL(previewUrl);
        imageError.set(result.error ?? t("home.imageUploadFailed"));
        continue;
      }
      if (!pendingImages().some((item) => item.key === key)) {
        URL.revokeObjectURL(previewUrl);
        void session.discardHomeImage(result.image.id);
        continue;
      }
      const uploaded = result.image;
      pendingImages.update((list) =>
        list.map((item) =>
          item.key === key
            ? {
                ...item,
                id: uploaded.id,
                width: uploaded.width || item.width,
                height: uploaded.height || item.height,
              }
            : item,
        ),
      );
    }
    imagesUploading.set(false);
  };
  const updatePendingImage = (key: string, patch: Partial<PendingHomeImage>) => {
    pendingImages.update((list) =>
      list.map((item) => (item.key === key ? { ...item, ...patch } : item)),
    );
  };
  const removePendingImage = (key: string) => {
    const target = pendingImages().find((item) => item.key === key);
    if (!target) return;
    pendingImages.update((list) => list.filter((item) => item.key !== key));
    URL.revokeObjectURL(target.previewUrl);
    if (target.id) void session.discardHomeImage(target.id);
  };
  effect(() => {
    return () => {
      for (const image of pendingImages()) {
        URL.revokeObjectURL(image.previewUrl);
        if (image.id) void session.discardHomeImage(image.id);
      }
    };
  });

  const submit = async () => {
    const content = composer().trim();
    const images = pendingImages();
    if ((!content && images.length === 0) || posting() || imagesUploading()) return;
    if (images.some((image) => image.id === null)) return;
    posting.set(true);
    error.set(null);
    imageError.set(null);
    const parent = replyTarget();
    const quote = quoteTarget();
    const imageInputs: HomeImageInput[] = images.map((image) => ({
      image_id: image.id!,
      description: image.description,
      sensitive: image.sensitive,
    }));
    const result = await session.createHomePost(
      content,
      visibility(),
      apub(),
      parent?.id ?? null,
      quote?.id ?? null,
      imageInputs,
    );
    posting.set(false);
    if (!result.ok) {
      error.set(result.error ?? t("home.empty"));
      return;
    }
    composer.set("");
    replyTarget.set(null);
    quoteTarget.set(null);
    for (const image of pendingImages()) URL.revokeObjectURL(image.previewUrl);
    pendingImages.set([]);
    imageError.set(null);
    requestTimelineRefresh(true);
    if (selectedPostId() !== null) detail.refetch();
  };

  const deletePost = async (id: string) => {
    const result = await session.deleteHomePost(id);
    if (!result.ok) {
      error.set(result.error ?? t("home.empty"));
      return;
    }
    posts.update((list) => list.filter((post) => post.id !== id));
    if (profileActor() !== null && selectedPostId() === null) {
      profileRefreshTick.update((value) => value + 1);
    }
    if (selectedPostId() === id) {
      selectedPostId.set(null);
      const state = timelineState;
      if (state) state.scrollY = 0;
      newPosts.set(0);
      requestTimelineRefresh(true);
    } else {
      requestTimelineRefresh(true);
      if (selectedPostId() !== null) detail.refetch();
    }
  };

  const closeDetail = () => {
    selectedPostId.set(null);
    if (profileActor() !== null) return;
    const state = timelineState;
    if (state) {
      state.scrollY = 0;
      state.visibleIds = [];
    }
    newPosts.set(0);
    requestTimelineRefresh(true);
  };

  const loadApubControls = async (force = false) => {
    if (apubControlsLoading()) return;
    if (!force && apubControlsLoaded() && apubControlsError() === null) return;
    apubControlsLoading.set(true);
    const [followsResult, statusResult] = await Promise.all([
      session.fetchApubFollows(),
      session.fetchApubStatus(),
    ]);
    apubControlsLoading.set(false);
    let loaded = true;
    if (followsResult.ok && followsResult.follows) {
      apubFollows.set(followsResult.follows);
    } else {
      loaded = false;
    }
    if (statusResult.ok && statusResult.status) {
      apubFederationEnabled.set(statusResult.status.enabled);
    } else {
      loaded = false;
      apubFederationEnabled.set(false);
    }
    apubControlsLoaded.set(loaded);
    apubControlsError.set(
      followsResult.ok && statusResult.ok ? null : t("apub.controlsError"),
    );
  };

  const closeApubSearch = () => {
    apubSearchVersion++;
    searchPending.set(false);
    searchOpen.set(false);
  };

  const openApubSearch = () => {
    followActionError.set(null);
    searchOpen.set(true);
    void loadApubControls();
  };

  const openProfile = (actorId: string) => {
    const currentPost = selectedPostId();
    if (profileActor() === null && currentPost !== null) {
      profileReturnPost.set(currentPost);
    }
    if (currentPost !== null) selectedPostId.set(null);
    profileActor.set(actorId);
    if (searchOpen()) closeApubSearch();
    void loadApubControls();
  };

  const closeProfile = () => {
    const back = profileReturnPost();
    profileActor.set(null);
    profileReturnPost.set("");
    if (back) {
      selectedPostId.set(back);
    } else {
      requestTimelineRefresh(true);
    }
  };

  effect(() => {
    const off = BackHandler.on("press", () => {
      if (selectedPostId() !== null) {
        closeDetail();
        return true;
      }
      if (profileActor() !== null) {
        closeProfile();
        return true;
      }
      if (searchOpen()) {
        closeApubSearch();
        return true;
      }
      props.onBack?.();
      return true;
    });
    return off;
  });

  let seenOpenRequest = 0;
  effect(() => {
    const request = props.openRequest?.();
    if (!request || request.nonce === seenOpenRequest) return;
    seenOpenRequest = request.nonce;
    untracked(() => {
      replyTarget.set(null);
      quoteTarget.set(null);
      if (request.kind === "profile") {
        openProfile(request.id);
      } else {
        profileActor.set(null);
        profileReturnPost.set("");
        selectedPostId.set(request.id);
      }
    });
  });

  const runApubSearch = async () => {
    const term = searchQuery().trim();
    if (!term || searchPending()) return;
    const version = ++apubSearchVersion;
    searchPending.set(true);
    searchError.set(null);
    searchResults.set(null);
    followActionError.set(null);
    const result = await session.searchApubUsers(term);
    if (version !== apubSearchVersion) return;
    searchPending.set(false);
    if (!result.ok || !result.users) {
      searchError.set(t("apub.searchError"));
      return;
    }
    searchResults.set(result.users);
  };

  const toggleSearchFollow = async (
    user: ApubSearchUser,
    follow: ApubFollow | undefined,
  ) => {
    if (followBusyActor() !== null) return;
    const previous = apubFollows();
    const removing = follow !== undefined;
    followBusyActor.set(user.id);
    followActionError.set(null);
    apubFollows.set(
      removing
        ? previous.filter(
            (item) => !(item.direction === "outgoing" && item.actor_id === user.id),
          )
        : [
            ...previous,
            {
              actor_id: user.id,
              activity_id: "",
              accepted: false,
              direction: "outgoing",
              user_name: user.user_name,
              display_name: user.display_name,
            },
          ],
    );
    const result = removing
      ? await session.unfollowApubActor(user.id)
      : await session.followApubActor(user.id);
    if (!result.ok) {
      apubFollows.set(previous);
      followBusyActor.set(null);
      followActionError.set(t("apub.followError"));
      return;
    }
    followBusyActor.set(null);
    void loadApubControls(true);
  };

  const applyAudience = (post: HomePost) => {
    if (post.visibility === "followers") {
      visibility.set("followers");
    } else if (post.visibility === "unlisted" && visibility() === "public") {
      visibility.set("unlisted");
    }
    if (!post.apub) apub.set(false);
  };
  const beginReply = (post: HomePost) => {
    quoteTarget.set(null);
    replyTarget.set(post);
    applyAudience(post);
  };
  const beginQuote = (post: HomePost) => {
    replyTarget.set(null);
    quoteTarget.set(post);
    applyAudience(post);
  };
  const openPost = (post: HomePost) => {
    if (post.remote) {
      if (post.user_id) {
        // リモートの投稿は Home の詳細ではなく、元の投稿 URL を開く。
        const direct = post.id.startsWith("https://") ? post.id : "";
        if (direct) {
          void openUrl(direct).catch((failure) => {
            session.notice.set(
              failure instanceof Error ? failure.message : String(failure),
            );
          });
        }
      }
      return;
    }
    selectedPostId.set(post.id);
  };

  const visibilityBlocked = (value: HomeVisibility) => {
    const constraint = replyTarget() ?? quoteTarget();
    if (!constraint) return false;
    if (constraint.visibility === "followers") return value !== "followers";
    if (constraint.visibility === "unlisted") return value === "public";
    return false;
  };
  const federationLocked = () => {
    const constraint = replyTarget() ?? quoteTarget();
    return constraint !== null && !constraint.apub;
  };
  const refreshHome = () => {
    requestTimelineRefresh(true);
    if (selectedPostId() !== null) detail.refetch();
    if (profileActor() !== null && selectedPostId() === null) {
      profileRefreshTick.update((value) => value + 1);
    }
  };

  const refreshFromLive = () => {
    if (selectedPostId() !== null) {
      detail.refetch();
    } else if (profileActor() !== null) {
      profileRefreshTick.update((value) => value + 1);
    } else {
      requestTimelineRefresh(true);
    }
    if (searchOpen()) void loadApubControls(true);
    void session.refreshApubNotifications();
  };

  const onTimelineScroll = (offsetY: number) => {
    const state = timelineState;
    if (!state) return;
    state.scrollY = offsetY;
    if (offsetY < 80 && newPosts() > 0) requestTimelineRefresh(true);
  };

  const revealNewPosts = () => {
    const state = timelineState;
    if (!state) return;
    state.scrollY = 0;
    listRef?.scrollToOffset({ offset: 0, animated: true });
    newPosts.set(0);
    requestTimelineRefresh(true);
  };

  effect(() => {
    // Background apps, offline devices and sleep drop the live connection;
    // returning, reconnecting or waking opens it again with fresh credentials.
    const visible = lifecycle() !== "background";
    const online = network().online;
    wakeCount();
    if (!visible || !online) return;
    const live = untracked(() => session.openHomeLive(refreshFromLive));
    return () => live.stop();
  });

  return (
    <View class="flex-1 bg-background">
      <View class="gap-2 border-b border-border px-4 py-3">
        <View class="flex-row items-center gap-2">
          <SegmentedTabs
            value={timeline()}
            stretch={false}
            onChange={(value) => {
              const changingTimeline = timeline() !== value;
              const closingDetail = selectedPostId() !== null;
              const closingProfile = profileActor() !== null;
              if (!changingTimeline && closingDetail) {
                closeDetail();
                return;
              }
              if (!changingTimeline && !closingDetail && closingProfile) {
                closeProfile();
                return;
              }
              replyTarget.set(null);
              quoteTarget.set(null);
              selectedPostId.set(null);
              profileActor.set(null);
              profileReturnPost.set("");
              if (changingTimeline) timeline.set(value);
            }}
            accessibilityLabel={t("home.timeline.home")}
            options={HOME_TIMELINES.map((value) => ({
              value,
              label:
                value === "home"
                  ? t("home.timeline.home")
                  : value === "local"
                    ? t("home.timeline.local")
                    : t("home.timeline.social"),
            }))}
          />
          <View class="flex-1" />
          <UiButton
            variant="secondary"
            size="sm"
            testID="home-people"
            onPress={openApubSearch}
            accessibilityLabel={t("apub.search")}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("apub.searchShort")}
            </Text>
          </UiButton>
        </View>
        <View class="gap-2 rounded-2xl border border-border bg-card p-3">
          <If when={replyTarget() !== null}>
            <View class="flex-row items-center justify-between gap-2 rounded-xl bg-secondary px-3 py-2">
              <Text class="min-w-0 flex-1 text-xs font-medium text-secondary-foreground line-clamp-1">
                {t("home.replyingTo", {
                  name: replyTarget() ? homePostName(replyTarget()!, session) : "",
                })}
              </Text>
              <UiButton
                variant="ghost"
                size="sm"
                testID="home-cancel-reply"
                onPress={() => replyTarget.set(null)}
              >
                <Text class="text-xs text-muted-foreground">
                  {t("home.cancelReply")}
                </Text>
              </UiButton>
            </View>
          </If>
          <If when={quoteTarget() !== null}>
            <View
              testID="home-quote-preview"
              class="flex-row items-center justify-between gap-2 rounded-xl bg-secondary px-3 py-2"
            >
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-xs font-medium text-secondary-foreground">
                  {t("home.quoting", {
                    name: quoteTarget() ? homePostName(quoteTarget()!, session) : "",
                  })}
                </Text>
                <Text class="text-xs text-muted-foreground line-clamp-1">
                  {quoteTarget() ? homePostBody(quoteTarget()!).trim() : ""}
                </Text>
              </View>
              <UiButton
                variant="ghost"
                size="sm"
                testID="home-cancel-quote"
                onPress={() => quoteTarget.set(null)}
              >
                <Text class="text-xs text-muted-foreground">
                  {t("home.cancelQuote")}
                </Text>
              </UiButton>
            </View>
          </If>
          <If when={pendingImages().length > 0}>
            <Scroll style={{ maxHeight: sheetScrollMaxHeight(230) }} contentClass="gap-2">
              <View class="flex-row flex-wrap gap-2">
                <Each of={pendingImages()} key={(image) => image.key}>
                  {(image) => (
                    <View
                      testID={`home-pending-image-${image().key}`}
                      class="w-36 gap-1.5 rounded-xl border border-border bg-background p-1.5"
                    >
                      <View class="overflow-hidden rounded-lg bg-secondary" style={{ height: 96 }}>
                        <Image
                          src={image().previewUrl}
                          style={{ width: 132, height: 96 }}
                          accessibilityLabel={image().name}
                        />
                      </View>
                      <If when={image().id === null}>
                        <Text class="text-[10px] text-muted-foreground">
                          {t("home.imageUploading")}
                        </Text>
                      </If>
                      <TextField
                        testID={`home-image-description-${image().key}`}
                        value={image().description}
                        placeholder={t("home.imageDescription")}
                        maxLength={1000}
                        onChange={(event) =>
                          updatePendingImage(image().key, { description: event.value })
                        }
                      />
                      <View class="flex-row items-center justify-between gap-1">
                        <CheckboxField
                          inline
                          testID={`home-image-sensitive-${image().key}`}
                          label={t("home.imageSensitive")}
                          checked={image().sensitive}
                          onChange={(checked) =>
                            updatePendingImage(image().key, {
                              sensitive: checked,
                            })
                          }
                          class="gap-1"
                        />
                        <UiButton
                          variant="ghost"
                          size="sm"
                          testID={`home-image-remove-${image().key}`}
                          onPress={() => removePendingImage(image().key)}
                        >
                          <Text class="text-[10px] text-destructive">
                            {t("home.removeImage")}
                          </Text>
                        </UiButton>
                      </View>
                    </View>
                  )}
                </Each>
              </View>
            </Scroll>
          </If>
          <TextField
            testID="home-composer"
            value={composer()}
            placeholder={t("home.composerPlaceholder")}
            multiline
            maxLength={1000}
            onChange={(event) => composer.set(event.value)}
            style={{ minHeight: 60, maxHeight: 160 }}
          />
          <View class="flex-row flex-wrap items-center gap-1">
            <UiButton
              variant="secondary"
              size="sm"
              testID="home-add-images"
              onPress={() => void addHomeImages()}
              disabled={imagesUploading() || posting() || pendingImages().length >= 10}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {imagesUploading() ? t("home.imageUploading") : t("home.addImages")}
              </Text>
            </UiButton>
            <UiButton
              testID="home-composer-emoji"
              variant="secondary"
              size="sm"
              onPress={() => homeEmojiOpen.set(true)}
              accessibilityLabel={t("chat.emojiPicker")}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("chat.emoji")}
              </Text>
            </UiButton>
            <SegmentedTabs
              value={visibility()}
              stretch={false}
              onChange={(value) => visibility.set(value)}
              accessibilityLabel={t("home.visibility.public")}
              options={HOME_VISIBILITIES.map((value) => ({
                value,
                label:
                  value === "public"
                    ? t("home.visibility.public")
                    : value === "unlisted"
                      ? t("home.visibility.unlisted")
                      : t("home.visibility.followers"),
                disabled: visibilityBlocked(value),
              }))}
            />
            <CheckboxField
              inline
              testID="home-federate"
              label={t("home.federate")}
              checked={apub()}
              disabled={federationLocked()}
              onChange={(checked) => apub.set(checked)}
            />
            <View class="flex-1" />
            <UiButton
              variant="primary"
              size="sm"
              testID="home-post"
              onPress={() => void submit()}
              disabled={
                (composer().trim() === "" && pendingImages().length === 0) ||
                posting() ||
                imagesUploading()
              }
            >
              <Text class="text-sm font-semibold text-primary-foreground">
                {posting() ? t("home.posting") : t("home.post")}
              </Text>
            </UiButton>
          </View>
        </View>
        <If when={imageError() !== null}>
          <Text testID="home-image-error" class="text-xs text-destructive">
            {imageError() ?? ""}
          </Text>
        </If>
        <If when={loadError() !== null}>
          <Text class="text-sm text-destructive">{loadError() ?? ""}</Text>
        </If>
      </View>
      <If when={selectedPostId() !== null}>
        <View class="flex-row items-center justify-between border-b border-border px-4 py-2">
          <UiButton
            variant="ghost"
            size="sm"
            testID="home-detail-back"
            onPress={closeDetail}
          >
            <Text class="text-sm font-medium text-muted-foreground">
              ‹ {t("home.back")}
            </Text>
          </UiButton>
          <Text class="text-sm font-semibold text-foreground">{t("home.post")}</Text>
          <View class="w-12" />
        </View>
        <If when={detail.state() === "pending"}>
          <View class="items-center justify-center p-6">
            <Text class="text-sm text-muted-foreground">{t("home.loading")}</Text>
          </View>
        </If>
        <If when={detailError() !== null}>
          <View class="items-center justify-center gap-2 p-6">
            <Text class="text-sm text-destructive">{detailError() ?? ""}</Text>
            <UiButton
              variant="secondary"
              size="sm"
              testID="home-detail-back-error"
              onPress={closeDetail}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("home.back")}
              </Text>
            </UiButton>
          </View>
        </If>
        <If when={detail.state() === "ready"}>
          <List
            testID="home-detail-list"
            class="flex-1"
            each={detail() ?? []}
            keyExtractor={(post) => post.entry_id ?? post.id}
            alignment="top"
            contentClass="py-1"
            empty={<HomeEmpty loading={() => false} />}
          >
            {(post) => (
              <HomePostRow
                item={post}
                session={session}
                inThread
                onDelete={(id) => void deletePost(id)}
                onReply={beginReply}
                onQuote={beginQuote}
                onOpenPost={openPost}
                onOpenProfile={openProfile}
                onChanged={refreshHome}
              />
            )}
          </List>
        </If>
      </If>
      <If when={selectedPostId() === null && profileActor() !== null}>
        <Each of={profileActor() !== null ? [profileActor()!] : []} key={(id) => id}>
          {(actorId) => (
            <HomeProfileView
              session={session}
              actorId={actorId}
              refreshTick={() => profileRefreshTick()}
              federationEnabled={() => apubFederationEnabled()}
              controlsLoaded={() => apubControlsLoaded()}
              controlsLoading={() => apubControlsLoading()}
              controlsError={() => apubControlsError()}
              onRetryControls={() => void loadApubControls(true)}
              onFollowChanged={() => void loadApubControls(true)}
              onOpenSettings={props.onOpenSettings}
              selfProfileVersion={() => session.apubSelfProfileVersion()}
              onBack={closeProfile}
              onOpenPost={openPost}
              onOpenProfile={openProfile}
              onReply={beginReply}
              onQuote={beginQuote}
              onChanged={refreshHome}
              onDelete={(id) => void deletePost(id)}
            />
          )}
        </Each>
      </If>
      <If when={selectedPostId() === null && profileActor() === null}>
        <View class="flex-1">
          <List
            testID="home-timeline"
            ref={(node) => {
              listRef = node;
            }}
            class="flex-1"
            each={allPosts()}
            keyExtractor={(post) => homeEntryId(post)}
            alignment="top"
            contentClass="py-1"
            empty={<HomeEmpty loading={isLoading} />}
            onScroll={(event) => onTimelineScroll(event.offset.y)}
            onViewableItemsChange={(info) => {
              const state = timelineState;
              if (!state) return;
              state.visibleIds = info.viewableItems
                .filter((token) => token.isViewable)
                .map((token) => homeEntryId(token.item));
            }}
          >
            {(post) => (
              <HomePostRow
                item={post}
                session={session}
                onDelete={(id) => void deletePost(id)}
                onReply={beginReply}
                onQuote={beginQuote}
                onOpenPost={openPost}
                onOpenProfile={openProfile}
                onChanged={refreshHome}
              />
            )}
          </List>
          <If when={newPosts() > 0}>
            <View
              style={{
                position: "absolute",
                top: 8,
                left: 0,
                right: 0,
                alignItems: "center",
                zIndex: 10,
                pointerEvents: "box-none",
              }}
            >
              <UiButton
                variant="primary"
                size="md"
                testID="home-new-posts"
                onPress={revealNewPosts}
              >
                <Text class="text-sm font-semibold text-primary-foreground">
                  {t("home.newPosts", { count: newPosts() })}
                </Text>
              </UiButton>
            </View>
          </If>
          <If when={lastId() !== null}>
            <View class="border-t border-border p-3">
              <UiButton
                variant="secondary"
                size="md"
                onPress={() => void loadMore()}
                disabled={loadingMore()}
              >
                <Text class="text-sm font-medium text-secondary-foreground">
                  {t("home.loadMore")}
                </Text>
              </UiButton>
            </View>
          </If>
        </View>
      </If>
      <Sheet
        open={searchOpen()}
        onOpenChange={({ open }) => {
          if (open) searchOpen.set(true);
          else closeApubSearch();
        }}
        accessibilityLabel={t("apub.search")}
        popupClass={sheetPopupClass}
        backdropClass="bg-black/30"
      >
        <View class="gap-4">
          <View class="flex-row items-center justify-between gap-3">
            <Text class="text-lg font-bold text-card-foreground">{t("apub.search")}</Text>
            <UiButton
              variant="ghost"
              size="sm"
              testID="apub-search-close"
              onPress={closeApubSearch}
            >
              <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
            </UiButton>
          </View>
          <View class="flex-row items-center gap-2">
            <TextField
              testID="apub-search-input"
              value={searchQuery()}
              placeholder={t("apub.searchPlaceholder")}
              autoCapitalize="none"
              autoCorrect={false}
              maxLength={2048}
              returnKeyType="search"
              onSubmit={() => void runApubSearch()}
              class="min-w-0 flex-1"
              onChange={(event) => searchQuery.set(event.value)}
            />
            <UiButton
              variant="primary"
              size="md"
              testID="apub-search-submit"
              onPress={() => void runApubSearch()}
              disabled={searchPending() || searchQuery().trim() === ""}
              accessibilityLabel={t("apub.searchSubmit")}
            >
              <Text class="text-sm font-semibold text-primary-foreground">
                {searchPending() ? t("apub.searching") : t("apub.searchSubmit")}
              </Text>
            </UiButton>
          </View>
          <If when={apubControlsError() !== null}>
            <View class="flex-row flex-wrap items-center gap-2">
              <Text class="text-xs text-destructive">{apubControlsError() ?? ""}</Text>
              <UiButton
                variant="secondary"
                size="sm"
                testID="apub-controls-retry"
                onPress={() => void loadApubControls(true)}
              >
                <Text class="text-xs font-medium text-secondary-foreground">
                  {t("common.retry")}
                </Text>
              </UiButton>
            </View>
          </If>
          <If
            when={
              apubControlsLoaded() &&
              apubControlsError() === null &&
              !apubControlsLoading() &&
              !apubFederationEnabled() &&
              (searchResults() ?? []).some((user) => user.remote)
            }
          >
            <Text class="text-xs text-muted-foreground">
              {t("apub.federationDisabled")}
            </Text>
          </If>
          <If when={searchPending()}>
            <Text class="text-sm text-muted-foreground">{t("apub.searching")}</Text>
          </If>
          <If when={searchError() !== null}>
            <Text testID="apub-search-error" class="text-sm text-destructive">
              {searchError() ?? ""}
            </Text>
          </If>
          <If when={followActionError() !== null}>
            <Text testID="apub-follow-error" class="text-sm text-destructive">
              {followActionError() ?? ""}
            </Text>
          </If>
          <If when={searchResults() !== null && !searchPending()}>
            <Scroll style={{ maxHeight: sheetScrollMaxHeight(360) }} contentClass="gap-2">
              <If when={(searchResults() ?? []).length === 0}>
                <View class="items-center justify-center py-6">
                  <Text class="text-sm text-muted-foreground">{t("apub.noUsers")}</Text>
                </View>
              </If>
              <Each of={searchResults() ?? []} key={(user) => user.id}>
                {(user, index) => (
                  <ApubSearchResult
                    user={user}
                    index={index}
                    session={session}
                    follow={() =>
                      apubFollows().find(
                        (item) =>
                          item.direction === "outgoing" &&
                          item.actor_id === user().id,
                      )
                    }
                    busyActor={() => followBusyActor()}
                    canFollow={() =>
                      apubFederationEnabled() &&
                      apubControlsLoaded() &&
                      !apubControlsLoading() &&
                      apubControlsError() === null
                    }
                    onOpen={openProfile}
                    onToggleFollow={(target, follow) =>
                      void toggleSearchFollow(target, follow)
                    }
                  />
                )}
              </Each>
            </Scroll>
          </If>
        </View>
      </Sheet>
      <EmojiPickerSheet
        session={session}
        open={homeEmojiOpen}
        onPick={(value) => composer.update((text) => `${text}${value}`)}
      />
    </View>
  );
}
