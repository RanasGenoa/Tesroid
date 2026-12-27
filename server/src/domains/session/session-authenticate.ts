import {
  encodeServerControlFrame,
  evaluateSessionContinuation,
  isValidPin,
  type SessionRole,
  WS_CLOSE_CODE,
} from "@tesroid/shared";
import type {
  ClientSessionRecord,
  SessionAuthOutcome,
  SessionConnectionId,
  SessionTransportPort,
} from "./ports.js";
import type { SessionAuthKernel } from "./session-auth-kernel.js";

function finalizePrimarySession(
  k: SessionAuthKernel,
  transport: SessionTransportPort,
  initialToken: string,
): SessionAuthOutcome {
  let token = initialToken;
  // 継続判定はリロード猶予キャンセル前のセッション状態から行う（仕様 02 §2.2）。
  const continuationDecision = evaluateSessionContinuation({
    hasConnectedPrimaryAuthority: k.deps.registry.getPrimaryAuthority() !== null,
    isReloadGraceActive: k.deps.registry.isReloadGraceActive(),
    sessionContinuationTokenHeld: k.activePrimaryToken() !== null,
  });

  k.deps.registry.cancelReloadGrace();
  const pendingToken = k.pendingGracePrimaryToken();
  if (pendingToken !== null) {
    k.revokeAndForgetToken(pendingToken);
    k.setPendingGracePrimaryToken(null);
  }

  let displacedSessionId: SessionConnectionId | undefined;
  let demotedActingPrimaryId: SessionConnectionId | undefined;
  let requiresDualEncoderReset = false;

  const authority = k.deps.registry.getPrimaryAuthority();
  if (authority !== null) {
    if (authority.role === "PRIMARY") {
      displacedSessionId = authority.id;
      // Remove from registry before closing so async socket close does not trigger disconnect promotion.
      k.deps.registry.remove(authority.id);
      k.revokeAndForgetToken(authority.token);
      authority.transport.sendBinary(
        encodeServerControlFrame({
          type: "SESSION_CONFLICT",
          reason: "Replaced by new primary login",
        }),
      );
      authority.transport.close(WS_CLOSE_CODE.SESSION_CONFLICT, "Replaced by new primary login");
    } else if (authority.role === "ACTING_PRIMARY") {
      demotedActingPrimaryId = authority.id;
      requiresDualEncoderReset = true;
      k.deps.registry.updateRole(authority.id, "SECONDARY_STREAMING");
      k.setTokenLastRole(authority.token, "SECONDARY_STREAMING");
    }
  }

  let sessionContinued = false;
  const activeToken = k.activePrimaryToken();
  if (continuationDecision === "CONTINUE" && activeToken !== null) {
    // 発行済みトークンをそのまま新接続へ引き継ぎ、この認証で新規発行されたトークンは破棄する（仕様 02 §2.2）。
    k.deps.auth.revokeToken(token);
    token = activeToken;
    sessionContinued = true;
  } else if (activeToken !== null && activeToken !== token) {
    k.revokeAndForgetToken(activeToken);
  }

  const session: ClientSessionRecord = {
    id: transport.id,
    token,
    role: "PRIMARY",
    transport,
    connectedAtMs: k.deps.clock.nowMs(),
  };
  k.deps.registry.register(session);
  k.setActivePrimaryToken(token);
  k.setTokenLastRole(token, "PRIMARY");
  if (!sessionContinued) {
    k.deps.registry.clearPrimaryFeedback();
  }

  return {
    ok: true,
    session,
    displacedSessionId,
    demotedActingPrimaryId,
    requiresDualEncoderReset,
    sessionContinued,
  };
}

function verifyDeviceTrustGate(
  k: SessionAuthKernel,
  transport: SessionTransportPort,
):
  | { readonly ok: true; readonly deviceId: string }
  | { readonly ok: false; readonly outcome: SessionAuthOutcome } {
  if (!k.deps.settings.getCurrent().isSetupCompleted) {
    return {
      ok: false,
      outcome: {
        ok: false,
        closeCode: WS_CLOSE_CODE.POLICY_VIOLATION,
        reason: "NOT_SETUP",
        remainingAttempts: null,
      },
    };
  }
  if (k.deps.auth.getLockoutStatus().isLocked) {
    return {
      ok: false,
      outcome: {
        ok: false,
        closeCode: WS_CLOSE_CODE.POLICY_VIOLATION,
        reason: "LOCKED",
        remainingAttempts: 0,
      },
    };
  }
  const deviceId = transport.deviceId ?? null;
  const trustToken = transport.trustToken ?? null;
  if (
    deviceId === null ||
    trustToken === null ||
    k.deps.deviceAuth?.verifyDeviceTrust(deviceId, trustToken) !== true
  ) {
    return {
      ok: false,
      outcome: {
        ok: false,
        closeCode: WS_CLOSE_CODE.POLICY_VIOLATION,
        reason: "DEVICE_NOT_TRUSTED",
        remainingAttempts: null,
      },
    };
  }
  return { ok: true, deviceId };
}

