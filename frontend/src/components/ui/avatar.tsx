"use client";

import * as React from "react";
import { Avatar as AvatarPrimitive } from "@base-ui/react/avatar";
import { cn } from "cn";
import { resolvePublicConfig } from "../../lib/config";
import { proxyImageUrl } from "../../lib/media-proxy";
import { subscribeMediaProxyEndpoint } from "../../lib/preview-endpoints";
import { avatarSource, subscribeAvatar } from "../../lib/pwa/avatar-cache";

function Avatar({
  className,
  size = "default",
  ...props
}: AvatarPrimitive.Root.Props & {
  size?: "default" | "sm" | "lg";
}) {
  return (
    <AvatarPrimitive.Root
      data-slot="avatar"
      data-size={size}
      className={cn(
        "group/avatar relative flex size-8 shrink-0 rounded-full select-none after:absolute after:inset-0 after:rounded-full after:border after:border-border after:mix-blend-darken data-[size=lg]:size-10 data-[size=sm]:size-6 dark:after:mix-blend-lighten",
        className,
      )}
      {...props}
    />
  );
}

function AvatarImage(props: AvatarPrimitive.Image.Props) {
  const slackSource = props.src ? slackAvatarUrl(props.src) : undefined;
  if (slackSource) {
    return <SlackAvatarImage {...props} src={slackSource} srcSet={undefined} />;
  }
  return <CachedAvatarImage {...props} />;
}

function slackAvatarUrl(src: string): string | undefined {
  try {
    const url = new URL(src, "https://same-origin.invalid");
    return url.hostname === "avatars.slack-edge.com" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function SlackAvatarImage({ src, ...props }: AvatarPrimitive.Image.Props & { src: string }) {
  const [endpoint, setEndpoint] = React.useState("");
  React.useEffect(() => subscribeMediaProxyEndpoint(resolvePublicConfig(), setEndpoint), []);
  const source = proxyImageUrl(endpoint, src);
  return source ? <CachedAvatarImage {...props} src={source} /> : null;
}

function CachedAvatarImage({ className, src, ...props }: AvatarPrimitive.Image.Props) {
  const subscribe = React.useCallback((notify: () => void) => subscribeAvatar(src, notify), [src]);
  const snapshot = React.useCallback(() => avatarSource(src), [src]);
  const source = React.useSyncExternalStore(subscribe, snapshot, () => src);
  return (
    <>
      {/* Keep the source available while initials are displayed after a failed load. */}
      {src ? <span hidden aria-hidden="true" data-zoo-avatar-src={src} /> : null}
      <AvatarPrimitive.Image
        key={source}
        src={source}
        data-slot="avatar-image"
        className={cn("aspect-square size-full rounded-full object-cover", className)}
        {...props}
      />
    </>
  );
}

function AvatarFallback({ className, ...props }: AvatarPrimitive.Fallback.Props) {
  return (
    <AvatarPrimitive.Fallback
      data-slot="avatar-fallback"
      className={cn(
        "flex size-full items-center justify-center rounded-full bg-muted text-sm text-muted-foreground group-data-[size=sm]/avatar:text-xs",
        className,
      )}
      {...props}
    />
  );
}

function AvatarBadge({
  className,
  presence,
  ...props
}: React.ComponentProps<"span"> & { presence?: "active" | "away" }) {
  return (
    <span
      data-slot="avatar-badge"
      className={cn(
        "absolute right-0 bottom-0 z-10 inline-flex items-center justify-center rounded-full bg-primary text-primary-foreground bg-blend-color ring-2 ring-background select-none",
        "group-data-[size=sm]/avatar:size-2 group-data-[size=sm]/avatar:[&>svg]:hidden",
        "group-data-[size=default]/avatar:size-2.5 group-data-[size=default]/avatar:[&>svg]:size-2",
        "group-data-[size=lg]/avatar:size-3 group-data-[size=lg]/avatar:[&>svg]:size-2",
        presence === "active" && "bg-success-solid",
        presence === "away" && "border-2 border-muted-foreground bg-background",
        className,
      )}
      {...props}
    />
  );
}

function AvatarGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="avatar-group"
      className={cn(
        "group/avatar-group flex -space-x-2 *:data-[slot=avatar]:ring-2 *:data-[slot=avatar]:ring-background",
        className,
      )}
      {...props}
    />
  );
}

function AvatarGroupCount({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="avatar-group-count"
      className={cn(
        "relative flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-sm text-muted-foreground ring-2 ring-background group-has-data-[size=lg]/avatar-group:size-10 group-has-data-[size=sm]/avatar-group:size-6 [&>svg]:size-4 group-has-data-[size=lg]/avatar-group:[&>svg]:size-5 group-has-data-[size=sm]/avatar-group:[&>svg]:size-3",
        className,
      )}
      {...props}
    />
  );
}

export { Avatar, AvatarImage, AvatarFallback, AvatarGroup, AvatarGroupCount, AvatarBadge };
