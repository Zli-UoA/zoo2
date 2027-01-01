import { signal, Text, View, Image } from "nsh";
import { type Session } from "../src/session";
import { kitchenFromShortcode, kitchenParts, reactionKey } from "../src/kitchen";
import { type DisplayEmoji, type Message } from "../src/types";
import { KitchenEmojiView, emojiImageSize, emojiSource } from "../mfm/MfmContent";

export interface ReactionGroup {
  emoji: string;
  count: number;
  mine: boolean;
  names: string[];
}

export function ReactionEmojiView(props: {
  emoji: string;
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
}) {
  const failed = signal(false);
  const kitchen = () => {
    if (kitchenParts(props.emoji)) return reactionKey(props.emoji);
    const match = /^:([A-Za-z0-9_+-]{1,64}):$/.exec(props.emoji);
    if (!match) return null;
    return kitchenFromShortcode(match[1]);
  };
  const customName = () => {
    const match = /^:([A-Za-z0-9_+-]{1,64}):$/.exec(props.emoji);
    return match ? match[1] : null;
  };
  const source = () => {
    const name = customName();
    if (!name) return null;
    return emojiSource(name, props.emojis?.(), props.session);
  };
  const image = () => (failed() ? null : source());
  const size = () => (image() ? emojiImageSize(image()!, 18) : { width: 0, height: 0 });
  return (
    <View class="flex-row items-center">
      <If when={kitchen() !== null}>
        <KitchenEmojiView
          value={() => kitchen() ?? ""}
          size={18}
          reaction
          testID="kitchen-reaction"
        />
      </If>
      <If when={kitchen() === null}>
        <If when={image() !== null}>
          <Image
            src={image()!.src}
            onError={() => failed.set(true)}
            accessibilityLabel={props.emoji}
            style={{ width: size().width, height: size().height }}
          />
        </If>
        <If when={image() === null}>
          <Text class="text-sm">{props.emoji}</Text>
        </If>
      </If>
    </View>
  );
}

export function reactionGroups(message: Message, session: Session): ReactionGroup[] {
  const reactions = message.display_data.reactions ?? [];
  if (reactions.length === 0) return [];
  const meId = session.me()?.id;
  const groups = new Map<string, ReactionGroup>();
  for (const reaction of reactions) {
    const group = groups.get(reaction.emoji) ?? {
      emoji: reaction.emoji,
      count: 0,
      mine: false,
      names: [],
    };
    group.count += 1;
    if (meId && reaction.user_id === meId) group.mine = true;
    const name =
      reaction.display_name?.trim() ||
      reaction.user_name?.trim() ||
      (reaction.user_id ? session.users()[reaction.user_id]?.display_name?.trim() : "") ||
      reaction.user_id ||
      "";
    if (name) group.names.push(name);
    groups.set(reaction.emoji, group);
  }
  return [...groups.values()];
}
