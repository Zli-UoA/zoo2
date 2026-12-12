import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowUpIcon, ChevronDownIcon, LifeBuoyIcon, ShieldCheckIcon } from "lucide-react";
import { cn } from "cn";

import { buttonVariants } from "../ui/button";
import { inlineLinkClassName } from "../ui/external-link";
import { PublicPageContent, PublicPageIntro, publicCardClassName } from "./PublicPage";

const operator = "Zli";
const linkClass = cn(inlineLinkClassName, "underline");

function PublicInfoLayout({
  page,
  intro,
  children,
}: {
  page: "privacy" | "support";
  intro: ReactNode;
  children: ReactNode;
}) {
  const privacy = page === "privacy";
  const Icon = privacy ? ShieldCheckIcon : LifeBuoyIcon;
  const destination = privacy ? "/support.html" : "/privacy.html";
  return (
    <main id="top" lang="ja" className="min-h-dvh bg-muted text-foreground">
      <PublicPageContent
        navigation={
          <Link to={destination} className={buttonVariants({ variant: "outline" })}>
            {privacy ? "お問い合わせ" : "プライバシー"}
          </Link>
        }
      >
        <PublicPageIntro>
          <div className="flex items-center gap-3">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-muted">
              <Icon aria-hidden="true" className="size-5" />
            </span>
            <h1 className="text-lg font-semibold">
              {privacy ? "プライバシーポリシー" : "お問い合わせ"}
            </h1>
          </div>
          {intro}
        </PublicPageIntro>
        {children}
        <nav aria-label="ご案内" className="flex flex-wrap items-center justify-between gap-3">
          <Link to={destination} className={buttonVariants({ variant: "outline" })}>
            {privacy ? "お問い合わせ" : "プライバシーポリシー"}
          </Link>
          <a href="#top" className={buttonVariants({ variant: "ghost" })}>
            <ArrowUpIcon aria-hidden="true" />
            ページ上部へ
          </a>
        </nav>
      </PublicPageContent>
    </main>
  );
}

function Question({
  title,
  children,
  open,
}: {
  title: string;
  children: ReactNode;
  open?: boolean;
}) {
  return (
    <details className="group" open={open}>
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 py-4 text-sm font-medium hover:text-link [&::-webkit-details-marker]:hidden">
        {title}
        <ChevronDownIcon
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground group-open:rotate-180"
        />
      </summary>
      <div className="space-y-3 pb-4 text-sm leading-relaxed text-muted-foreground">{children}</div>
    </details>
  );
}

export function SupportPage() {
  return (
    <PublicInfoLayout
      page="support"
      intro={
        <>
          <p className="text-sm leading-relaxed">
            Zooの使い方や不具合、通報、アカウントの削除についてご案内します。
          </p>
          <aside
            id="contact"
            aria-labelledby="contact-title"
            className="scroll-mt-6 space-y-3 border-t pt-5"
          >
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="contact-title" className="font-semibold">
                お問い合わせ窓口
              </h2>
              <span className="rounded-md bg-muted px-2 py-1 text-xs font-medium text-muted-foreground">
                準備中
              </span>
            </div>
            <p className="text-sm leading-relaxed">
              お問い合わせ、通報、削除依頼の受付先は、決まり次第こちらに掲載します。
            </p>
            <p className="text-sm leading-relaxed text-muted-foreground">
              パスワード、認証コード、暗号化の復旧情報は送らないでください。
            </p>
            <p className="text-sm text-muted-foreground">
              運営者 <strong className="ml-2 font-medium text-foreground">{operator}</strong>
            </p>
          </aside>
        </>
      }
    >
      <section className="space-y-4" aria-labelledby="faq-heading">
        <h2 id="faq-heading" className="font-semibold">
          よくある質問
        </h2>
        <div className={cn(publicCardClassName, "divide-y")}>
          <Question title="iPhoneでログインするには？" open>
            <p>
              起動画面で「パスキーでログイン」を選び、Zliのアカウントに登録したパスキーで認証してください。
            </p>
          </Question>
          <Question title="iPhoneの通知を止めるには？">
            <p>
              Zooの「プロフィール」→「設定」→「プッシュ通知」で「通知を無効にする」を選びます。ロック画面での表示だけを変えたい場合は、iPhoneの「設定」→「通知」→「Zoo」で変更できます。
            </p>
          </Question>
          <Question title="不具合について何を伝えればいいですか？">
            <p>
              端末の機種、OSとZooのバージョン、問題が起きた日時と画面、直前の操作を控えておいてください。期待した動作と実際の動作が分かると、原因を調べやすくなります。
            </p>
          </Question>
          <Question title="迷惑な投稿やユーザーを通報するには？">
            <p>
              通報窓口は準備中です。対象の投稿へのリンク、日時、どのような問題があったかを控えておいてください。会話の内容や個人情報を公開の場に投稿しないでください。
            </p>
          </Question>
          <Question title="アカウントや個人データを削除するには？">
            <p>
              削除依頼の受付方法、本人確認の手順、削除の対象と完了までの目安は準備中です。Zooからログアウトしても、アカウントは削除されません。
            </p>
            <p>
              <Link to="/privacy.html" hash="retention" className={linkClass}>
                データの保存と削除について
              </Link>
            </p>
          </Question>
        </div>
      </section>
    </PublicInfoLayout>
  );
}

