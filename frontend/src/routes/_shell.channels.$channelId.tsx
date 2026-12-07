import { createFileRoute } from "@tanstack/react-router";

import { ChannelScreen } from "../components/chat/ChannelScreen";
import { validateChannelSearch } from "../components/chat/notes/channelSearch";

export const Route = createFileRoute("/_shell/channels/$channelId")({
  validateSearch: validateChannelSearch,
  component: ChannelRoute,
});

function ChannelRoute() {
  const { channelId } = Route.useParams();
  const { message, notes, note } = Route.useSearch();
  return (
    <ChannelScreen channelId={channelId} targetMessageId={message} notesTab={notes} noteId={note} />
  );
}
