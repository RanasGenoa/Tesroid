// setup / settings の REST API ハンドラ（app 配線層）。docs/domain/streaming.md §1 の境界に従い
// ドメイン状態判断は持たない。live-apply 失敗の永続化rollback分離は仕様 01 §2.3 の契約どおり本ハンドラが維持する。
import {
  encodeServerControlFrame,
  expandSetupStreamSettings,
  type PublicAppSettings,
  type SettingsUpdateInput,
  type SetupRequestInput,
  toPublicSettings,
  validateSettingsUpdate,
  validateSetupRequest,
} from "@tesroid/shared";
import type { AuthServicePort, DeviceAuthPort } from "../domains/auth/ports.js";
import type { BrowserControlPort } from "../domains/browser/ports.js";
import type { EncoderControlPort } from "../domains/encoder/ports.js";
import type { PowerControllerPort } from "../domains/power/ports.js";
import type { SessionServicePort } from "../domains/session/ports.js";
import { SettingsDomainError } from "../domains/settings/errors.js";
import type { SettingsRepository } from "../domains/settings/ports.js";
import type { StreamingControlPort } from "../domains/streaming/ports.js";

export interface SettingsHandlersDeps {
  readonly settings: SettingsRepository;
  readonly auth: AuthServicePort;
  readonly deviceAuth?: DeviceAuthPort;
  readonly session: SessionServicePort;
  readonly streaming: StreamingControlPort;
  readonly power: PowerControllerPort;
  readonly browser: BrowserControlPort;
  readonly encoder: EncoderControlPort;
  readonly allowFileUrl?: boolean;
  /** maxSize 変更時の即時再アライン（ResizeController へ委譲、裁定 4）。寸法再構成を実行した場合 true。 */
  realignToMaxSize(maxSize: number): Promise<boolean>;
}

export class SettingsHandlers {
  constructor(private readonly deps: SettingsHandlersDeps) {}

  // Spec: docs/specs/01-auth-security.md#2.3
  async completeSetup(input: SetupRequestInput): Promise<PublicAppSettings> {
    if (this.deps.settings.getCurrent().isSetupCompleted) {
      throw new SettingsDomainError(
        "SETUP_ALREADY_COMPLETED",
        "Initial setup is already completed",
        403,
      );
    }

    const backend = this.deps.encoder.getActiveBackend();
    const validation = validateSetupRequest(input, backend);
    if (!validation.ok) {
      throw new SettingsDomainError("INVALID_SETUP_INPUT", validation.message, 400);
    }

    const pinHash = await this.deps.auth.hashPin(validation.value.pin);
    const streamPatch = expandSetupStreamSettings(validation.value, backend);

    const saved = await this.deps.settings.completeSetup({
      pinHash,
      timezone: validation.value.timezone,
      streamPatch,
    });
    await this.deps.auth.resetLockout();

    // Isolate live-apply failures so persisted setup completion still returns HTTP 200.
    try {
      await this.deps.browser.setDisplayScale(saved.stream.displayScale);
    } catch {
      // Isolated per Spec 01 §2.3.
    }
    try {
      await this.deps.encoder.applySettingsUpdate({
        videoChanged: true,
        audioChanged: true,
        dimensionsChanged: true,
      });
    } catch {
      // Isolated per Spec 01 §2.3.
    }

    return toPublicSettings(saved);
  }

