import fs from "node:fs";
import os from "node:os";

export interface ProcStatCpuTotals {
  readonly total: number;
  readonly idle: number;
}

export interface SystemCpuSample {
  readonly cpuUsagePercent: number | null;
  readonly loadAvg1m: number;
  readonly cpuCores: number;
}

export interface SystemCpuProbePort {
  sample(): SystemCpuSample;
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

// Spec: docs/specs/08-observability.md#2.1 (AC-14)
export function parseProcStatCpuLine(content: string): ProcStatCpuTotals | null {
  const firstLine = content.split("\n", 1)[0]?.trim();
  if (!firstLine?.startsWith("cpu ")) {
    return null;
  }
  const fields = firstLine.slice(4).trim().split(/\s+/);
  if (fields.length < 4) {
    return null;
  }
  let total = 0;
  const nums: number[] = [];
  for (const field of fields) {
    const parsed = Number(field);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return null;
    }
    nums.push(parsed);
    total += parsed;
  }
  const idle = (nums[3] ?? 0) + (nums[4] ?? 0);
  if (total <= 0) {
    return null;
  }
  return { total, idle };
}

// Spec: docs/specs/08-observability.md#2.1 (AC-14)
export function computeCpuUsagePercent(
  prev: ProcStatCpuTotals | null,
  curr: ProcStatCpuTotals | null,
): number | null {
  if (prev === null || curr === null) {
    return null;
  }
  const totalDelta = curr.total - prev.total;
  const idleDelta = curr.idle - prev.idle;
  if (totalDelta <= 0 || idleDelta < 0 || idleDelta > totalDelta) {
    return null;
  }
  const busyRatio = (totalDelta - idleDelta) / totalDelta;
  return roundTo(Math.min(100, Math.max(0, busyRatio * 100)), 1);
}

// Spec: docs/specs/08-observability.md#2.1 (AC-14) — 常駐タイマー・外部コマンド不使用のオンデマンド CPU 計測
export class NodeSystemCpuProbe implements SystemCpuProbePort {
  private readonly cpuCores: number;
  private readonly isLinux: boolean;
  private prevTotals: ProcStatCpuTotals | null = null;

  constructor() {
    this.cpuCores = Math.max(1, os.cpus().length);
    this.isLinux = process.platform === "linux";
  }

  sample(): SystemCpuSample {
    const loadAvg1m = roundTo(Math.max(0, os.loadavg()[0] ?? 0), 2);
    if (!this.isLinux) {
      return { cpuUsagePercent: null, loadAvg1m, cpuCores: this.cpuCores };
    }
    let current: ProcStatCpuTotals | null = null;
    try {
      const content = fs.readFileSync("/proc/stat", "utf8");
      current = parseProcStatCpuLine(content);
    } catch {
      return { cpuUsagePercent: null, loadAvg1m, cpuCores: this.cpuCores };
    }
    const cpuUsagePercent = computeCpuUsagePercent(this.prevTotals, current);
    if (current !== null) {
      this.prevTotals = current;
    }
    return { cpuUsagePercent, loadAvg1m, cpuCores: this.cpuCores };
  }
}
