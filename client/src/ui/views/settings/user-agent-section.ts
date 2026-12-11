import {
  BUILTIN_USER_AGENT_PRESETS,
  type CustomUserAgentPreset,
  DEFAULT_USER_AGENT_SETTINGS,
  findUserAgentPreset,
  listAllUserAgentPresets,
  type UserAgentSettings,
  validateUserAgentSettingsUpdate,
} from "@tesroid/shared";
import type { AppState } from "../../../state/index.js";
import { el, svgIconButton, touchButton } from "../../dom.js";
import { ICONS, svgSpan } from "../../icons.js";
import type { TouchPickerOption } from "../../touch-picker.js";
import type { BrowserTabState } from "./browser-tab.js";
import type { SettingsTabContext } from "./context.js";

export const GLOBAL_FOLLOW_PICKER_VALUE = "";
export const GLOBAL_FOLLOW_LABEL = "グローバル設定を使用";

export function buildUserAgentPickerOptions(
  userAgent: UserAgentSettings,
  includeGlobalFollow: boolean,
): TouchPickerOption<string>[] {
  const options: TouchPickerOption<string>[] = [];
  if (includeGlobalFollow) {
    options.push({ value: GLOBAL_FOLLOW_PICKER_VALUE, label: GLOBAL_FOLLOW_LABEL });
  }
  for (const preset of listAllUserAgentPresets(userAgent)) {
    options.push({ value: preset.id, label: preset.name });
  }
  return options;
}

export function getUserAgentPresetLabel(
  userAgent: UserAgentSettings,
  presetId: string | null | undefined,
  includeGlobalFallback: boolean,
): string {
  const defaultName = BUILTIN_USER_AGENT_PRESETS[0]?.name ?? "標準 (Linux / Chrome)";
  if (presetId === null || presetId === undefined || presetId === "") {
    return includeGlobalFallback ? GLOBAL_FOLLOW_LABEL : defaultName;
  }
  const found = findUserAgentPreset(userAgent, presetId);
  if (found !== null) {
    return found.name;
  }
  return includeGlobalFallback ? GLOBAL_FOLLOW_LABEL : defaultName;
}

function createCustomPresetId(nowMs: number): string {
  return `ua-${nowMs}-${Math.random().toString(36).slice(2, 6)}`;
}

async function handleAddCustomPreset(
  ctx: SettingsTabContext,
  tab: BrowserTabState,
  uaSettings: UserAgentSettings,
): Promise<void> {
  const candidate: CustomUserAgentPreset = {
    id: createCustomPresetId(ctx.clock.nowMs()),
    name: tab.newPresetNameDraft.trim(),
    userAgent: tab.newPresetUaDraft.trim(),
  };
  const nextCustom = [...uaSettings.customPresets, candidate];
  const validation = validateUserAgentSettingsUpdate({ customPresets: nextCustom });
  if (!validation.ok) {
    tab.error = validation.message;
    ctx.rerender();
    return;
  }
  tab.error = null;
  const ok = await ctx.savePatch(
    { userAgent: { customPresets: validation.value.customPresets } },
    "UA プリセットを追加しました",
  );
  if (ok) {
    tab.newPresetNameDraft = "";
    tab.newPresetUaDraft = "";
    ctx.rerender();
  }
}

async function handleSaveEditedPreset(
  ctx: SettingsTabContext,
  tab: BrowserTabState,
  uaSettings: UserAgentSettings,
  targetId: string,
): Promise<void> {
  const nextCustom = uaSettings.customPresets.map((item) =>
    item.id === targetId
      ? {
          id: item.id,
          name: tab.editingPresetName.trim(),
          userAgent: tab.editingPresetUa.trim(),
        }
      : item,
  );
  const validation = validateUserAgentSettingsUpdate({ customPresets: nextCustom });
  if (!validation.ok) {
    tab.error = validation.message;
    ctx.rerender();
    return;
  }
  tab.error = null;
  const ok = await ctx.savePatch(
    { userAgent: { customPresets: validation.value.customPresets } },
    "UA プリセットを更新しました",
  );
  if (ok) {
    tab.editingPresetId = null;
    ctx.rerender();
  }
}