function finalizeSecondarySession(
  k: SessionAuthKernel,
  transport: SessionTransportPort,
  token: string,
): SessionAuthOutcome {
  const authority = k.deps.registry.getPrimaryAuthority();
  if (authority?.role === "ACTING_PRIMARY") {
    k.deps.auth.revokeToken(token);
    transport.sendBinary(
      encodeServerControlFrame({
        type: "SESSION_CONFLICT",
        reason: "Acting primary is currently active",
      }),
    );
    transport.close(WS_CLOSE_CODE.SESSION_CONFLICT, "Acting primary is currently active");
    return {
      ok: false,
      closeCode: WS_CLOSE_CODE.SESSION_CONFLICT,
      reason: "ACTING_PRIMARY_ACTIVE",
    };
  }

  const role: SessionRole =
    authority?.role === "PRIMARY" ? "SECONDARY_STREAMING" : "SECONDARY_STANDBY";
  const session: ClientSessionRecord = {
    id: transport.id,
    token,
    role,
    transport,
    connectedAtMs: k.deps.clock.nowMs(),
  };
  k.deps.registry.register(session);
  k.setTokenLastRole(token, role);

  return {
    ok: true,
    session,
    requiresDualEncoderReset: false,
  };
}

// Spec: docs/specs/01-auth-security.md#2.5 (AC-26, AC-27)
export async function authenticatePrimaryDevice(
  k: SessionAuthKernel,
  transport: SessionTransportPort,
): Promise<SessionAuthOutcome> {
  const gate = verifyDeviceTrustGate(k, transport);
  if (!gate.ok) {
    return gate.outcome;
  }
  const token = k.deps.auth.issueToken("PRIMARY", gate.deviceId).token;
  return finalizePrimarySession(k, transport, token);
}

// Spec: docs/specs/01-auth-security.md#2.5 (AC-32)
export async function authenticateSecondaryDevice(
  k: SessionAuthKernel,
  transport: SessionTransportPort,
): Promise<SessionAuthOutcome> {
  const gate = verifyDeviceTrustGate(k, transport);
  if (!gate.ok) {
    return gate.outcome;
  }
  const token = k.deps.auth.issueToken("SECONDARY_STREAMING", gate.deviceId).token;
  return finalizeSecondarySession(k, transport, token);
}

// Spec: docs/specs/02-session-multidisplay.md#2.2
export async function authenticatePrimaryPin(
  k: SessionAuthKernel,
  transport: SessionTransportPort,
  pin: string,
): Promise<SessionAuthOutcome> {
  let token: string;
  const currentSettings = k.deps.settings.getCurrent();
  if (!currentSettings.isSetupCompleted) {
    const lockoutStatus = k.deps.auth.getLockoutStatus();
    if (lockoutStatus.isLocked) {
      return {
        ok: false,
        closeCode: WS_CLOSE_CODE.POLICY_VIOLATION,
        reason: "LOCKED",
        remainingAttempts: 0,
      };
    }
    if (!isValidPin(pin)) {
      return {
        ok: false,
        closeCode: WS_CLOSE_CODE.POLICY_VIOLATION,
        reason: "INVALID_PIN",
        remainingAttempts: lockoutStatus.remainingAttempts,
      };
    }
    const pinHash = await k.deps.auth.hashPin(pin);
    await k.deps.settings.completeSetup({
      pinHash,
      timezone: currentSettings.timezone,
    });
    await k.deps.auth.resetLockout();
    token = k.deps.auth.issueToken("PRIMARY", transport.deviceId ?? null).token;
  } else {
    const result = await k.deps.auth.verifyPin(pin, "PRIMARY", transport.deviceId ?? null);
    if (!result.ok) {
      return {
        ok: false,
        closeCode: WS_CLOSE_CODE.POLICY_VIOLATION,
        reason: result.reason,
        remainingAttempts: result.remainingAttempts,
      };
    }
    token = result.token;
  }

  return finalizePrimarySession(k, transport, token);
}

// Spec: docs/specs/02-session-multidisplay.md#2.2
export async function authenticateSecondaryPin(
  k: SessionAuthKernel,
  transport: SessionTransportPort,
  pin: string,
): Promise<SessionAuthOutcome> {
  const result = await k.deps.auth.verifyPin(
    pin,
    "SECONDARY_STREAMING",
    transport.deviceId ?? null,
  );
  if (!result.ok) {
    return {
      ok: false,
      closeCode: WS_CLOSE_CODE.POLICY_VIOLATION,
      reason: result.reason,
      remainingAttempts: result.remainingAttempts,
    };
  }

  return finalizeSecondarySession(k, transport, result.token);
}

