import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(currentDir, "../..");
const installScriptPath = path.join(rootDir, "scripts/install.sh");
const installScriptSource = fs.readFileSync(installScriptPath, "utf8");
const CF_TURN_HOST = ["rtc", "live", "cloudflare", "com"].join(".");

function runInstallShFunction(
  scriptBody: string,
  options?: { cwd?: string; input?: string },
): { status: number | null; stdout: string; stderr: string } {
  const sourceWithoutMain = installScriptSource.replace(/^main "\$@"\s*$/m, "");
  const wrapped = `${sourceWithoutMain}\n${scriptBody}`;
  const res = spawnSync("bash", ["-c", wrapped], {
    cwd: options?.cwd,
    input: options?.input,
    encoding: "utf8",
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

describe("仕様 09 scripts/install.sh URL・トークン検証と .env 安全生成", () => {
  it("has executable permission bit and passes bash -n", () => {
    const stat = fs.statSync(installScriptPath);
    expect(stat.mode & 0o111).toBeGreaterThan(0);

    const syntax = spawnSync("bash", ["-n", installScriptPath], { encoding: "utf8" });
    expect(syntax.status, syntax.stderr).toBe(0);
  });

  it("encodes TURN Key ID with RFC3986 and rejects malformed URLs/authorities and control chars", () => {
    expect(runInstallShFunction('normalize_turn_api_url "abc%def"').stdout.trim()).toBe(
      `https://${CF_TURN_HOST}/v1/turn/keys/abc%25def/credentials/generate-ice-servers`,
    );
    expect(runInstallShFunction('normalize_turn_api_url "a@b&c"').stdout.trim()).toBe(
      `https://${CF_TURN_HOST}/v1/turn/keys/a%40b%26c/credentials/generate-ice-servers`,
    );
    expect(
      runInstallShFunction(
        `normalize_turn_api_url "https://${CF_TURN_HOST}/v1/turn/keys/k1/credentials/generate-ice-servers"`,
      ).stdout.trim(),
    ).toBe(`https://${CF_TURN_HOST}/v1/turn/keys/k1/credentials/generate-ice-servers`);

    for (const bad of [
      `http://${CF_TURN_HOST}/v1/turn`,
      "https://[bad",
      "https://host?q=1",
      "https://host:99999/path",
      "bad/key",
      "bad\\key",
      "bad?key",
      "bad#key",
      "bad key",
      "bad\rkey",
      "bad\nkey",
      "bad\x7fkey",
    ]) {
      const check = spawnSync(
        "bash",
        [
          "-c",
          `${installScriptSource.replace(/^main "\$@"\s*$/m, "")}\nnormalize_turn_api_url "$1"`,
          "--",
          bad,
        ],
        { encoding: "utf8" },
      );
      expect(check.status, `should reject TURN input: ${JSON.stringify(bad)}`).not.toBe(0);
    }

    expect(
      runInstallShFunction('normalize_signaling_url "https://relay.example.com"').stdout.trim(),
    ).toBe("wss://relay.example.com/_relay/connect");
    for (const badSignal of [
      "https://foo.workers.dev?a=1",
      "https://[bad",
      'https://foo"bar',
      "ftp://relay.example.com",
      "https://host:70000",
    ]) {
      const check = spawnSync(
        "bash",
        [
          "-c",
          `${installScriptSource.replace(/^main "\$@"\s*$/m, "")}\nnormalize_signaling_url "$1"`,
          "--",
          badSignal,
        ],
        { encoding: "utf8" },
      );
      expect(check.status, `should reject signaling URL: ${JSON.stringify(badSignal)}`).not.toBe(0);
    }
  });

  it("quotes .env values safely for Docker Compose dollar interpolation", () => {
    expect(runInstallShFunction('format_env_value ""').stdout).toBe("");
    expect(runInstallShFunction('format_env_value "plain-value"').stdout).toBe("plain-value");
    expect(runInstallShFunction("format_env_value 'abc$FOO'").stdout).toBe("'abc$FOO'");
    const both = spawnSync(
      "bash",
      [
        "-c",
        `${installScriptSource.replace(/^main "\$@"\s*$/m, "")}\nformat_env_value "$1"`,
        "--",
        `a'b"c\\d$FOO`,
      ],
      { encoding: "utf8" },
    );
    expect(both.status).toBe(0);
    expect(both.stdout).toBe(`"a'b\\"c\\\\d\\$FOO"`);
  });

  it("writes .env with 0600 atomically (even when overwriting 0644) for WS and WebRTC+TURN modes", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tesroid-install-sh-"));
    try {
      const envPath = path.join(tmpDir, ".env");
      fs.writeFileSync(envPath, "OLD=value\n", { mode: 0o644 });
      fs.chmodSync(envPath, 0o644);

      const wsRes = runInstallShFunction(
        `
        prompt_inputs
        write_env_file "cpu"
        `,
        { cwd: tmpDir },
      );
      expect(wsRes.status, wsRes.stderr).toBe(0);
      const wsEnv = fs.readFileSync(envPath, "utf8");
      const wsMode = fs.statSync(envPath).mode & 0o777;
      expect(wsMode).toBe(0o600);
      expect(wsEnv).toContain("TRANSPORT_MODE=ws\n");
      expect(wsEnv).toContain("WEBRTC_SIGNALING_URL=\n");
      expect(wsEnv).toContain("WEBRTC_TURN_API_URL=\n");
      expect(wsEnv).toContain("WEBRTC_TURN_API_TOKEN=\n");
      expect(wsEnv).toContain("WEBRTC_TURN_TTL_SECONDS=3600\n");

      const turnRes = runInstallShFunction(
        `
        TESROID_PORT=9001
        TZ=Asia/Tokyo
        LOCALE=ja-JP
        TRANSPORT_MODE=webrtc
        WEBRTC_SIGNALING_URL="$(normalize_signaling_url "https://relay.example.com")"
        WEBRTC_RELAY_TOKEN='0123456789abcdef$SEC'
        WEBRTC_ICE_SERVERS='[{"urls":"stun:stun.l.google.com:19302"}]'
        WEBRTC_TURN_API_URL="$(normalize_turn_api_url "key%123")"
        WEBRTC_TURN_API_TOKEN='turn'"'"'tok"\\$BAR'
        WEBRTC_TURN_TTL_SECONDS=3600
        write_env_file "vaapi"
        `,
        { cwd: tmpDir },
      );
      expect(turnRes.status, turnRes.stderr).toBe(0);
      const turnEnv = fs.readFileSync(envPath, "utf8");
      expect(fs.statSync(envPath).mode & 0o777).toBe(0o600);
      expect(turnEnv.charCodeAt(0)).not.toBe(0xfeff);
      expect(turnEnv).not.toContain("\r\n");
      expect(turnEnv).toContain("COMPOSE_PROFILES=vaapi\n");
      expect(turnEnv).toContain("TRANSPORT_MODE=webrtc\n");
      expect(turnEnv).toContain("WEBRTC_RELAY_TOKEN='0123456789abcdef$SEC'\n");
      expect(turnEnv).toContain(
        `WEBRTC_TURN_API_URL=https://${CF_TURN_HOST}/v1/turn/keys/key%25123/credentials/generate-ice-servers\n`,
      );
      expect(turnEnv).toContain(`WEBRTC_TURN_API_TOKEN="turn'tok\\"\\\\\\$BAR"\n`);
      expect(fs.readdirSync(tmpDir)).toEqual([".env"]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
