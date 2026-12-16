-- App のコラボレーター（開発者・管理者に加えて App を管理できる利用者）と、監査履歴の対象利用者。
-- どちらも追加だけで、適用前の backend もそのまま動く。
ALTER TABLE "app_audit_log" ADD COLUMN "target_user_id" text NULL, ADD CONSTRAINT "app_audit_log_target_user_id_fkey" FOREIGN KEY ("target_user_id") REFERENCES "users" ("id") ON UPDATE NO ACTION ON DELETE NO ACTION;
CREATE TABLE "app_collaborators" (
  "app_id" text NOT NULL,
  "user_id" text NOT NULL,
  "added_by" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("app_id", "user_id"),
  CONSTRAINT "app_collaborators_added_by_fkey" FOREIGN KEY ("added_by") REFERENCES "users" ("id") ON UPDATE NO ACTION ON DELETE NO ACTION,
  CONSTRAINT "app_collaborators_app_id_fkey" FOREIGN KEY ("app_id") REFERENCES "apps" ("id") ON UPDATE NO ACTION ON DELETE NO ACTION,
  CONSTRAINT "app_collaborators_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON UPDATE NO ACTION ON DELETE NO ACTION
);
CREATE INDEX "app_collaborators_user" ON "app_collaborators" ("user_id");
