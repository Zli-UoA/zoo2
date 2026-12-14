import { useTranslation } from "react-i18next";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./alert-dialog";
import { Button } from "./button";

export function ConfirmActionDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  onConfirm,
  pending = false,
  confirmDisabled = false,
  error,
  cancelLabel,
  confirmVariant = "destructive",
  retryLabel,
  onRetry,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel: string;
  onConfirm: () => void | Promise<void>;
  pending?: boolean;
  confirmDisabled?: boolean;
  error?: string;
  /** 取り消しボタンの文字（省略時は「キャンセル」） */
  cancelLabel?: string;
  confirmVariant?: "destructive" | "default";
  retryLabel?: string;
  onRetry?: () => void | Promise<void>;
}) {
  const { t } = useTranslation();
  return (
    <AlertDialog
      open={open}
      onOpenChange={(value) => {
        if (!pending) onOpenChange(value);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>
            {cancelLabel ?? t("common.cancel")}
          </AlertDialogCancel>
          {retryLabel && onRetry ? (
            <Button variant="outline" disabled={pending} onClick={() => void onRetry()}>
              {retryLabel}
            </Button>
          ) : null}
          <AlertDialogAction
            variant={confirmVariant}
            disabled={pending || confirmDisabled}
            onClick={() => void onConfirm()}
          >
            {pending ? t("moderation.executing") : confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
