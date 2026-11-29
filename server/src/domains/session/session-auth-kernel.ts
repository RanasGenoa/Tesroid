import type { SessionRole } from "@tesroid/shared";
import type { SessionServiceDeps } from "./session-service.js";

// 認証スライスへ渡す狭い契約。可変トークン状態と tokenLastRole の単一所有は SessionService 本体（7E 分割設計）。
export interface SessionAuthKernel {
  readonly deps: SessionServiceDeps;
  activePrimaryToken(): string | null;
  setActivePrimaryToken(value: string | null): void;
  pendingGracePrimaryToken(): string | null;
  setPendingGracePrimaryToken(value: string | null): void;
  setTokenLastRole(token: string, role: SessionRole): void;
  lastRole(token: string): SessionRole | undefined;
  revokeAndForgetToken(token: string): void;
}
