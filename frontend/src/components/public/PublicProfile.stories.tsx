import type { Meta, StoryObj } from "@storybook/react-vite";
import { within } from "storybook/test";
import { playForImplementation } from "../../../.storybook/play-for-implementation";
import { http, HttpResponse } from "msw";
import { publicProfile, imagePublicProfile } from "../../../.storybook/public-profile-fixtures";
import { homeImageHandler } from "../../../.storybook/home-fixtures";
import { PublicProfile } from "./PublicProfile";

const endpoint = "*/api/activitypub/users/alice/profile";
const meta = {
  title: "Pages/PublicProfile",
  component: PublicProfile,
  args: { userId: "alice" },
  parameters: {
    a11y: { test: "error" },
    msw: { handlers: [http.get(endpoint, () => HttpResponse.json(publicProfile))] },
  },
} satisfies Meta<typeof PublicProfile>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  play: playForImplementation(async ({ canvasElement }) => {
    await within(canvasElement).findByRole("heading", { level: 1, name: "Alice / アリス" });
  }),
};
export const NotFound: Story = {
  parameters: {
    msw: { handlers: [http.get(endpoint, () => new HttpResponse(null, { status: 404 }))] },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    await within(canvasElement).findByRole("alert");
  }),
};
export const Mobile: Story = { globals: { viewport: { value: "mobile", isRotated: false } } };
export const Pagination: Story = {
  args: { before: "p1" },
  parameters: {
    msw: {
      handlers: [
        http.get(endpoint, () =>
          HttpResponse.json({
            ...publicProfile,
            posts: [publicProfile.posts[1]],
            next_cursor: null,
          }),
        ),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    await within(canvasElement).findByRole("article");
  }),
};

export const WithImages: Story = {
  parameters: {
    msw: {
      handlers: [http.get(endpoint, () => HttpResponse.json(imagePublicProfile)), homeImageHandler],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    await within(canvasElement).findByRole("img", { name: "profile-photo.png" });
  }),
};
