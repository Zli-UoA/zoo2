import {
  createContext,
  useContext,
  createElement,
  Fragment,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { parse, toString, type MfmNode } from "mfm-js";
import katex from "katex";
import hljs from "highlight.js/lib/common";
import { useUnknownEmojiReporter, useWorkspaceEmojis } from "../../../lib/emoji/workspace";
import type { DisplayEmoji } from "../../../lib/electric/types";
import { useKitchenCatalog } from "../../../hooks/useKitchenCatalog";
import { kitchenFromShortcode, kitchenImageUrl, kitchenLabel } from "../../../lib/emoji/kitchen";
import { splitEmojiShortcodes, useShortcodes } from "../../../lib/emoji/shortcodes";
import { inlineLinkClassName } from "../../ui/external-link";
import { highlightText } from "../../ui/highlighted-text";
import { ContentLink } from "./ContentLink";
import { MfmSearch } from "./MfmSearch";
import { ChannelHashtag } from "./MfmChannels";
import { AccountGlyph, useMentionNameLookup } from "./MfmAccounts";
import { messageTextSegments } from "./messageFormat";
import { isAllowedMention, type MentionAllowlist } from "./mentions";
import { functionPresentation, MFM_FUNCTIONS } from "./mfmFunctions";

export interface MfmContentProps {
  content: string;
  /** Registered custom emoji: name -> same-origin image URL. Unknown names stay readable. */
  emojiUrls?: Readonly<Record<string, string>>;
  /** Joined into the message by the server; an empty object is authoritative. */
  emojis?: Readonly<Record<string, DisplayEmoji>>;
  /** Trusted renderer for registered emoji, including proxied federation images. */
  renderEmoji?: (name: string) => ReactNode;
  /** Application event, never evaluated as JavaScript. */
  onClickEvent?: (event: string) => void;
  /**
   * 暗号化メッセージで、メンションとして表示してよい `@name`（復号した `mentions` から作る）。
   * 渡したときは、ここにない `@name` を素の文字列で出し、外部のアカウントへのリンクも作らない。
   * 省くと（平文のメッセージ）、今までどおり本文の `@name` をすべてメンションとして表示する。
   */
  mentions?: MentionAllowlist;
  /** Default instance for unqualified mentions in remote ActivityPub content. */
  remoteHost?: string;
  /**
   * 検索結果で強調する語。本文の文字（リンクの文字を含む）の中で当たった部分を `<mark>` にする。
   * コード・数式・絵文字・メンションの中は強調しない。
   */
  highlight?: readonly string[];
  /**
   * 本文中の `$[clickable]` を押せるボタンにするか。ノートのプレビューなど、操作を持たない
   * 場所では `false` にして、ボタンも `onClickEvent` / `mfm-click` も出さない。
   */
  interactive?: boolean;
}
const ShortcodeContext = createContext<Readonly<Record<string, string>>>({});
const linkClass = `${inlineLinkClassName} underline`;
/**
 * 本文中のリンク。このアプリのチャンネル・メッセージへのリンクだけ、同じタブで移動する。
 * `bare` は、リンクの文字が URL そのものであること。行き先が分かれば、短い表示に置き換えてよい。
 */
function bodyLink(url: string, children: ReactNode, bare = false): ReactNode {
  return (
    <ContentLink href={url} className="underline [overflow-wrap:anywhere]" bare={bare}>
      {children}
    </ContentLink>
  );
}
type RenderOptions = Omit<MfmContentProps, "content"> & {
  hasExactName: (name: string) => boolean;
};

function text(content: string, { mentions, highlight, hasExactName }: RenderOptions): ReactNode {
  return messageTextSegments(content, hasExactName).map((segment, index) => (
    <Fragment key={index}>
      {segment.kind === "link" ? (
        bodyLink(
          segment.value,
          highlightText(segment.value.replace(/^https?:\/\//i, ""), highlight),
          // 検索語を強調している間は、強調する URL の文字を短い表示に置き換えない。
          !highlight?.length,
        )
      ) : segment.kind === "mention" &&
        (!mentions || isAllowedMention(segment.value, mentions, hasExactName)) ? (
        <span className="rounded bg-brand-muted px-0.5 font-medium text-brand-muted-foreground">
          <AccountGlyph
            name={segment.value.replace(/^@@?/, "")}
            mention
            warm={segment.value.startsWith("@@")}
          />
        </span>
      ) : (
        highlightText(segment.value, highlight)
      )}
    </Fragment>
  ));
}

// Custom emoji live in an operator-managed same-origin registry, not on an arbitrary remote host.
let registryRequest: Promise<Readonly<Record<string, string>>> | undefined;
function loadRegistry() {
  registryRequest ??= fetch("/mfm-emojis.json")
    .then(async (response) => {
      if (!response.ok) return {};
      const value: unknown = await response.json();
      if (!value || typeof value !== "object" || Array.isArray(value)) return {};
      return Object.fromEntries(
        Object.entries(value).filter(
          ([name, url]) =>
            /^[\w+-]+$/.test(name) && typeof url === "string" && /^\/(?!\/)/.test(url),
        ),
      );
    })
    .catch(() => ({}));
  return registryRequest;
}
function KitchenCode({ value }: { value: string }) {
  const { catalog } = useKitchenCatalog(true);
  const url = catalog ? kitchenImageUrl(catalog, value) : null;
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const label = kitchenLabel(value);
  return url && failedUrl !== url ? (
    <img
      src={url}
      alt={label}
      title={label}
      className="mfm-custom-emoji size-[1.5em]"
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailedUrl(url)}
    />
  ) : (
    label
  );
}

function EmojiCode({
  name,
  emojiUrls,
  emojis,
}: {
  name: string;
  emojiUrls?: MfmContentProps["emojiUrls"];
  emojis?: MfmContentProps["emojis"];
}) {
  const shortcodes = useContext(ShortcodeContext);
  const [registry, setRegistry] = useState<Readonly<Record<string, string>>>({});
  useEffect(() => {
    if (emojiUrls) return;
    let active = true;
    void loadRegistry().then((value) => {
      if (active) setRegistry(value);
    });
    return () => {
      active = false;
    };
  }, [emojiUrls]);
  const urls = emojiUrls ?? registry;
  const url = Object.hasOwn(urls, name) ? urls[name] : undefined;
  const emoji = emojis?.[name];
  const ratio = emoji?.width && emoji.height ? emoji.width / emoji.height : 1;
  if (url && (/^\/(?!\/)/.test(url) || /^https?:\/\//.test(url)))
    return (
      <img
        className="mfm-custom-emoji h-(--mfm-emoji-height) w-(--mfm-emoji-width) max-w-(--mfm-emoji-max-width) object-contain"
        style={
          {
            "--mfm-emoji-height": "1.5em",
            "--mfm-emoji-width": `calc(1.5em * ${ratio})`,
            "--mfm-emoji-max-width": "8em",
          } as CSSProperties
        }
        src={url}
        alt={`:${name}:`}
        loading="lazy"
      />
    );
  const kitchen = kitchenFromShortcode(name);
  if (kitchen) return <KitchenCode value={kitchen} />;
  return Object.hasOwn(shortcodes, name) ? shortcodes[name] : `:${name}:`;
}
function MathFormula({ formula, block }: { formula: string; block: boolean }) {
  const html = useMemo(
    () =>
      katex.renderToString(formula, {
        displayMode: block,
        throwOnError: false,
        trust: false,
        strict: "ignore",
        maxExpand: 1000,
        maxSize: 20,
        output: "htmlAndMathml",
      }),
    [formula, block],
  );
  // KaTeX is the sole producer of this HTML; trust:false disables HTML/URL extensions.
  return (
    <span
      className={block ? "mfm-math-block" : "mfm-math"}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
function CodeBlock({ code, lang }: { code: string; lang: string | null }) {
  const html = useMemo(
    () =>
      lang && hljs.getLanguage(lang)
        ? hljs.highlight(code, { language: lang, ignoreIllegals: true }).value
        : null,
    [code, lang],
  );
  if (html === null)
    return (
      <pre className="mfm-code">
        <code>{code}</code>
      </pre>
    );
  // highlight.js escapes the source before adding its own span elements.
  return (
    <pre className="mfm-code">
      <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
    </pre>
  );
}

function renderNode(node: MfmNode, options: RenderOptions, inLink = false, scale = 1): ReactNode {
  const render = (nodes: MfmNode[], nextScale = scale) =>
    nodes.map((child, index) => (
      <Fragment key={index}>{renderNode(child, options, inLink, nextScale)}</Fragment>
    ));
  const children = () => render(node.children ?? []);
  switch (node.type) {
    case "text":
      return inLink
        ? highlightText(node.props.text, options.highlight)
        : text(node.props.text, options);
    case "unicodeEmoji":
      return node.props.emoji;
    case "emojiCode":
      if (node.props.name.startsWith("@")) return <AccountGlyph name={node.props.name.slice(1)} />;
      return (
        options.renderEmoji?.(node.props.name) ?? (
          <EmojiCode name={node.props.name} emojiUrls={options.emojiUrls} emojis={options.emojis} />
        )
      );
    case "bold":
      return <strong>{children()}</strong>;
    case "italic":
      return <em>{children()}</em>;
    case "strike":
      return <del>{children()}</del>;
    case "small":
      return <small>{children()}</small>;
    case "inlineCode":
      return <code className="rounded bg-muted px-1">{node.props.code}</code>;
    case "blockCode":
      return <CodeBlock {...node.props} />;
    case "plain":
      // 再解析はせず、MFM の記法を文字のまま出す（強調だけ付ける）。
      return highlightText(
        node.children.map((child) => child.props.text).join(""),
        options.highlight,
      );
    case "quote":
      return (
        <blockquote className="border-l-2 border-muted-foreground pl-3">{children()}</blockquote>
      );
    case "center":
      return <div className="text-center">{children()}</div>;
    case "mathInline":
    case "mathBlock":
      return <MathFormula formula={node.props.formula} block={node.type === "mathBlock"} />;
    case "url":
      return inLink ? node.props.url : text(node.props.url, options);
    case "link": {
      if (inLink) return children();
      const label = node.children.map((child, index) => (
        <Fragment key={index}>{renderNode(child, options, true, scale)}</Fragment>
      ));
      return /^https?:\/\//i.test(node.props.url)
        ? bodyLink(node.props.url, label)
        : toString(node);
    }
    case "mention": {
      // Local mentions retain the chat's existing styling; federated mentions link to their origin.
      const host = node.props.host ?? options.remoteHost;
      // 暗号化メッセージの `mentions` はこのワークスペースのユーザー ID だけなので、外部のアカウントは
      // メンションとして扱わず、素の文字列で出す。
      if (host && options.mentions) return node.props.acct;
      return !inLink && host && /^[a-z\d.-]+(?::\d+)?$/i.test(host)
        ? bodyLink(`https://${host}/@${encodeURIComponent(node.props.username)}`, node.props.acct)
        : inLink
          ? node.props.acct
          : text(node.props.acct, options);
    }
    case "hashtag":
      return inLink ? (
        `#${node.props.hashtag}`
      ) : (
        <ChannelHashtag name={node.props.hashtag} className={linkClass} />
      );
    case "search":
      return inLink ? node.props.content : <MfmSearch query={node.props.query} />;
    case "fn": {
      const { name, args } = node.props;
      if (!(MFM_FUNCTIONS as readonly string[]).includes(name)) return toString(node);
      if (name === "ruby") {
        const last = node.children.at(-1);
        if (node.children.length === 1 && last?.type === "text") {
          const [base, ...reading] = last.props.text.split(" ");
          return (
            <ruby>
              {base}
              <rp>(</rp>
              <rt>{reading.join(" ")}</rt>
              <rp>)</rp>
            </ruby>
          );
        }
        return (
          <ruby>
            {render(node.children.slice(0, -1))}
            <rp>(</rp>
            <rt>{last?.type === "text" ? last.props.text.trim() : ""}</rt>
            <rp>)</rp>
          </ruby>
        );
      }
      if (name === "unixtime") {
        const raw = toString(node.children).trim();
        const timestamp = /^-?\d+$/.test(raw) ? Number(raw) * 1000 : NaN;
        const date = new Date(timestamp);
        if (!Number.isFinite(date.getTime())) return toString(node);
        const label = date.toLocaleString(undefined, { timeZoneName: "short" });
        return (
          <time dateTime={date.toISOString()} title={label} className="mfm-unixtime">
            {label}
          </time>
        );
      }
      if (name === "clickable")
        return inLink || options.interactive === false ? (
          children()
        ) : (
          <button
            type="button"
            className="mfm-clickable"
            onClick={(event) => {
              event.stopPropagation();
              const id = typeof args.ev === "string" ? args.ev : "";
              if (options.onClickEvent) options.onClickEvent(id);
              else
                event.currentTarget.dispatchEvent(
                  new CustomEvent("mfm-click", { detail: id, bubbles: true }),
                );
            }}
          >
            {children()}
          </button>
        );
      const { scale: nextScale, ...presentation } = functionPresentation(node.props, scale);
      const body = render(node.children, nextScale);
      return (
        <span {...presentation} tabIndex={name === "blur" ? 0 : undefined}>
          {name === "sparkle" ? (
            <>
              <span aria-hidden="true" className="mfm-sparkles">
                ✦ ✧
              </span>
              {body}
            </>
          ) : (
            body
          )}
        </span>
      );
    }
  }
  // Exhaustive check: new mfm-js AST types must be explicitly supported.
  const exhaustive: never = node;
  return exhaustive;
}

interface MessageBlock {
  nodes: MfmNode[];
  newline: boolean;
  level?: number;
}

// Only inspect root text. Code, plain text, quotes and other MFM subtrees stay intact.
function messageBlocks(nodes: MfmNode[]): MessageBlock[] {
  const blocks: MessageBlock[] = [];
  let line: MfmNode[] = [];
  const flush = (newline = false) => {
    const first = line[0];
    const marker = first?.type === "text" ? /^ {0,3}(#{1,6})[ \t]+/.exec(first.props.text) : null;
    let level: number | undefined;
    if (marker && toString(line).slice(marker[0].length).trim()) {
      level = marker[1].length;
      line[0] = {
        type: "text",
        props: { text: (first?.type === "text" ? first.props.text : "").slice(marker[0].length) },
      };
      const last = line.at(-1);
      if (last?.type === "text") {
        line[line.length - 1] = {
          type: "text",
          props: { text: last.props.text.replace(/[ \t]+#+[ \t]*$/, "").trimEnd() },
        };
      }
    }
    if (line.length || newline) blocks.push({ nodes: line, newline, level });
    line = [];
  };
  for (const node of nodes) {
    if (node.type === "text") {
      node.props.text.split("\n").forEach((part, index) => {
        if (index) flush(true);
        line.push({ type: "text", props: { text: part } });
      });
    } else if (["blockCode", "quote", "center", "mathBlock", "search"].includes(node.type)) {
      // mfm-js consumes the line breaks around block nodes.
      flush();
      blocks.push({ nodes: [node], newline: false });
    } else {
      line.push(node);
    }
  }
  flush();
  return blocks;
}

export function MfmContent({ content, interactive = true, ...options }: MfmContentProps) {
  const shortcodes = useShortcodes(/:[a-zA-Z0-9_+-]+:/.test(content));
  const workspace = useWorkspaceEmojis(
    options.emojis === undefined && /:[a-z0-9_-]+:/.test(content),
  );
  const reportUnknown = useUnknownEmojiReporter();
  useEffect(() => {
    // 投稿の表示データにあるのに一覧にない名前は、追加された可能性がある。
    for (const name of Object.keys(options.emojis ?? {})) reportUnknown(name);
  }, [options.emojis, reportUnknown]);
  const emojiUrls = Object.fromEntries(
    workspace.emojis.flatMap((e) =>
      [e.name, ...(e.aliases ?? [])].map((name) => [name, workspace.imageUrl(e.url)]),
    ),
  );
  const hasExactName = useMentionNameLookup(options.mentions?.userNames);
  const resolvedOptions = {
    ...options,
    hasExactName,
    interactive,
    emojiUrls:
      options.emojis !== undefined || workspace.emojis.length || options.emojiUrls
        ? {
            ...emojiUrls,
            ...Object.fromEntries(
              Object.entries(options.emojis ?? {}).map(([name, emoji]) => [
                name,
                workspace.imageUrl(emoji.url),
              ]),
            ),
            ...options.emojiUrls,
          }
        : undefined,
  };
  const blocks = useMemo(
    () => messageBlocks(localTextNodes(parse(content, { nestLimit: 20 }), !options.remoteHost)),
    [content, options.remoteHost],
  );
  return (
    <ShortcodeContext.Provider value={shortcodes}>
      {blocks.map((block, index) => {
        const body = block.nodes.map((node, childIndex) => (
          <Fragment key={childIndex}>{renderNode(node, resolvedOptions)}</Fragment>
        ));
        return (
          <Fragment key={index}>
            {block.level
              ? createElement(`h${block.level}`, { className: "mfm-heading" }, body)
              : body}
            {block.newline && !block.level && !blocks[index + 1]?.level ? "\n" : null}
          </Fragment>
        );
      })}
    </ShortcodeContext.Provider>
  );
}

/** Recover local mention and shortcode boundaries split by mfm-js. */
function localTextNodes(input: MfmNode[], local: boolean): MfmNode[] {
  const nodes = input.map((node) => {
    if ("children" in node && !["plain", "link"].includes(node.type))
      return { ...node, children: localTextNodes(node.children ?? [], local) } as MfmNode;
    return node;
  });
  const out: MfmNode[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const previous = out.at(-1);
    const next = nodes[i + 1];
    if (
      local &&
      node.type === "mention" &&
      !node.props.host &&
      previous?.type === "text" &&
      previous.props.text.endsWith("@")
    ) {
      // mfm-js は @@alice を「@」と「@alice」に分ける。後続の名前や全角文字も一緒に判定する。
      const suffix =
        next?.type === "text"
          ? /^[a-zA-Z0-9._@＠０-９Ａ-Ｚａ-ｚ＿－．-]*/u.exec(next.props.text)![0]
          : "";
      out[out.length - 1] = {
        type: "text",
        props: { text: previous.props.text + node.props.acct + suffix },
      };
      if (suffix && next?.type === "text")
        nodes[i + 1] = { type: "text", props: { text: next.props.text.slice(suffix.length) } };
    } else if (
      node.type === "mention" &&
      !node.props.host &&
      previous?.type === "text" &&
      previous.props.text.endsWith(":") &&
      next?.type === "text" &&
      next.props.text.startsWith(":")
    ) {
      out[out.length - 1] = { type: "text", props: { text: previous.props.text.slice(0, -1) } };
      out.push({ type: "emojiCode", props: { name: `@${node.props.username}` } });
      nodes[i + 1] = { type: "text", props: { text: next.props.text.slice(1) } };
    } else if (
      local &&
      node.type === "mention" &&
      !node.props.host &&
      next?.type === "text" &&
      next.props.text.startsWith(".")
    ) {
      // mfm-js が通常のローカル名から分けた末尾のピリオドを、完全一致の照合前に戻す。
      const suffix = /^[a-zA-Z0-9._-]+/.exec(next.props.text)![0];
      out.push({ type: "text", props: { text: node.props.acct + suffix } });
      nodes[i + 1] = { type: "text", props: { text: next.props.text.slice(suffix.length) } };
    } else if (node.type === "text") {
      const parts = splitEmojiShortcodes(node.props.text);
      // Keep the last text node available for the account-emoji boundary check.
      parts.forEach((part, index) => {
        out.push(
          index % 2 === 1
            ? { type: "emojiCode", props: { name: part.slice(1, -1) } }
            : { type: "text", props: { text: part } },
        );
      });
    } else out.push(node);
  }
  return out;
}
