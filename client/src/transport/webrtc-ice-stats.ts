import { classifyWebRtcIcePath, normalizeWebRtcIceCandidateType } from "@tesroid/shared";
import type { WebRtcIcePath } from "./ports.js";

export interface BrowserRtcStatsReportLike {
  forEach(callback: (value: unknown, key: string) => void): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

// Spec: docs/specs/07-ui-hud-settings.md#2.4 (AC-32)
export function classifyWebRtcIcePathFromStats(report: BrowserRtcStatsReportLike): WebRtcIcePath {
  const byId = new Map<string, Record<string, unknown>>();
  const candidatePairs: Record<string, unknown>[] = [];
  let selectedPairId: string | null = null;

  report.forEach((value, key) => {
    if (!isRecord(value)) {
      return;
    }
    byId.set(key, value);
    const id = readNonEmptyString(value.id);
    if (id !== null) {
      byId.set(id, value);
    }
    if (value.type === "transport" && selectedPairId === null) {
      selectedPairId = readNonEmptyString(value.selectedCandidatePairId);
    } else if (value.type === "candidate-pair") {
      candidatePairs.push(value);
    }
  });

  // WebKit/Safari 旧実装では transport.selectedCandidatePairId が欠落する場合があるためフォールバックする。
  const activePair =
    (selectedPairId !== null ? byId.get(selectedPairId) : undefined) ??
    candidatePairs.find((pair) => pair.selected === true) ??
    candidatePairs.find((pair) => pair.nominated === true && pair.state === "succeeded");

  if (activePair === undefined) {
    return "unknown";
  }

  const localId = readNonEmptyString(activePair.localCandidateId);
  const remoteId = readNonEmptyString(activePair.remoteCandidateId);
  const localType = normalizeWebRtcIceCandidateType(
    localId !== null ? byId.get(localId)?.candidateType : undefined,
  );
  const remoteType = normalizeWebRtcIceCandidateType(
    remoteId !== null ? byId.get(remoteId)?.candidateType : undefined,
  );

  return classifyWebRtcIcePath(localType, remoteType);
}
