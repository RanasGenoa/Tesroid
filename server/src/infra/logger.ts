// 構造化遷移ログ Port（docs/specs/08-observability.md#2.3、AC-06）。
// 機密（PIN・トークン・セッション ID・IP）は呼び出し側が fields に渡さないことを仕様で強制する。
export type ServerLogEvent =
  | "power_transition"
  | "streaming_transition"
  | "catchup_lifecycle"
  | "ws_auth_lifecycle"
  | "ws_close"
  | "ws_handler_error"
  | "system_reset_lifecycle"
  | "auth_lockout_startup_blocked"
  | "auth_rate_limited"
  | "device_pairing_lifecycle"
  | "device_trust_lifecycle"
  | "webrtc_relay_lifecycle"
  | "webrtc_ice_lifecycle"
  | "webrtc_turn_fetch_failed";

export type ServerLogFields = Readonly<Record<string, string | number | boolean | null>>;

export interface StructuredLogger {
  info(event: ServerLogEvent, fields: ServerLogFields): void;
  close?(): Promise<void>;
}

// Spec: docs/specs/08-observability.md#2.3
export class NodeStructuredLogger implements StructuredLogger {
  info(event: ServerLogEvent, fields: ServerLogFields): void {
    process.stdout.write(`${JSON.stringify({ event, at: new Date().toISOString(), ...fields })}\n`);
  }
}

export class NoopStructuredLogger implements StructuredLogger {
  info(_event: ServerLogEvent, _fields: ServerLogFields): void {}
}
