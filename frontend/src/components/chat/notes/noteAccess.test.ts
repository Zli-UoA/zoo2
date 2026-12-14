import { describe, expect, it } from "vite-plus/test";

import {
  deriveNotesCapabilities,
  deriveSupportedChannelNotesCapabilities,
  isNotesSupportedChannel,
} from "./noteAccess";

describe("noteAccess", () => {
  it("supports only non-DM, non-encrypted channels", () => {
    expect(isNotesSupportedChannel(null)).toBe(false);
    expect(isNotesSupportedChannel({ is_dm: true, encrypted: false })).toBe(false);
    expect(isNotesSupportedChannel({ is_dm: false, encrypted: true })).toBe(false);
    expect(isNotesSupportedChannel({ is_dm: true, encrypted: true })).toBe(false);
    expect(isNotesSupportedChannel({ is_dm: false, encrypted: false })).toBe(true);
    expect(isNotesSupportedChannel({ is_dm: false, encrypted: undefined })).toBe(true);
  });

  it("derives exact capabilities across channel types, membership, read access, and archive status", () => {
    // Normal active member in unarchived channel -> full access
    expect(
      deriveNotesCapabilities({
        channel: { is_dm: false, encrypted: false },
        canRead: true,
        isMember: true,
        isArchived: false,
      }),
    ).toEqual({
      supported: true,
      canViewActive: true,
      canViewDeleted: true,
      canWrite: true,
    });

    // Member in archived channel -> read active + read deleted, NO write
    expect(
      deriveNotesCapabilities({
        channel: { is_dm: false, encrypted: false },
        canRead: true,
        isMember: true,
        isArchived: true,
      }),
    ).toEqual({
      supported: true,
      canViewActive: true,
      canViewDeleted: true,
      canWrite: false,
    });

    // Non-member viewing public channel -> read active ONLY, no deleted, no write
    expect(
      deriveNotesCapabilities({
        channel: { is_dm: false, encrypted: false },
        canRead: true,
        isMember: false,
        isArchived: false,
      }),
    ).toEqual({
      supported: true,
      canViewActive: true,
      canViewDeleted: false,
      canWrite: false,
    });

    // Cannot read -> all view/write capabilities false
    expect(
      deriveNotesCapabilities({
        channel: { is_dm: false, encrypted: false },
        canRead: false,
        isMember: true,
        isArchived: false,
      }),
    ).toEqual({
      supported: true,
      canViewActive: false,
      canViewDeleted: false,
      canWrite: false,
    });

    // Supported-channel helper matches the exact same permission matrix
    expect(
      deriveSupportedChannelNotesCapabilities({
        canRead: true,
        isMember: true,
        isArchived: false,
      }),
    ).toEqual({ canViewActive: true, canViewDeleted: true, canWrite: true });
    expect(
      deriveSupportedChannelNotesCapabilities({
        canRead: true,
        isMember: false,
        isArchived: false,
      }),
    ).toEqual({ canViewActive: true, canViewDeleted: false, canWrite: false });
    expect(
      deriveSupportedChannelNotesCapabilities({
        canRead: true,
        isMember: true,
        isArchived: true,
      }),
    ).toEqual({ canViewActive: true, canViewDeleted: true, canWrite: false });

    // DM and encrypted channels -> all false even when member & readable
    for (const unsupported of [
      { is_dm: true, encrypted: false },
      { is_dm: false, encrypted: true },
      null,
    ]) {
      expect(
        deriveNotesCapabilities({
          channel: unsupported,
          canRead: true,
          isMember: true,
          isArchived: false,
        }),
      ).toEqual({
        supported: false,
        canViewActive: false,
        canViewDeleted: false,
        canWrite: false,
      });
    }
  });

  it("blocks notes when encryption downgrade is detected or encryption check is still pending", () => {
    const plainChannel = { is_dm: false, encrypted: false };
    expect(isNotesSupportedChannel(plainChannel, { treatAsEncrypted: true })).toBe(false);
    expect(isNotesSupportedChannel(plainChannel, { checkingEncryption: true })).toBe(false);
    expect(
      isNotesSupportedChannel(plainChannel, {
        treatAsEncrypted: false,
        checkingEncryption: false,
      }),
    ).toBe(true);

    expect(
      deriveNotesCapabilities({
        channel: plainChannel,
        canRead: true,
        isMember: true,
        isArchived: false,
        treatAsEncrypted: true,
      }),
    ).toEqual({
      supported: false,
      canViewActive: false,
      canViewDeleted: false,
      canWrite: false,
    });

    expect(
      deriveNotesCapabilities({
        channel: plainChannel,
        canRead: true,
        isMember: true,
        isArchived: false,
        checkingEncryption: true,
      }),
    ).toEqual({
      supported: false,
      canViewActive: false,
      canViewDeleted: false,
      canWrite: false,
    });
  });
});
