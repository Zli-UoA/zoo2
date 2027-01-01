import { Animated, createAnimatedValue, createMotion, effect, host, linkedSignal, signal, Text, View, Image, reduceMotion, type MotionSpec } from "nsh";
import { Avatar, TextView, Tooltip, type TextViewDocument } from "nsh/base";
import { Zoo } from "zoo-native";
import { MFM_RAINBOW_COLORS, mfmEffectPresentation, mfmUnixTime, type MfmEffectData, type MfmEffectPresentation, type MfmUnixTimePresentation } from "../src/mfmEffects";
import { isTerminal } from "../src/capabilities";
import { t } from "nsh/i18n";
import { type Session } from "../src/session";
import { kitchenFromShortcode, kitchenGlyph, kitchenImageUrl, kitchenLabel, kitchenParts } from "../src/kitchen";
import { kitchenCatalog, loadKitchenCatalog } from "../src/kitchenCatalog";
import { type DisplayEmoji } from "../src/types";
import { type PressEventLike, linkedChannelLabel, openExternalUrl, openInNewTabModified } from "../app/prelude";

export interface MfmSpanData {
  content: string;
  tone: string;
  bold: boolean;
  italic: boolean;
  underlined: boolean;
  crossedOut: boolean;
  dim: boolean;
  reversed: boolean;
  center: boolean;
  href: string | null;
  bare: boolean;
  silent: boolean;
  avatarUrl: string | null;
  avatarFallback: string | null;
  accountName: string | null;
  mathBlock: boolean;
  rubyReading: string | null;
  rubyStart: boolean;
  unixTime: number | null;
  effects: MfmEffectData[];
}

export interface MfmLineData {
  spans: MfmSpanData[];
  headingLevel: number | null;
  codeBlockId: number | null;
  codeLanguage: string | null;
}

export const EMPTY_MFM_SPAN: MfmSpanData = {
  content: "",
  tone: "default",
  bold: false,
  italic: false,
  underlined: false,
  crossedOut: false,
  dim: false,
  reversed: false,
  center: false,
  href: null,
  bare: false,
  silent: false,
  avatarUrl: null,
  avatarFallback: null,
  accountName: null,
  mathBlock: false,
  rubyReading: null,
  rubyStart: false,
  unixTime: null,
  effects: [],
};

export const mfmCache = new Map<string, MfmLineData[]>();

export function parseMfm(
  content: string,
  me: string,
  catalogVersion: number,
  accountsVersion: number,
): MfmLineData[] {
  const key = `${catalogVersion}\u0000${accountsVersion}\u0000${me}\u0000${content}`;
  const cached = mfmCache.get(key);
  if (cached) return cached;
  let parsed: MfmLineData[];
  try {
    const raw = Zoo.parseMfm(content, me);
    const value: unknown = JSON.parse(raw);
    parsed = Array.isArray(value) ? (value as MfmLineData[]) : [];
  } catch {
    parsed = [
      {
        spans: [{ ...EMPTY_MFM_SPAN, content }],
        headingLevel: null,
        codeBlockId: null,
        codeLanguage: null,
      },
    ];
  }
  if (mfmCache.size > 400) mfmCache.clear();
  mfmCache.set(key, parsed);
  return parsed;
}

export interface EmojiSource {
  src: string;
  width: number;
  height: number;
}

export function emojiSource(
  name: string,
  messageEmojis: Record<string, DisplayEmoji> | undefined,
  session: Session,
): EmojiSource | null {
  const embedded = messageEmojis?.[name] ?? messageEmojis?.[`:${name}:`];
  if (embedded?.url) {
    return {
      src: session.resolveUrl(embedded.url),
      width: embedded.width ?? 0,
      height: embedded.height ?? 0,
    };
  }
  const workspace = session.workspaceEmoji(name) ?? session.workspaceEmoji(`:${name}:`);
  if (workspace?.url) {
    return {
      src: session.resolveUrl(workspace.url),
      width: workspace.width ?? 0,
      height: workspace.height ?? 0,
    };
  }
  return null;
}

export function emojiImageSize(source: EmojiSource, height: number): { width: number; height: number } {
  const ratio =
    source.width > 0 && source.height > 0
      ? Math.min(8, Math.max(0.25, source.width / source.height))
      : 1;
  return { width: Math.round(height * ratio), height };
}

export interface EmojiTextSegment {
  kind: "text" | "emoji";
  name: string;
  text: string;
}

