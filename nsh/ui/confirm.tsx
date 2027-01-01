import { signal, Text, View } from "nsh";
import {
  AlertDialog,
  Sheet,
  type AlertDialogOptions,
  type AlertDialogResult,
} from "nsh/base";
import { hasSystemDialogs } from "../src/capabilities";
import { sheetPopupClass, UiButton } from "./controls";

interface PendingConfirm {
  options: AlertDialogOptions;
  resolve: (result: AlertDialogResult) => void;
}

const pending = signal<PendingConfirm | null>(null);

/**
 * Asks the user to confirm an action. Uses the platform's system dialog where
 * available and an in-app sheet on the terminal backend, which has no system
 * dialogs. Call sites and their result handling stay the same on every target.
 */
export function showConfirm(
  options: AlertDialogOptions,
): Promise<AlertDialogResult> {
  if (hasSystemDialogs) return AlertDialog.show(options);
  return new Promise((resolve) => {
    const previous = pending();
    previous?.resolve({ action: null, value: null });
    pending.set({ options, resolve });
  });
}

export function ConfirmDialogHost() {
  const cancelAction = (): string | null => {
    const item = pending();
    if (!item) return null;
    return item.options.actions.find((action) => action.role === "cancel")?.id ?? null;
  };
  const choose = (action: string | null) => {
    const item = pending();
    if (!item) return;
    pending.set(null);
    item.resolve({ action, value: null });
  };
  return (
    <If when={pending() !== null}>
      {() => (
        <Sheet
          open={true}
          onOpenChange={({ open }) => {
            if (!open) choose(cancelAction());
          }}
          accessibilityLabel={pending()!.options.title ?? ""}
          popupClass={sheetPopupClass}
          backdropClass="bg-black/30"
        >
          <View testID="confirm-dialog" class="gap-4">
            <Text
              testID="confirm-dialog-title"
              class="text-lg font-semibold text-card-foreground"
            >
              {pending()!.options.title ?? ""}
            </Text>
            <If when={(pending()!.options.description ?? "") !== ""}>
              <Text
                testID="confirm-dialog-description"
                class="text-sm text-muted-foreground"
              >
                {pending()!.options.description ?? ""}
              </Text>
            </If>
            <View class="flex-row flex-wrap justify-end gap-2">
              <Each
                of={pending()!.options.actions}
                key={(action) => action.id}
              >
                {(action) => (
                  <UiButton
                    variant={
                      action().role === "destructive"
                        ? "danger"
                        : action().role === "cancel"
                          ? "secondary"
                          : "primary"
                    }
                    size="md"
                    testID={`confirm-action-${action().id}`}
                    onPress={() => choose(action().id)}
                  >
                    <Text
                      class={
                        action().role === "destructive"
                          ? "text-sm font-semibold text-destructive"
                          : action().role === "cancel"
                            ? "text-sm font-semibold text-secondary-foreground"
                            : "text-sm font-semibold text-primary-foreground"
                      }
                    >
                      {action().label}
                    </Text>
                  </UiButton>
                )}
              </Each>
            </View>
          </View>
        </Sheet>
      )}
    </If>
  );
}