// Spec: docs/specs/02-session-multidisplay.md#2.2
export async function authenticateToken(
  k: SessionAuthKernel,
  transport: SessionTransportPort,
  token: string,
  pipelineRunning: boolean,
): Promise<SessionAuthOutcome> {
  const tokenRecord = k.deps.auth.verifyToken(token);
  if (tokenRecord === null) {
    return {
      ok: false,
      closeCode: WS_CLOSE_CODE.POLICY_VIOLATION,
      reason: "INVALID_TOKEN",
      remainingAttempts: null,
    };
  }

  const sameTokenSessions = k.deps.registry.findByToken(token);
  if (sameTokenSessions.length > 0) {
    const inheritedRole = sameTokenSessions[0]?.role ?? tokenRecord.role;
    for (const oldSession of sameTokenSessions) {
      k.deps.registry.remove(oldSession.id);
      oldSession.transport.close(
        WS_CLOSE_CODE.SESSION_SUPERSEDED,
        "Replaced by reconnection with same token",
      );
    }
    if (inheritedRole === "PRIMARY") {
      k.deps.registry.cancelReloadGrace();
      if (k.pendingGracePrimaryToken() === token) {
        k.setPendingGracePrimaryToken(null);
      }
      k.setActivePrimaryToken(token);
    }
    const session: ClientSessionRecord = {
      id: transport.id,
      token,
      role: inheritedRole,
      transport,
      connectedAtMs: k.deps.clock.nowMs(),
    };
    k.deps.registry.register(session);
    k.setTokenLastRole(token, inheritedRole);
    // 同一トークン置換（4000）は他セッション競合（4009）と異なり継続引き継ぎであり、resume supply を抑制しない（仕様 02 AC-11）。
    return {
      ok: true,
      session,
      requiresDualEncoderReset: false,
      sessionContinued: inheritedRole === "PRIMARY",
    };
  }

  const authority = k.deps.registry.getPrimaryAuthority();
  if (tokenRecord.role === "PRIMARY") {
    const hasDifferentAuthority = authority !== null && authority.token !== token;
    const graceToken = k.pendingGracePrimaryToken();
    const activeToken = k.activePrimaryToken();
    const hasDifferentGraceToken =
      k.deps.registry.isReloadGraceActive() && graceToken !== null && graceToken !== token;
    const hasDifferentActiveSessionWithSecondaries =
      activeToken !== null &&
      activeToken !== token &&
      k.deps.registry.getStreamingSecondaries().length > 0;

    if (
      hasDifferentAuthority ||
      hasDifferentGraceToken ||
      hasDifferentActiveSessionWithSecondaries
    ) {
      transport.sendBinary(
        encodeServerControlFrame({
          type: "SESSION_CONFLICT",
          reason: "Another primary session is active",
        }),
      );
      transport.close(WS_CLOSE_CODE.SESSION_CONFLICT, "Another primary session is active");
      return {
        ok: false,
        closeCode: WS_CLOSE_CODE.SESSION_CONFLICT,
        reason: "SESSION_CONFLICT",
      };
    }

    if (k.deps.registry.isReloadGraceActive() && k.pendingGracePrimaryToken() === token) {
      k.deps.registry.cancelReloadGrace();
      k.setPendingGracePrimaryToken(null);
    }

    const session: ClientSessionRecord = {
      id: transport.id,
      token,
      role: "PRIMARY",
      transport,
      connectedAtMs: k.deps.clock.nowMs(),
    };
    k.deps.registry.register(session);
    k.setActivePrimaryToken(token);
    k.setTokenLastRole(token, "PRIMARY");
    return {
      ok: true,
      session,
      requiresDualEncoderReset: false,
    };
  }

  const lastRole = k.lastRole(token);
  let role: SessionRole;
  if (authority?.role === "PRIMARY") {
    role = "SECONDARY_STREAMING";
  } else if (authority?.role === "ACTING_PRIMARY") {
    if (lastRole === "SECONDARY_STREAMING" && pipelineRunning) {
      role = "SECONDARY_STREAMING";
    } else {
      transport.sendBinary(
        encodeServerControlFrame({
          type: "SESSION_CONFLICT",
          reason: "Acting primary is currently active",
        }),
      );
      transport.close(WS_CLOSE_CODE.SESSION_CONFLICT, "Acting primary is currently active");
      return {
        ok: false,
        closeCode: WS_CLOSE_CODE.SESSION_CONFLICT,
        reason: "ACTING_PRIMARY_ACTIVE",
      };
    }
  } else if (lastRole === "ACTING_PRIMARY" && pipelineRunning) {
    role = "ACTING_PRIMARY";
  } else if (lastRole === "SECONDARY_STANDBY" || !pipelineRunning) {
    role = "SECONDARY_STANDBY";
  } else {
    role = "SECONDARY_STREAMING";
  }

  const session: ClientSessionRecord = {
    id: transport.id,
    token,
    role,
    transport,
    connectedAtMs: k.deps.clock.nowMs(),
  };
  k.deps.registry.register(session);
  k.setTokenLastRole(token, role);

  return {
    ok: true,
    session,
    requiresDualEncoderReset: false,
  };
}