export function splitEmojiText(content: string): EmojiTextSegment[] {
  const segments: EmojiTextSegment[] = [];
  const pattern = /(:[A-Za-z0-9_+-]+(?:@[A-Za-z0-9.-]+)?:)/g;
  let last = 0;
  for (const match of content.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > last) {
      segments.push({ kind: "text", name: "", text: content.slice(last, index) });
    }
    const token = match[0];
    segments.push({ kind: "emoji", name: token.slice(1, -1), text: token });
    last = index + token.length;
  }
  if (last < content.length) {
    segments.push({ kind: "text", name: "", text: content.slice(last) });
  }
  if (segments.length === 0) segments.push({ kind: "text", name: "", text: content });
  return segments;
}

export function KitchenEmojiView(props: {
  value: () => string;
  size?: number;
  reaction?: boolean;
  testID?: string;
}) {
  effect(() => {
    const value = props.value();
    if (kitchenParts(value) && !kitchenCatalog()) {
      void Promise.resolve().then(() => loadKitchenCatalog());
    }
  });
  const failedUrl = linkedSignal<string | null>(() => {
    props.value();
    kitchenCatalog();
    return null;
  });
  const url = () => {
    const catalog = kitchenCatalog();
    const value = props.value();
    if (!catalog) return null;
    return kitchenImageUrl(catalog, value);
  };
  const failed = () => {
    const current = url();
    return current !== null && failedUrl() === current;
  };
  const image = () => (!isTerminal && url() !== null && !failed() ? url() : null);
  const size = () => props.size ?? 20;
  const fallback = () =>
    props.reaction ? kitchenGlyph(props.value()) : kitchenLabel(props.value());
  return (
    <Text testID={props.testID} class="align-middle">
      <If when={image() !== null}>
        <Image
          testID={props.testID ? `${props.testID}-image` : undefined}
          src={image()!}
          onError={() => failedUrl.set(url())}
          accessibilityLabel={kitchenLabel(props.value())}
          style={{ width: size(), height: size(), verticalAlign: "middle" }}
        />
      </If>
      <If when={image() === null}>
        <Text
          testID={props.testID ? `${props.testID}-fallback` : undefined}
          style={{ fontSize: size() }}
        >
          {fallback()}
        </Text>
      </If>
    </Text>
  );
}

export function InlineEmoji(props: {
  name: string;
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
}) {
  const kitchen = () => kitchenFromShortcode(props.name);
  const source = () => emojiSource(props.name, props.emojis?.(), props.session);
  const failed = signal(false);
  const image = () => (isTerminal || failed() ? null : source());
  const size = () => (image() ? emojiImageSize(image()!, 20) : { width: 0, height: 0 });
  return (
    <Text>
      <If when={kitchen() !== null}>
        <KitchenEmojiView
          value={() => kitchen() ?? ""}
          size={20}
          testID={`kitchen-inline-${props.name}`}
        />
      </If>
      <If when={kitchen() === null}>
        <If when={image() !== null}>
          <Image
            testID={`emoji-image-${props.name}`}
            src={image()!.src}
            onError={() => failed.set(true)}
            accessibilityLabel={`:${props.name}:`}
            copyText={`:${props.name}:`}
            style={{ width: size().width, height: size().height, verticalAlign: "middle" }}
          />
        </If>
        <If when={image() === null}>
          <Text>{`:${props.name}:`}</Text>
        </If>
      </If>
    </Text>
  );
}

export function MfmMathView(props: { formula: () => string; block?: boolean }) {
  const document = (): TextViewDocument =>
    props.block
      ? { blocks: [{ type: "math", tex: props.formula() }] }
      : {
          blocks: [
            {
              type: "paragraph",
              content: [{ type: "math", tex: props.formula() }],
            },
          ],
        };
  return (
    <TextView
      testID={props.block ? "mfm-math-block" : "mfm-math-inline"}
      document={document()}
    />
  );
}

export function MfmCodeBlockView(props: { code: () => string; language: () => string }) {
  const document = (): TextViewDocument => {
    const language = props.language();
    return {
      blocks: [
        {
          type: "codeBlock",
          code: props.code(),
          ...(language ? { language } : {}),
        },
      ],
    };
  };
  return (
    <View testID="mfm-code-block" class="my-0.5">
      <TextView document={document()} />
    </View>
  );
}

