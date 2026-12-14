import { useMemo, type ReactNode } from "react";

import type { CryptoWorker } from "../src/lib/e2ee/cryptoWorker";
import { E2eeContext, useE2ee } from "../src/lib/e2ee/e2ee-context";
import type { CryptoOperation } from "../src/lib/e2ee/protocol";

/** 暗号ストアへの問い合わせだけをチャンネルごとに再現する。 */
export function EncryptionCheckProvider({
  check,
  children,
}: {
  check: (channelId: string) => Promise<boolean>;
  children: ReactNode;
}) {
  const context = useE2ee();
  const worker = useMemo<CryptoWorker>(
    () => ({
      request: (async (operation: CryptoOperation) => {
        if (operation.op !== "megolmIsKnownEncrypted") throw new Error(operation.op);
        return check(operation.channelId);
      }) as CryptoWorker["request"],
      terminate() {},
    }),
    [check],
  );
  return <E2eeContext.Provider value={{ ...context, worker }}>{children}</E2eeContext.Provider>;
}
