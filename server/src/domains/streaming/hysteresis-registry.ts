// 接続単位 LIVE ヒステリシスの Map と settings ビットレート購読の唯一所有（裁定 6）。
// 購読解除は dispose からの固定順序 fan-out でのみ行う。
import type { SessionConnectionId } from "../session/ports.js";
import type { SettingsRepository } from "../settings/ports.js";
import { SocketLiveHysteresis } from "./live-hysteresis.js";

export class HysteresisRegistry {
  private readonly entries = new Map<SessionConnectionId, SocketLiveHysteresis>();
  private readonly unsubscribeSettings: () => void;

  constructor(private readonly settings: SettingsRepository) {
    this.unsubscribeSettings = settings.subscribe((updated) => {
      for (const hysteresis of this.entries.values()) {
        hysteresis.updateBitrate(updated.stream.videoBitrate);
      }
    });
  }

  getOrCreate(sessionId: SessionConnectionId): SocketLiveHysteresis {
    let instance = this.entries.get(sessionId);
    if (instance === undefined) {
      instance = new SocketLiveHysteresis(this.settings.getCurrent().stream.videoBitrate);
      this.entries.set(sessionId, instance);
    }
    return instance;
  }

  resetAll(): void {
    for (const hysteresis of this.entries.values()) {
      hysteresis.reset();
    }
  }

  remove(sessionId: SessionConnectionId): void {
    this.entries.delete(sessionId);
  }

  dispose(): void {
    this.unsubscribeSettings();
    this.entries.clear();
  }
}
