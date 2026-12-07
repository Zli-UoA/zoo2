import type { ChannelRow } from "../../../lib/electric/types";

export interface NotesChannelPermissionInput {
  readonly canRead: boolean;
  readonly isMember: boolean;
  readonly isArchived: boolean;
}

export interface NotesCapabilities {
  readonly supported: boolean;
  readonly canViewActive: boolean;
  readonly canViewDeleted: boolean;
  readonly canWrite: boolean;
}

export interface NotesCapabilityInput extends NotesChannelPermissionInput {
  readonly channel: Pick<ChannelRow, "is_dm" | "encrypted"> | null;
}

export function isNotesSupportedChannel(
  channel: Pick<ChannelRow, "is_dm" | "encrypted"> | null,
): boolean {
  return channel !== null && !channel.is_dm && channel.encrypted !== true;
}

export function deriveSupportedChannelNotesCapabilities(
  input: NotesChannelPermissionInput,
): Omit<NotesCapabilities, "supported"> {
  return {
    canViewActive: input.canRead,
    canViewDeleted: input.canRead && input.isMember,
    canWrite: input.canRead && input.isMember && !input.isArchived,
  };
}

export function deriveNotesCapabilities(input: NotesCapabilityInput): NotesCapabilities {
  const supported = isNotesSupportedChannel(input.channel);
  if (!supported) {
    return {
      supported: false,
      canViewActive: false,
      canViewDeleted: false,
      canWrite: false,
    };
  }
  return {
    supported: true,
    ...deriveSupportedChannelNotesCapabilities(input),
  };
}
