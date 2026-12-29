import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

interface RelaySetupModule {
  DEFAULT_ICE_SERVERS_JSON: string;
  buildSignalingUrl(workerHttpUrl: string): string;
  buildSpawnInvocation(
    command: string,
    args: string[],
    platform?: string,
    comSpec?: string,
  ): { file: string; args: string[]; windowsVerbatimArguments: boolean };
  buildSpawnStdio(options?: {
    stdinText?: string | null;
    silent?: boolean;
  }): [string, string, string];
  checkNodeVersion(versionString?: string): { major: number; ok: boolean };
  extractWorkerUrl(deployOutput: string): string | null;
  extractWorkerUrlFromWranglerOutput(ndjsonContent: string): string | null;
  formatComposeYamlSnippet(params: {
    signalingUrl: string;
    relayToken: string;
    iceServersJson?: string;
  }): string;
  formatEnvSnippet(params: {
    signalingUrl: string;
    relayToken: string;
    iceServersJson?: string;
  }): string;
  generateRelayToken(): string;
  resolveWorkerUrlInput(rawInput: string): string | null;
}

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const setupModuleUrl = pathToFileURL(
  path.resolve(currentDir, "../../deploy/relay-worker/setup.mjs"),
).href;

const SAMPLE_HOST = ["tesroid-relay", "example-sub", "workers", "dev"].join(".");
const SAMPLE_HTTPS_URL = `https://${SAMPLE_HOST}`;
const SAMPLE_WSS_URL = `wss://${SAMPLE_HOST}/_relay/connect`;