async function handleDeleteCustomPreset(
  ctx: SettingsTabContext,
  tab: BrowserTabState,
  uaSettings: UserAgentSettings,
  targetId: string,
): Promise<void> {
  const remaining = uaSettings.customPresets.filter((item) => item.id !== targetId);
  tab.error = null;
  const ok = await ctx.savePatch(
    { userAgent: { customPresets: remaining } },
    "UA プリセットを削除しました",
  );
  if (ok && tab.editingPresetId === targetId) {
    tab.editingPresetId = null;
  }
  if (ok && tab.newFavUaPresetId === targetId) {
    tab.newFavUaPresetId = null;
  }
  if (ok && tab.editingFavUaPresetId === targetId) {
    tab.editingFavUaPresetId = null;
  }
}

function renderCustomPresetEditCard(
  doc: Document,
  ctx: SettingsTabContext,
  tab: BrowserTabState,
  uaSettings: UserAgentSettings,
  preset: CustomUserAgentPreset,
): HTMLElement {
  const nameInput = el(doc, "input", {
    className: "form-input form-input--compact",
    attrs: {
      type: "text",
      placeholder: "表示名",
      "data-testid": "ua-preset-edit-name",
    },
  });
  nameInput.value = tab.editingPresetName;
  nameInput.addEventListener("input", () => {
    tab.editingPresetName = nameInput.value;
  });

  const uaInput = el(doc, "input", {
    className: "form-input form-input--compact",
    attrs: {
      type: "text",
      placeholder: "User-Agent 文字列",
      "data-testid": "ua-preset-edit-value",
    },
  });
  uaInput.value = tab.editingPresetUa;
  uaInput.addEventListener("input", () => {
    tab.editingPresetUa = uaInput.value;
  });

  return el(doc, "div", { className: "fav-form-card" }, [
    nameInput,
    uaInput,
    el(doc, "div", { className: "row-actions" }, [
      touchButton(
        doc,
        "保存",
        () => {
          void handleSaveEditedPreset(ctx, tab, uaSettings, preset.id);
        },
        {
          className: "btn btn--primary btn--sm",
          disabled: ctx.isReadOnly,
          attrs: { "data-action": "ua-preset-edit-save" },
        },
      ),
      touchButton(
        doc,
        "キャンセル",
        () => {
          tab.editingPresetId = null;
          tab.error = null;
          ctx.rerender();
        },
        {
          className: "btn btn--secondary btn--sm",
          attrs: { "data-action": "ua-preset-edit-cancel" },
        },
      ),
    ]),
  ]);
}