  // Spec: docs/specs/01-auth-security.md#2.1
  async updateSettings(patch: SettingsUpdateInput): Promise<PublicAppSettings> {
    const prev = this.deps.settings.getCurrent();
    const backend = this.deps.encoder.getActiveBackend();
    const validation = validateSettingsUpdate(patch, backend, {
      allowFileUrl: this.deps.allowFileUrl === true,
    });
    if (!validation.ok) {
      if (validation.code === "DUPLICATE_FAVORITE_URL") {
        throw new SettingsDomainError("DUPLICATE_FAVORITE_URL", validation.message, 400);
      }
      if (
        validation.code === "INVALID_FAVORITE" ||
        validation.code === "FAVORITES_LIMIT_EXCEEDED" ||
        validation.code === "INVALID_URL_SCHEME"
      ) {
        throw new SettingsDomainError("INVALID_FAVORITE", validation.message, 400);
      }
      throw new SettingsDomainError("INVALID_SETTINGS_UPDATE", validation.message, 400);
    }

    const pinHash =
      validation.value.pin !== undefined
        ? await this.deps.auth.hashPin(validation.value.pin)
        : undefined;
    const saved = await this.deps.settings.updateSettings(validation.value, {
      backend,
      pinHash,
    });

    if (pinHash !== undefined) {
      await this.deps.auth.resetLockout();
      this.deps.auth.revokeAllTokens();
      await this.deps.deviceAuth?.revokeAllDeviceTrust();
      const revokedIds = this.deps.session.revokeAllSessionsForReauth(
        "PIN changed; re-authentication required",
      );
      for (const id of revokedIds) {
        this.deps.streaming.handleSocketRemoved(id);
      }
      this.deps.power.onPrimaryDisconnected();
    }

    if (saved.stream.displayScale !== prev.stream.displayScale) {
      try {
        await this.deps.browser.setDisplayScale(saved.stream.displayScale);
      } catch {
        // Live browser zoom failure must not roll back persisted settings.
      }
    }

    const userAgentOrFavoritesChanged =
      JSON.stringify(saved.userAgent) !== JSON.stringify(prev.userAgent) ||
      JSON.stringify(saved.favorites) !== JSON.stringify(prev.favorites);
    if (userAgentOrFavoritesChanged) {
      try {
        await this.deps.browser.applyUserAgentSettings();
      } catch {
        // Live User-Agent apply failure must not roll back persisted settings.
      }
    }

    const maxSizeChanged = saved.stream.maxSize !== prev.stream.maxSize;
    const profileScaleChanged =
      saved.stream.clientProfile.active !== prev.stream.clientProfile.active ||
      saved.stream.clientProfile.custom.scale !== prev.stream.clientProfile.custom.scale;
    const videoParamsChanged =
      saved.stream.fps !== prev.stream.fps ||
      saved.stream.videoBitrate !== prev.stream.videoBitrate ||
      saved.stream.preset !== prev.stream.preset ||
      saved.stream.x264Preset !== prev.stream.x264Preset ||
      saved.stream.vaapi.compressionLevel !== prev.stream.vaapi.compressionLevel ||
      saved.stream.vaapi.lowPower !== prev.stream.vaapi.lowPower ||
      saved.stream.vaapi.gpuColorConvert !== prev.stream.vaapi.gpuColorConvert;
    const audioChanged = saved.stream.audioBitrate !== prev.stream.audioBitrate;

    let realignApplied = false;
    if (maxSizeChanged) {
      try {
        realignApplied = await this.deps.realignToMaxSize(saved.stream.maxSize);
      } catch {
        // Live browser/encoder reconfiguration failure must not roll back persisted settings.
      }
    }

    const needVideoApply = !realignApplied && (videoParamsChanged || profileScaleChanged);
    if (needVideoApply || audioChanged) {
      try {
        await this.deps.encoder.applySettingsUpdate({
          videoChanged: needVideoApply,
          audioChanged,
          dimensionsChanged: !realignApplied && profileScaleChanged,
        });
      } catch {
        // Live encoder reconfiguration failure must not roll back persisted settings.
      }
    }

    const publicSettings = toPublicSettings(saved);
    const sessions = this.deps.session.getAllSessions();
    if (sessions.length > 0) {
      const frame = encodeServerControlFrame({
        type: "SETTINGS_UPDATED",
        settings: publicSettings,
      });
      for (const client of sessions) {
        try {
          client.transport.sendBinary(frame);
        } catch {
          // Live broadcast failure on a single socket must not roll back persisted settings.
        }
      }
    }

    return publicSettings;
  }
}
