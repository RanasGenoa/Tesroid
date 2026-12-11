import type { SettingsUpdateInput } from "@tesroid/shared";
import type { AppStore } from "../../../state/index.js";
import type { PickerValue, TouchPickerOption } from "../../touch-picker.js";
import type { SettingsPollingClock } from "./clock.js";

export const TWO_TAP_WINDOW_MS = 5_000;

export interface SettingsTabContext {
  readonly store: AppStore;
  readonly clock: SettingsPollingClock;
  readonly isReadOnly: boolean;
  rerender(): void;
  openOptionPicker<T extends PickerValue>(
    doc: Document,
    testid: string,
    title: string,
    options: readonly TouchPickerOption<T>[],
    selectedValue: T,
  ): Promise<T | null>;
  savePatch(patch: SettingsUpdateInput, successMessage?: string): Promise<boolean>;
}

export type GeneralTabContext = SettingsTabContext;