const sections = [
  {
    id: "account",
    title: "アカウントとプロフィール",
    body: (
      <>
        <p>
          Zliの認証サービスで本人を確認し、認証用の識別子をZooのユーザーIDと結び付けます。ユーザー名、表示名、アイコンは会話や参加者一覧に表示します。公開プロフィールに記入した表示名や自己紹介は、ログインしていない人も閲覧できます。
        </p>
        <p>
          外部サービスからのフォロー申請を承認または拒否すると、結果を相手のサービスに送ります。承認した場合は、フォロー関係を管理するため、あなたのユーザーIDと相手のアカウントIDを結び付けて保存します。
        </p>
      </>
    ),
  },
  {
    id: "messages",
    title: "会話と添付ファイル",
    body: (
      <>
        <p>
          メッセージ本文、送信者と宛先、送信日時、写真・動画・音声などの添付ファイル、リアクションを会話の配信と履歴表示に使います。複数の端末で未読の表示をそろえるため、会話ごとにどこまで読んだかを保存します。
        </p>
        <p>
          暗号化チャンネルでは本文と添付ファイルを送信前に暗号化し、暗号化に使う端末IDをアカウントに登録します。
        </p>
      </>
    ),
  },
  {
    id: "integrations",
    title: "連携アプリとの情報共有",
    body: (
      <>
        <h3 className="pt-2 font-semibold">チャンネルへの投稿</h3>
        <p>
          暗号化されていないチャンネルでは、投稿を読む権限を持ち、新着投稿を受け取る設定の参加アプリに、通常の投稿でも本文、投稿者のユーザーID、チャンネルIDなどが届きます。設定によっては、投稿の編集や返信、リアクションも届きます。
        </p>
        <p>
          暗号化チャンネルでも、メンバーの許可を得て参加したボットは、受け取った暗号文を復号して投稿を読めます。
        </p>
        <h3 className="pt-2 font-semibold">リンクの展開</h3>
        <p>
          暗号化されていないチャンネルでは、リンクの展開権限を持ち、リンクの通知を受け取る設定の参加アプリに、投稿したHTTPSリンクを共有します。対象はそのアプリが登録したドメインのリンクです。本文を読む権限がないアプリにも、該当するURL、投稿ID、投稿者のユーザーID、チャンネルIDが届きます。
        </p>
        <h3 className="pt-2 font-semibold">フォームへの入力</h3>
        <p>
          フォームを操作すると、ユーザーIDと入力内容が連携先に渡る場合があります。選択肢を探すための検索語や、メールアドレス欄への入力も対象です。ファイルは選んだ時点でZooにアップロードされ、フォームを送信すると連携先が取得できるようになります。
        </p>
      </>
    ),
  },
  {
    id: "calls",
    title: "通知と通話",
    body: (
      <>
        <h3 className="pt-2 font-semibold">プッシュ通知と着信</h3>
        <p>
          端末に発行された通知用の識別子をアカウントと関連付け、Appleの通知サービスを通じてメッセージの通知や通話の着信を届けます。
        </p>
        <h3 className="pt-2 font-semibold">音声・ビデオ通話</h3>
        <p>
          許可を得てマイクやカメラを使い、通話の参加者に音声や映像を届けます。通信を中継する場合があります。招待と応答を管理するため、招待した人と相手、応答状況、時刻を記録します。中継事業者や録音・録画の有無は確認中です。
        </p>
        <p>
          接続の遅れを調べるため、接続にかかった時間、接続結果、相手の人数、通信経路の種類を記録します。この計測データに通話の音声・映像やユーザーIDは含めません。
        </p>
        <h3 className="pt-2 font-semibold">SiriとApple Watch</h3>
        <p>
          Siriを使う場合はメンバー名や依頼内容をSiriと共有します。Apple
          Watchには、ペアリングしたiPhoneから通知の種類、送信者、未読件数、通話の状態などを送ります。
        </p>
      </>
    ),
  },
  {
    id: "retention",
    title: "データの保存と削除",
    body: (
      <>
        <p>
          端末には、会話を開き直すための履歴や画像などを保存します。ログアウト後も端末に残る公開アイコンやスタンプ画像があります。
        </p>
        <p>
          サーバー上の投稿、添付ファイル、アカウント情報、通話の招待・接続記録、運用ログ、バックアップの保存期間と削除基準は確認中です。
        </p>
        <p>
          同意の撤回や削除依頼の手順、本人確認の方法、削除の対象、他の参加者の会話に残る情報や保持が必要な例外については、決まり次第お知らせします。
        </p>
      </>
    ),
  },
  {
    id: "contact",
    title: "運営者とお問い合わせ",
    body: (
      <>
        <p>
          Zooの運営者は{operator}
          です。認証、通知、通話などの処理に外部サービスを利用する場合があります。委託先やSlackなどの連携先に共有する情報の範囲と保護の方法は確認中です。
        </p>
        <p>
          個人情報の取り扱いに関するご質問や削除依頼の受付先は準備中です。決まり次第、
          <Link to="/support.html" hash="contact" className={linkClass}>
            お問い合わせ窓口
          </Link>
          に掲載します。
        </p>
      </>
    ),
  },
];

export function PrivacyPage() {
  return (
    <PublicInfoLayout
      page="privacy"
      intro={
        <>
          <p className="text-sm leading-relaxed">
            Zooで扱う情報と、その利用目的や共有先について説明します。
          </p>
          <p className="text-sm text-muted-foreground">この文書は草案です。施行日は未定です。</p>
          <nav aria-labelledby="contents-title" className="space-y-3 border-t pt-5">
            <h2 id="contents-title" className="font-semibold">
              目次
            </h2>
            <ol className="grid gap-x-4 text-sm sm:grid-cols-2">
              {sections.map(({ id, title }) => (
                <li key={id}>
                  <a
                    href={`#${id}`}
                    className={cn(inlineLinkClassName, "block py-2 hover:underline")}
                  >
                    {title}
                  </a>
                </li>
              ))}
            </ol>
          </nav>
        </>
      }
    >
      <article className="space-y-4">
        {sections.map(({ id, title, body }) => (
          <section key={id} id={id} className={cn(publicCardClassName, "scroll-mt-6 space-y-3")}>
            <h2 className="font-semibold">{title}</h2>
            <div className="space-y-3 text-sm leading-relaxed">{body}</div>
          </section>
        ))}
      </article>
    </PublicInfoLayout>
  );
}