export function MfmAccountGlyph(props: { span: () => MfmSpanData; session: Session }) {
  const name = () => props.span().accountName ?? "";
  const mention = () => props.span().content === "◉";
  const rawAvatar = () => props.span().avatarUrl;
  const url = () => {
    const raw = rawAvatar();
    if (!raw) return null;
    if (!/^https?:\/\//i.test(raw) && !/^\/(?!\/)/.test(raw)) return null;
    return props.session.resolveUrl(raw);
  };
  const fallback = () => props.span().avatarFallback ?? "?";
  const testID = mention() ? `account-mention-${name()}` : `account-emoji-${name()}`;
  if (isTerminal) {
    return (
      <View
        testID={testID}
        class="inline-flex size-5 items-center justify-center rounded-full bg-secondary align-middle"
        accessibilityLabel={mention() ? "" : `:@${name()}:`}
      >
        <Text class="text-[10px] font-semibold text-secondary-foreground">
          {fallback()}
        </Text>
      </View>
    );
  }
  return (
    <Avatar
      testID={testID}
      class="inline-flex size-5 rounded-full align-middle"
      src={url()}
      accessibilityLabel={mention() ? "" : `:@${name()}:`}
      fallbackClass="items-center justify-center rounded-full bg-secondary"
      fallback={
        <Text class="text-[10px] font-semibold text-secondary-foreground">
          {fallback()}
        </Text>
      }
    />
  );
}

export interface MfmInlineNode {
  kind: "span" | "ruby" | "effect";
  span: MfmSpanData;
  reading: string;
  children: MfmInlineNode[];
  effect: MfmEffectData;
}

export const EMPTY_MFM_EFFECT: MfmEffectData = { id: 0, name: "", args: {} };

export function mfmSpanNode(span: MfmSpanData): MfmInlineNode {
  return {
    kind: "span",
    span,
    reading: "",
    children: [],
    effect: EMPTY_MFM_EFFECT,
  };
}

export function mfmRubyNode(reading: string, children: MfmInlineNode[]): MfmInlineNode {
  return {
    kind: "ruby",
    span: EMPTY_MFM_SPAN,
    reading,
    children,
    effect: EMPTY_MFM_EFFECT,
  };
}

export function mfmEffectNode(effect: MfmEffectData, children: MfmInlineNode[]): MfmInlineNode {
  return {
    kind: "effect",
    span: EMPTY_MFM_SPAN,
    reading: "",
    children,
    effect,
  };
}

export interface MfmLeaf {
  effects: MfmEffectData[];
  node: MfmInlineNode;
}

export function commonMfmEffects(spans: MfmSpanData[]): MfmEffectData[] {
  const first = spans[0]?.effects ?? [];
  let length = first.length;
  for (const span of spans.slice(1)) {
    let index = 0;
    while (
      index < length &&
      index < span.effects.length &&
      span.effects[index]!.id === first[index]!.id
    ) {
      index += 1;
    }
    length = index;
  }
  return first.slice(0, length);
}

export function liftMfmEffectLeaves(leaves: MfmLeaf[], depth = 0): MfmInlineNode[] {
  const nodes: MfmInlineNode[] = [];
  let index = 0;
  while (index < leaves.length) {
    const effects = leaves[index]!.effects;
    if (depth < effects.length) {
      const effect = effects[depth]!;
      let end = index + 1;
      while (
        end < leaves.length &&
        leaves[end]!.effects.length > depth &&
        leaves[end]!.effects[depth]!.id === effect.id
      ) {
        end += 1;
      }
      nodes.push(
        mfmEffectNode(effect, liftMfmEffectLeaves(leaves.slice(index, end), depth + 1)),
      );
      index = end;
    } else {
      nodes.push(leaves[index]!.node);
      index += 1;
    }
  }
  return nodes;
}

export function mfmSpanLeaves(spans: MfmSpanData[], allowRuby: boolean): MfmLeaf[] {
  const leaves: MfmLeaf[] = [];
  let index = 0;
  while (index < spans.length) {
    const span = spans[index]!;
    if (allowRuby && span.rubyReading) {
      const group = [span];
      let end = index + 1;
      while (
        end < spans.length &&
        spans[end]!.rubyReading === span.rubyReading &&
        !spans[end]!.rubyStart
      ) {
        group.push(spans[end]!);
        end += 1;
      }
      const effects = commonMfmEffects(group);
      const baseSpans = group.map((item) => ({
        ...item,
        rubyReading: null,
        rubyStart: false,
        effects: item.effects.slice(effects.length),
      }));
      const baseNodes = mfmSpanLeaves(baseSpans, false).flatMap((leaf) =>
        liftMfmEffectLeaves([leaf], leaf.effects.length),
      );
      leaves.push({ effects, node: mfmRubyNode(span.rubyReading, baseNodes) });
      index = end;
    } else {
      leaves.push({ effects: span.effects, node: mfmSpanNode(span) });
      index += 1;
    }
  }
  return leaves;
}

export function buildMfmInlineNodes(spans: MfmSpanData[], allowRuby = true): MfmInlineNode[] {
  // Lift each leaf's effects at depth 0: the helper recurses from there.
  const leaves = mfmSpanLeaves(spans, allowRuby);
  return liftMfmEffectLeaves(leaves, 0);
}

export function mfmSpanTextStyle(span: MfmSpanData) {
  const decoration =
    span.underlined && span.crossedOut
      ? ("underline line-through" as const)
      : span.crossedOut
        ? ("line-through" as const)
        : span.underlined
          ? ("underline" as const)
          : undefined;
  return {
    fontWeight: span.bold ? ("bold" as const) : undefined,
    fontStyle: span.italic ? ("italic" as const) : undefined,
    textDecorationLine: decoration,
    fontFamily: span.tone === "code" ? "monospace" : undefined,
  };
}

export function MfmUnixTimeView(props: {
  span: () => MfmSpanData;
  value: () => MfmUnixTimePresentation;
}) {
  const label = () => props.value().label;
  const iso = () => props.value().iso;
  return (
    <View
      testID="mfm-unixtime"
      role="timer"
      accessibilityLabel={label()}
      accessibilityDescription={iso()}
      class="inline-flex items-center rounded-md border border-border px-2 py-0.5"
      style={{ verticalAlign: "middle" }}
      tooltip={
        <Tooltip placement="top">
          <Text class="text-xs text-foreground">{label()}</Text>
        </Tooltip>
      }
    >
      <Text
        testID="mfm-unixtime-label"
        class="text-foreground"
        style={mfmSpanTextStyle(props.span())}
      >
        {label()}
      </Text>
    </View>
  );
}

export function MfmSpan(props: {
  span: () => MfmSpanData;
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
}) {
  const math = () => props.span().tone === "math";
  const unixTime = () => {
    const seconds = props.span().unixTime;
    return seconds === null ? null : mfmUnixTime(seconds);
  };
  const accountGlyph = () =>
    props.span().accountName !== null && props.span().avatarFallback !== null;
  const appTarget = () => {
    const href = props.span().href;
    return href ? props.session.parseChannelLinkHref(href) : null;
  };
  const shortLabel = () => {
    const span = props.span();
    if (!span.bare || !span.href) return null;
    const target = appTarget();
    if (!target) return null;
    const info = props.session.channelLinkInfo(target);
    if (info.status === "channel") return linkedChannelLabel(info.channel);
    if (info.status === "message") {
      return t("channelLink.inlineMessage", {
        name: info.message.authorName,
        channel: linkedChannelLabel(info.channel),
      });
    }
    return null;
  };
  const toneClass = () => {
    const span = props.span();
    if (span.href || span.tone === "link") return "text-primary underline";
    if (span.tone === "mention" || span.tone === "hashtag") return "font-semibold text-primary";
    if (span.tone === "quote" || span.dim) return "text-muted-foreground";
    if (span.reversed) return "bg-primary/15 text-foreground";
    return undefined;
  };
  const decoration = () => {
    const span = props.span();
    if (span.underlined && span.crossedOut) return "underline line-through" as const;
    if (span.crossedOut) return "line-through" as const;
    if (span.underlined) return "underline" as const;
    return undefined;
  };
  const split = () =>
    !props.span().href &&
    props.span().tone !== "code" &&
    props.span().content.includes(":");
  const open = (event?: PressEventLike) => {
    const href = props.span().href;
    if (!href) return;
    const target = appTarget();
    if (target && !openInNewTabModified(event)) {
      props.session.navigateToChannelLink(target);
      return;
    }
    openExternalUrl(href, props.session);
  };
  return (
    <If
      when={math()}
      else={
        <If
          when={unixTime() !== null}
          else={
            <Text
              class={toneClass()}
              style={{
                fontWeight: props.span().bold ? "bold" : undefined,
                fontStyle: props.span().italic ? "italic" : undefined,
                textDecorationLine: decoration(),
                fontFamily: props.span().tone === "code" ? "monospace" : undefined,
              }}
              onPress={props.span().href ? open : undefined}
            >
              <If when={shortLabel() === null}>
                <If when={accountGlyph()}>
                  <MfmAccountGlyph span={props.span} session={props.session} />
                </If>
                <If when={!accountGlyph()}>
                  <If when={split()}>
                    <Each of={splitEmojiText(props.span().content)} key="index">
                      {(segment) => (
                        <Text>
                          <If when={segment().kind === "emoji"}>
                            <InlineEmoji
                              name={segment().name}
                              session={props.session}
                              emojis={props.emojis}
                            />
                          </If>
                          <If when={segment().kind === "text"}>
                            <Text>{segment().text}</Text>
                          </If>
                        </Text>
                      )}
                    </Each>
                  </If>
                  <If when={!split()}>
                    <Text>{props.span().content}</Text>
                  </If>
                </If>
              </If>
              <If when={shortLabel() !== null}>
                <Text>{shortLabel() ?? ""}</Text>
              </If>
            </Text>
          }
        >
          <MfmUnixTimeView span={props.span} value={() => unixTime()!} />
        </If>
      }
    >
      <MfmMathView formula={() => props.span().content} />
    </If>
  );
}

export function MfmRuby(props: {
  nodes: () => MfmInlineNode[];
  reading: () => string;
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  scale: () => number;
  fontScale: () => number;
  interactive: boolean;
}) {
  return (
    <View
      testID="mfm-ruby"
      style={{ flexDirection: "column-reverse", alignItems: "center", marginHorizontal: 1 }}
    >
      <Text testID="mfm-ruby-base" class="leading-none">
        <MfmInlineTree
          nodes={props.nodes}
          session={props.session}
          emojis={props.emojis}
          scale={props.scale}
          fontScale={props.fontScale}
          interactive={props.interactive}
        />
      </Text>
      <Text testID="mfm-ruby-reading" class="leading-none" style={{ fontSize: "0.65em" }}>
        {props.reading()}
      </Text>
    </View>
  );
}

export function MfmInlineTree(props: {
  nodes: () => MfmInlineNode[];
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  scale: () => number;
  fontScale: () => number;
  interactive: boolean;
}) {
  return (
    <Each of={props.nodes()} key="index">
      {(node) => (
        <If
          when={node().kind === "effect"}
          else={
            <If
              when={node().kind === "ruby"}
              else={
                <MfmSpan
                  span={() => node().span}
                  session={props.session}
                  emojis={props.emojis}
                />
              }
            >
              <MfmRuby
                nodes={() => node().children}
                reading={() => node().reading}
                session={props.session}
                emojis={props.emojis}
                scale={props.scale}
                fontScale={props.fontScale}
                interactive={props.interactive}
              />
            </If>
          }
        >
          <MfmEffectView
            effect={() => node().effect}
            nodes={() => node().children}
            session={props.session}
            emojis={props.emojis}
            scale={props.scale}
            fontScale={props.fontScale}
            interactive={props.interactive}
          />
        </If>
      )}
    </Each>
  );
}

export function MfmEffectChildren(props: {
  nodes: () => MfmInlineNode[];
  presentation: () => MfmEffectPresentation;
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  interactive: boolean;
}) {
  return (
    <MfmInlineTree
      nodes={props.nodes}
      session={props.session}
      emojis={props.emojis}
      scale={() => props.presentation().nextScale}
      fontScale={() => props.presentation().nextFontScale}
      interactive={props.interactive}
    />
  );
}

export function MfmStaticEffect(props: {
  effect: () => MfmEffectData;
  presentation: () => MfmEffectPresentation;
  nodes: () => MfmInlineNode[];
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  interactive: boolean;
}) {
  const viewStyle = () => props.presentation().viewStyle ?? undefined;
  const textStyle = () => props.presentation().textStyle ?? undefined;
  const blur = () => props.presentation().blur;
  const name = () => props.effect().name;
  return (
    <If
      when={viewStyle() !== undefined}
      else={
        <Text testID={`mfm-effect-${name()}`} style={textStyle()}>
          <MfmEffectChildren
            nodes={props.nodes}
            presentation={props.presentation}
            session={props.session}
            emojis={props.emojis}
            interactive={props.interactive}
          />
        </Text>
      }
    >
      <View
        testID={`mfm-effect-${name()}`}
        style={viewStyle()}
        focusable={blur() ? true : undefined}
        hoverStyle={blur() ? { filter: "none" } : undefined}
        focusStyle={blur() ? { filter: "none" } : undefined}
      >
        <Text style={textStyle()}>
          <MfmEffectChildren
            nodes={props.nodes}
            presentation={props.presentation}
            session={props.session}
            emojis={props.emojis}
            interactive={props.interactive}
          />
        </Text>
      </View>
    </If>
  );
}

export function MfmMotionEffect(props: {
  effect: () => MfmEffectData;
  presentation: () => MfmEffectPresentation;
  nodes: () => MfmInlineNode[];
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  interactive: boolean;
}) {
  const motion = createMotion();
  effect(() => {
    const spec = props.presentation().motion;
    if (!spec) return;
    motion.reset();
    if (reduceMotion()) return;
    const animation = motion.animation({
      keyframes: spec.keyframes as MotionSpec["keyframes"],
      duration: spec.durationMs,
      delay: Math.max(0, spec.delayMs),
      easing: spec.easing,
      direction: spec.direction,
      iterations: "infinite",
    });
    animation.start();
    return () => animation.stop();
  });
  return (
    <View testID={`mfm-effect-${props.effect().name}`} style={{ transform: motion.transform }}>
      <Text style={props.presentation().textStyle ?? undefined}>
        <MfmEffectChildren
          nodes={props.nodes}
          presentation={props.presentation}
          session={props.session}
          emojis={props.emojis}
          interactive={props.interactive}
        />
      </Text>
    </View>
  );
}

export function MfmRainbowEffect(props: {
  presentation: () => MfmEffectPresentation;
  nodes: () => MfmInlineNode[];
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  interactive: boolean;
}) {
  const value = createAnimatedValue(0);
  const color = value.interpolate({
    inputRange: [0, MFM_RAINBOW_COLORS.length - 1],
    outputRange: [...MFM_RAINBOW_COLORS],
  });
  effect(() => {
    const rainbow = props.presentation().rainbow;
    if (!rainbow) return;
    value.set(0);
    if (reduceMotion()) return;
    const animation = Animated.keyframes(value, {
      keyframes: [0, rainbow.colors.length - 1],
      duration: rainbow.durationMs,
      delay: Math.max(0, rainbow.delayMs),
      easing: "linear",
      iterations: "infinite",
    });
    animation.start();
    return () => animation.stop();
  });
  return (
    <View testID="mfm-effect-rainbow">
      <Text style={{ ...(props.presentation().textStyle ?? {}), color }}>
        <MfmEffectChildren
          nodes={props.nodes}
          presentation={props.presentation}
          session={props.session}
          emojis={props.emojis}
          interactive={props.interactive}
        />
      </Text>
    </View>
  );
}

export function MfmSparkleEffect(props: {
  presentation: () => MfmEffectPresentation;
  nodes: () => MfmInlineNode[];
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  interactive: boolean;
}) {
  const motion = createMotion();
  effect(() => {
    const sparkle = props.presentation().sparkle;
    if (!sparkle) return;
    motion.reset();
    if (reduceMotion()) return;
    const animation = motion.animation({
      keyframes: {
        opacity: [0.35, 1, 0.35],
        scale: [0.8, 1.15, 0.8],
        rotate: [-10, 10, -10],
      },
      duration: sparkle.durationMs,
      delay: Math.max(0, sparkle.delayMs),
      easing: "easeInOut",
      iterations: "infinite",
    });
    animation.start();
    return () => animation.stop();
  });
  return (
    <View testID="mfm-effect-sparkle" style={{ position: "relative" }}>
      <Text style={props.presentation().textStyle ?? undefined}>
        <MfmEffectChildren
          nodes={props.nodes}
          presentation={props.presentation}
          session={props.session}
          emojis={props.emojis}
          interactive={props.interactive}
        />
      </Text>
      <View
        accessibilityElementsHidden={true}
        style={{
          position: "absolute",
          top: -5,
          left: -5,
          right: -5,
          bottom: -5,
          pointerEvents: "none",
          opacity: motion.opacity,
          transform: motion.transform,
        }}
      >
        <View class="flex-row gap-0.5">
          <View class="size-1 rounded-full bg-[#db9e00]" />
          <View class="size-1 rounded-full bg-[#db9e00]" />
        </View>
      </View>
    </View>
  );
}

export function dispatchMfmClickEvent(id: string): void {
  if (!host.available()) return;
  try {
    host.post("mfm.click", { event: id });
  } catch {
    // ホストが機能を持たない・権限がない場合も、メッセージの表示を止めない。
  }
}

export function MfmClickableEffect(props: {
  effect: () => MfmEffectData;
  presentation: () => MfmEffectPresentation;
  nodes: () => MfmInlineNode[];
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  interactive: boolean;
}) {
  const id = () => props.effect().args.ev ?? "";
  return (
    <If
      when={props.interactive}
      else={
        <MfmEffectChildren
          nodes={props.nodes}
          presentation={props.presentation}
          session={props.session}
          emojis={props.emojis}
          interactive={props.interactive}
        />
      }
    >
      <View
        testID={`mfm-clickable-${id()}`}
        role="button"
        onPress={() => dispatchMfmClickEvent(id())}
        class="inline-flex items-center rounded-sm align-middle active:opacity-70"
      >
        <Text>
          <MfmEffectChildren
            nodes={props.nodes}
            presentation={props.presentation}
            session={props.session}
            emojis={props.emojis}
            interactive={props.interactive}
          />
        </Text>
      </View>
    </If>
  );
}

export function MfmEffectView(props: {
  effect: () => MfmEffectData;
  nodes: () => MfmInlineNode[];
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  scale: () => number;
  fontScale: () => number;
  interactive: boolean;
}) {
  const presentation = () =>
    mfmEffectPresentation(props.effect(), props.scale(), props.fontScale());
  const clickable = () => presentation().clickable;
  const motion = () => presentation().motion !== null;
  const rainbow = () => presentation().rainbow !== null;
  const sparkle = () => presentation().sparkle !== null;
  return (
    <If
      when={clickable()}
      else={
        <If
          when={motion()}
          else={
            <If
              when={rainbow()}
              else={
                <If
                  when={sparkle()}
                  else={
                    <MfmStaticEffect
                      effect={props.effect}
                      presentation={presentation}
                      nodes={props.nodes}
                      session={props.session}
                      emojis={props.emojis}
                      interactive={props.interactive}
                    />
                  }
                >
                  <MfmSparkleEffect
                    presentation={presentation}
                    nodes={props.nodes}
                    session={props.session}
                    emojis={props.emojis}
                    interactive={props.interactive}
                  />
                </If>
              }
            >
              <MfmRainbowEffect
                presentation={presentation}
                nodes={props.nodes}
                session={props.session}
                emojis={props.emojis}
                interactive={props.interactive}
              />
            </If>
          }
        >
          <MfmMotionEffect
            effect={props.effect}
            presentation={presentation}
            nodes={props.nodes}
            session={props.session}
            emojis={props.emojis}
            interactive={props.interactive}
          />
        </If>
      }
    >
      <MfmClickableEffect
        effect={props.effect}
        presentation={presentation}
        nodes={props.nodes}
        session={props.session}
        emojis={props.emojis}
        interactive={props.interactive}
      />
    </If>
  );
}

export const HEADING_SCALES = [1.75, 1.5, 1.25, 1.125, 1, 0.9];

export interface MfmRenderBlock {
  kind: "text" | "heading" | "mathBlock" | "codeBlock";
  spans: MfmSpanData[];
  nodes: MfmInlineNode[];
  formula: string;
  headingLevel: number;
  code: string;
  language: string;
  centered: boolean;
}

export function splitMfmBlocks(lines: MfmLineData[]): MfmRenderBlock[] {
  const blocks: MfmRenderBlock[] = [];
  let index = 0;
  const textBlock = (spans: MfmSpanData[], centered = false): MfmRenderBlock => ({
    kind: "text",
    spans,
    nodes: buildMfmInlineNodes(spans),
    formula: "",
    headingLevel: 0,
    code: "",
    language: "",
    centered,
  });
  while (index < lines.length) {
    const line = lines[index]!;
    if (line.codeBlockId !== null) {
      const id = line.codeBlockId;
      const language = line.codeLanguage ?? "";
      const codeLines: string[] = [];
      while (index < lines.length && lines[index]!.codeBlockId === id) {
        codeLines.push(lines[index]!.spans.map((span) => span.content).join(""));
        index += 1;
      }
      blocks.push({
        kind: "codeBlock",
        spans: [],
        nodes: [],
        formula: "",
        headingLevel: 0,
        code: codeLines.join("\n"),
        language,
        centered: false,
      });
      continue;
    }
    index += 1;
    if (line.headingLevel !== null) {
      blocks.push({
        kind: "heading",
        spans: line.spans,
        nodes: buildMfmInlineNodes(line.spans),
        formula: "",
        headingLevel: line.headingLevel,
        code: "",
        language: "",
        centered: line.spans.length > 0 && line.spans.every((span) => span.center),
      });
      continue;
    }
    if (line.spans.length === 0) {
      blocks.push(textBlock([]));
      continue;
    }
    let pending: MfmSpanData[] = [];
    const flush = () => {
      if (pending.length === 0) return;
      let run: MfmSpanData[] = [];
      let centered = pending[0]!.center;
      const flushRun = () => {
        if (run.length > 0) {
          blocks.push(textBlock(run, centered));
          run = [];
        }
      };
      for (const span of pending) {
        if (span.center !== centered) {
          flushRun();
          centered = span.center;
        }
        run.push(span);
      }
      flushRun();
      pending = [];
    };
    for (const span of line.spans) {
      if (span.tone === "math" && span.mathBlock) {
        flush();
        blocks.push({
          kind: "mathBlock",
          spans: [],
          nodes: [],
          formula: span.content,
          headingLevel: 0,
          code: "",
          language: "",
          centered: false,
        });
      } else {
        pending.push(span);
      }
    }
    flush();
  }
  return blocks;
}

export function MfmHeading(props: {
  block: () => MfmRenderBlock;
  first: boolean;
  last: boolean;
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  interactive: boolean;
}) {
  const level = () => Math.max(1, Math.min(6, props.block().headingLevel));
  const scale = () => HEADING_SCALES[level() - 1] ?? 1;
  const fontSize = () => 16 * scale();
  return (
    <Text
      testID={`mfm-heading-${level()}`}
      role="header"
      accessibilityLevel={level()}
      class="text-foreground"
      style={{
        fontWeight: "bold",
        fontSize: fontSize(),
        lineHeight: Math.round(fontSize() * 1.35 * 100) / 100,
        marginTop: props.first ? 0 : Math.round(16 * scale() * 0.6),
        marginBottom: props.last ? 0 : Math.round(16 * scale() * 0.25),
        textAlign: props.block().centered ? "center" : undefined,
      }}
    >
      <MfmInlineTree
        nodes={() => props.block().nodes}
        session={props.session}
        emojis={props.emojis}
        scale={() => 1}
        fontScale={scale}
        interactive={props.interactive}
      />
    </Text>
  );
}

export function MfmContent(props: {
  content: () => string;
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  interactive?: boolean;
}) {
  const interactive = () => props.interactive !== false;
  const me = () => props.session.me()?.user_name ?? "";
  const blocks = () =>
    splitMfmBlocks(
      parseMfm(
        props.content(),
        me(),
        props.session.emojiCatalogVersion(),
        props.session.emojiAccountsVersion(),
      ),
    );
  effect(() => {
    const plan = props.session.analyzeChannelLinks(props.content());
    if (plan.fetch.length > 0) props.session.ensureChannelLinkTargets(plan.fetch);
  });
  return (
    <View class="gap-0.5">
      <Each of={blocks()} key="index">
        {(block, index) => (
          <If
            when={block().kind === "mathBlock"}
            else={
              <If
                when={block().kind === "codeBlock"}
                else={
                  <If
                    when={block().kind === "heading"}
                    else={
                      <If
                        when={block().centered}
                        else={
                          <Text class="text-base leading-relaxed text-foreground">
                            <MfmInlineTree
                              nodes={() => block().nodes}
                              session={props.session}
                              emojis={props.emojis}
                              scale={() => 1}
                              fontScale={() => 1}
                              interactive={interactive()}
                            />
                          </Text>
                        }
                      >
                        <View testID="mfm-center" class="items-center">
                          <Text
                            testID="mfm-center-text"
                            class="text-center text-base leading-relaxed text-foreground"
                            style={{ textAlign: "center" }}
                          >
                            <MfmInlineTree
                              nodes={() => block().nodes}
                              session={props.session}
                              emojis={props.emojis}
                              scale={() => 1}
                              fontScale={() => 1}
                              interactive={interactive()}
                            />
                          </Text>
                        </View>
                      </If>
                    }
                  >
                    <MfmHeading
                      block={block}
                      first={index() === 0}
                      last={index() === blocks().length - 1}
                      session={props.session}
                      emojis={props.emojis}
                      interactive={interactive()}
                    />
                  </If>
                }
              >
                <MfmCodeBlockView
                  code={() => block().code}
                  language={() => block().language}
                />
              </If>
            }
          >
            <MfmMathView formula={() => block().formula} block />
          </If>
        )}
      </Each>
    </View>
  );
}
