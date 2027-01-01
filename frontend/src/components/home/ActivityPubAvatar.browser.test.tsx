import "../../styles.css";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";
import { PresenceBadge } from "../profile/UserStatus";
import { StatusContext } from "../profile/status-context";
import { LocaleProvider } from "../i18n/LocaleProvider";
import { ActivityPubAvatar } from "./ActivityPubAvatar";

describe("ActivityPubAvatar", () => {
  it("reads out the presence of a local user next to the picture, not hidden inside it", async () => {
    localStorage.setItem("zoo:locale", "ja");
    render(
      <LocaleProvider>
        <StatusContext.Provider
          value={{
            account: null,
            settings: null,
            badge: () => <PresenceBadge presence="active" />,
            emoji: () => null,
            profile: () => null,
          }}
        >
          <ActivityPubAvatar name="Alice" localUserId="u1" />
        </StatusContext.Provider>
      </LocaleProvider>,
    );
    const picture = screen.getByRole("img", { name: "Alice" });
    // The children of an image are not read out: the state name must be outside it.
    const state = await screen.findByText("アクティブ");
    expect(picture.contains(state)).toBe(false);
    // The lamp keeps the avatar's size.
    const lamp = state.closest("[data-slot=avatar-badge]") as HTMLElement;
    expect(lamp.getBoundingClientRect().width).toBeGreaterThan(0);
  });
});