describe("deploy/relay-worker/setup.mjs helpers", () => {
  it("extracts workers.dev URL from wrangler deploy output including ANSI color codes", async () => {
    const mod = (await import(setupModuleUrl)) as RelaySetupModule;
    const sample = [
      "Uploaded tesroid-relay (1.12 sec)",
      "Deployed tesroid-relay triggers (0.42 sec)",
      `  \u001b[32m${SAMPLE_HTTPS_URL}\u001b[0m`,
      "Current Version ID: 00000000-0000-0000-0000-000000000000",
    ].join("\n");

    expect(mod.extractWorkerUrl(sample)).toBe(SAMPLE_HTTPS_URL);
  });

  it("returns null when deploy output does not contain a workers.dev URL", async () => {
    const mod = (await import(setupModuleUrl)) as RelaySetupModule;
    expect(mod.extractWorkerUrl("Deployed successfully without url")).toBeNull();
  });

  it("converts Worker HTTPS URL into WSS relay signaling URL", async () => {
    const mod = (await import(setupModuleUrl)) as RelaySetupModule;
    expect(mod.buildSignalingUrl(`${SAMPLE_HTTPS_URL}/`)).toBe(SAMPLE_WSS_URL);
    expect(() => mod.buildSignalingUrl("not-a-url")).toThrow();
    expect(() => mod.buildSignalingUrl(`ftp://${SAMPLE_HOST}`)).toThrow();
  });

  it("generates a 64-character lowercase hex relay token", async () => {
    const mod = (await import(setupModuleUrl)) as RelaySetupModule;
    const token = mod.generateRelayToken();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
  });

  it("formats .env and Compose YAML snippets with correct quoting", async () => {
    const mod = (await import(setupModuleUrl)) as RelaySetupModule;
    const relayToken = "a".repeat(64);

    const env = mod.formatEnvSnippet({ signalingUrl: SAMPLE_WSS_URL, relayToken });
    expect(env).toContain("TRANSPORT_MODE=webrtc");
    expect(env).toContain(`WEBRTC_SIGNALING_URL=${SAMPLE_WSS_URL}`);
    expect(env).toContain(`WEBRTC_RELAY_TOKEN=${relayToken}`);
    expect(env).toContain(`WEBRTC_ICE_SERVERS=${mod.DEFAULT_ICE_SERVERS_JSON}`);

    const yaml = mod.formatComposeYamlSnippet({ signalingUrl: SAMPLE_WSS_URL, relayToken });
    expect(yaml).toContain(`WEBRTC_ICE_SERVERS: '${mod.DEFAULT_ICE_SERVERS_JSON}'`);
  });

  it("validates Node.js major version >= 18", async () => {
    const mod = (await import(setupModuleUrl)) as RelaySetupModule;
    expect(mod.checkNodeVersion("22.14.0")).toEqual({ major: 22, ok: true });
    expect(mod.checkNodeVersion("18.0.0")).toEqual({ major: 18, ok: true });
    expect(mod.checkNodeVersion("16.20.2")).toEqual({ major: 16, ok: false });
  });

  it("preserves inherited TTY stdio for interactive wrangler commands and pipes only when needed", async () => {
    const mod = (await import(setupModuleUrl)) as RelaySetupModule;
    expect(mod.buildSpawnStdio()).toEqual(["inherit", "inherit", "inherit"]);
    expect(mod.buildSpawnStdio({ silent: true })).toEqual(["inherit", "pipe", "pipe"]);
    expect(mod.buildSpawnStdio({ stdinText: "secret\n" })).toEqual(["pipe", "inherit", "inherit"]);
  });

  it("resolves pasted Worker URLs including surrounding text or custom https domains", async () => {
    const mod = (await import(setupModuleUrl)) as RelaySetupModule;
    expect(mod.resolveWorkerUrlInput(`  ${SAMPLE_HTTPS_URL}/  `)).toBe(SAMPLE_HTTPS_URL);
    expect(mod.resolveWorkerUrlInput(`Deployed: ${SAMPLE_HTTPS_URL} (ok)`)).toBe(SAMPLE_HTTPS_URL);
    expect(mod.resolveWorkerUrlInput("https://relay.example.com/")).toBe(
      "https://relay.example.com",
    );
    expect(mod.resolveWorkerUrlInput("https://relay.example.com/custom/path")).toBe(
      "https://relay.example.com",
    );
    expect(mod.resolveWorkerUrlInput(`${SAMPLE_WSS_URL}`)).toBe(SAMPLE_HTTPS_URL);
    expect(mod.buildSignalingUrl(SAMPLE_WSS_URL)).toBe(SAMPLE_WSS_URL);
    expect(mod.resolveWorkerUrlInput("   ")).toBeNull();
    expect(() => mod.resolveWorkerUrlInput("not-a-url")).toThrow();
  });

  it("extracts Worker URL from WRANGLER_OUTPUT_FILE_PATH NDJSON targets", async () => {
    const mod = (await import(setupModuleUrl)) as RelaySetupModule;
    const ndjson = [
      JSON.stringify({ type: "version", version: 1 }),
      JSON.stringify({
        type: "deploy",
        targets: ["*/1 * * * *", `${SAMPLE_HTTPS_URL}`],
      }),
    ].join("\n");
    expect(mod.extractWorkerUrlFromWranglerOutput(ndjson)).toBe(SAMPLE_HTTPS_URL);
    expect(mod.extractWorkerUrlFromWranglerOutput('{"type":"deploy","targets":[]}')).toBeNull();
  });

  it("builds cmd.exe /d /s /c invocation on win32 without shell:true DEP0190 warning", async () => {
    const mod = (await import(setupModuleUrl)) as RelaySetupModule;
    const winInv = mod.buildSpawnInvocation(
      "npx",
      ["--yes", "wrangler", "deploy"],
      "win32",
      "cmd.exe",
    );
    expect(winInv).toEqual({
      file: "cmd.exe",
      args: ["/d", "/s", "/c", '"npx --yes wrangler deploy"'],
      windowsVerbatimArguments: true,
    });
    const posixInv = mod.buildSpawnInvocation("npx", ["--yes", "wrangler", "deploy"], "linux");
    expect(posixInv).toEqual({
      file: "npx",
      args: ["--yes", "wrangler", "deploy"],
      windowsVerbatimArguments: false,
    });
  });
});
