import { ActivityIcon, Settings2Icon, UserPlusIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { CallMenu, CallMoreMenu } from "../src/components/call/CallControls";
import { CallInvitePicker } from "../src/components/call/CallInvitePicker";

const statusPlaceholder: ReactNode = (
  <p className="text-sm text-muted-foreground">
    通話の状態（回線・コーデックなど）は、実際の通話でだけ表示します。
  </p>
);
const devicesPlaceholder: ReactNode = (
  <p className="text-sm text-muted-foreground">機器の選択は、実際の通話でだけ表示します。</p>
);

/** 通話の画面の三点のボタン。中身は説明の文だけ。 */
export function StoryCallMoreMenu() {
  return <CallMoreMenu devices={devicesPlaceholder} status={statusPlaceholder} />;
}

/**
 * 通話の Story で使う、招待・通信状況・オーディオデバイスのボタン。通信状況と機器の選択は
 * 通話の状態を読むので、Story では説明の文だけを出す。
 */
export function StoryCallMenus({
  isDm = false,
  disabled = false,
  slots,
  grouped = false,
}: {
  /** DM では招待のボタンを出さない。 */
  isDm?: boolean;
  /** 接続中は招待できない。 */
  disabled?: boolean;
  /** 招待できる残りの人数。 */
  slots: number;
  /** 通信状況とオーディオデバイスを出さない（通話の画面では `StoryCallMoreMenu` に入れる）。 */
  grouped?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <>
      {isDm ? null : (
        <CallMenu
          label={t("call.inviteButton")}
          icon={<UserPlusIcon className="size-4" />}
          disabled={disabled}
        >
          <CallInvitePicker
            candidates={[
              { id: "d", name: "Dave" },
              { id: "e", name: "Erin" },
            ]}
            slots={slots}
            onInvite={() => {}}
          />
        </CallMenu>
      )}
      {grouped ? null : (
        <>
          <CallMenu label={t("call.statusButton")} icon={<ActivityIcon className="size-4" />} wide>
            {statusPlaceholder}
          </CallMenu>
          <CallMenu label={t("call.devicesButton")} icon={<Settings2Icon className="size-4" />}>
            {devicesPlaceholder}
          </CallMenu>
        </>
      )}
    </>
  );
}
