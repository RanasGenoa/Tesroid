import type { FavoriteItem } from "@tesroid/shared";
import type { AppState, AppStore } from "../../state/index.js";

// スライスへ渡す狭い契約。可変ドラフト状態の単一所有は HudBarView シェル側（7D 分割設計）。
export interface HudBarKernel {
  readonly store: AppStore;
  keyboardDraft(): string;
  setKeyboardDraft(value: string): void;
  youtubeQueryDraft(): string;
  setYoutubeQueryDraft(value: string): void;
  favoriteError(): string | null;
  rerender(): void;
  addCurrentPage(state: AppState, favorites: readonly FavoriteItem[]): Promise<void>;
}