export function renderUserAgentSection(
  doc: Document,
  state: AppState,
  ctx: SettingsTabContext,
  tab: BrowserTabState,
): HTMLElement {
  const uaSettings = state.settings?.userAgent ?? DEFAULT_USER_AGENT_SETTINGS;
  const totalCount = BUILTIN_USER_AGENT_PRESETS.length + uaSettings.customPresets.length;
  const globalLabel = getUserAgentPresetLabel(uaSettings, uaSettings.globalPresetId, false);

  const globalPickerBtn = el(doc, "button", {
    className: "form-picker",
    text: globalLabel,
    attrs: {
      type: "button",
      "data-testid": "settings-global-ua",
    },
  });
  globalPickerBtn.disabled = state.settings === null || ctx.isReadOnly;
  globalPickerBtn.addEventListener("click", () => {
    void ctx
      .openOptionPicker(
        doc,
        "settings-global-ua",
        "グローバル User-Agent",
        buildUserAgentPickerOptions(uaSettings, false),
        uaSettings.globalPresetId,
      )
      .then((selected) => {
        if (selected === null || selected === uaSettings.globalPresetId) {
          return;
        }
        void ctx.savePatch(
          { userAgent: { globalPresetId: selected } },
          "User-Agent を変更しました",
        );
      });
  });

  const children: HTMLElement[] = [
    el(doc, "div", { className: "settings-section__head" }, [
      el(doc, "div", { className: "settings-section__title" }, [
        svgSpan(doc, ICONS.globe),
        el(doc, "span", { text: "User-Agent 設定" }),
      ]),
      touchButton(
        doc,
        tab.uaManagerExpanded ? `プリセット管理を閉じる` : `プリセット管理 (${totalCount})`,
        () => {
          tab.uaManagerExpanded = !tab.uaManagerExpanded;
          ctx.rerender();
        },
        {
          className: "btn btn--secondary btn--sm",
          attrs: { "data-action": "ua-manager-toggle" },
        },
      ),
    ]),
    el(doc, "div", { className: "form-field form-field--compact" }, [
      el(doc, "label", { text: "グローバル User-Agent" }),
      globalPickerBtn,
    ]),
  ];

  if (tab.uaManagerExpanded) {
    const presetList = el(doc, "div", {
      className: "ua-preset-list",
      attrs: { "data-testid": "ua-preset-list" },
    });

    for (const builtin of BUILTIN_USER_AGENT_PRESETS) {
      presetList.appendChild(
        el(
          doc,
          "div",
          {
            className: "ua-preset-row",
            attrs: { "data-testid": `ua-preset-row-${builtin.id}` },
          },
          [
            el(doc, "div", { className: "ua-preset-meta" }, [
              el(doc, "strong", {}, [
                el(doc, "span", { text: builtin.name }),
                el(doc, "span", { className: "ua-builtin-badge", text: "内蔵" }),
              ]),
              el(doc, "span", {
                className: "ua-preset-value",
                text: builtin.userAgent === "" ? "Chrome 標準 (偽装なし)" : builtin.userAgent,
              }),
            ]),
          ],
        ),
      );
    }

    for (const custom of uaSettings.customPresets) {
      if (tab.editingPresetId === custom.id) {
        presetList.appendChild(renderCustomPresetEditCard(doc, ctx, tab, uaSettings, custom));
        continue;
      }
      presetList.appendChild(
        el(
          doc,
          "div",
          {
            className: "ua-preset-row",
            attrs: { "data-testid": `ua-preset-row-${custom.id}` },
          },
          [
            el(doc, "div", { className: "ua-preset-meta" }, [
              el(doc, "strong", { text: custom.name }),
              el(doc, "span", { className: "ua-preset-value", text: custom.userAgent }),
            ]),
            el(doc, "div", { className: "fav-icon-actions" }, [
              svgIconButton(
                doc,
                "編集",
                ICONS.edit,
                () => {
                  tab.editingPresetId = custom.id;
                  tab.editingPresetName = custom.name;
                  tab.editingPresetUa = custom.userAgent;
                  tab.error = null;
                  ctx.rerender();
                },
                {
                  className: "btn fav-icon-btn",
                  disabled: ctx.isReadOnly,
                  attrs: { "data-action": "ua-preset-edit", "data-preset-id": custom.id },
                },
              ),
              svgIconButton(
                doc,
                "削除",
                ICONS.trash,
                () => {
                  void handleDeleteCustomPreset(ctx, tab, uaSettings, custom.id);
                },
                {
                  className: "btn fav-icon-btn fav-icon-btn--danger",
                  disabled: ctx.isReadOnly,
                  attrs: { "data-action": "ua-preset-delete", "data-preset-id": custom.id },
                },
              ),
            ]),
          ],
        ),
      );
    }

    const addNameInput = el(doc, "input", {
      className: "form-input form-input--compact",
      attrs: {
        type: "text",
        placeholder: "表示名 (例: iPad Safari)",
        "data-testid": "ua-preset-add-name",
      },
    });
    addNameInput.value = tab.newPresetNameDraft;
    addNameInput.disabled = ctx.isReadOnly;
    addNameInput.addEventListener("input", () => {
      tab.newPresetNameDraft = addNameInput.value;
    });

    const addUaInput = el(doc, "input", {
      className: "form-input form-input--compact",
      attrs: {
        type: "text",
        placeholder: "User-Agent 文字列",
        "data-testid": "ua-preset-add-value",
      },
    });
    addUaInput.value = tab.newPresetUaDraft;
    addUaInput.disabled = ctx.isReadOnly;
    addUaInput.addEventListener("input", () => {
      tab.newPresetUaDraft = addUaInput.value;
    });

    children.push(
      el(
        doc,
        "div",
        { className: "ua-manager-panel", attrs: { "data-testid": "ua-preset-manager" } },
        [
          presetList,
          el(doc, "div", { className: "ua-add-form" }, [
            addNameInput,
            addUaInput,
            touchButton(
              doc,
              "プリセット追加",
              () => {
                void handleAddCustomPreset(ctx, tab, uaSettings);
              },
              {
                className: "btn btn--primary btn--sm",
                disabled: state.settings === null || ctx.isReadOnly,
                attrs: { "data-action": "ua-preset-add" },
              },
            ),
          ]),
        ],
      ),
    );
  }

  return el(
    doc,
    "div",
    {
      className: "settings-section settings-section--compact",
      attrs: { "data-testid": "settings-user-agent-section" },
    },
    children,
  );
}
