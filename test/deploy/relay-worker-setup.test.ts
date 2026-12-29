import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

interface RelaySetupModule {
  CLOUDFLARE_TURN_API_URL_PLACEHOLDER: string;
  DEFAULT_ICE_SERVERS_JSON: string;
  DEFAULT_TURN_TTL_SECONDS: number;
  MIN_RELAY_TOKEN_LENGTH: number;
  TURN_API_TOKEN_PLACEHOLDER: string;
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
  escapeComposeDoubleQuoted(rawValue: string): string;
  escapeComposeSingleQuoted(rawValue: string): string;
  escapeEnvValue(rawValue: string): string;
  extractWorkerUrl(deployOutput: string): string | null;
  extractWorkerUrlFromWranglerOutput(ndjsonContent: string): string | null;
  formatComposeYamlSnippet(params: {
    signalingUrl: string;
    relayToken: string;
    iceServersJson?: string;
    turnApiUrl?: string | null;
    turnApiToken?: string | null;
    turnTtlSeconds?: number;
    includeTurn?: boolean;
  }): string;
  formatEnvSnippet(params: {
    signalingUrl: string;
    relayToken: string;
    iceServersJson?: string;
    turnApiUrl?: string | null;
    turnApiToken?: string | null;
    turnTtlSeconds?: number;
    includeTurn?: boolean;
  }): string;
  generateRelayToken(): string;
  resolveTurnApiUrlInput(rawInput: string): string | null;
  resolveWorkerUrlInput(rawInput: string): string | null;
  validateRelayToken(rawInput: string): string;
  validateTurnApiToken(rawInput: string): string;
}

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const setupModuleUrl = pathToFileURL(
  path.resolve(currentDir, "../../deploy/relay-worker/setup.mjs"),
).href;

const SAMPLE_HOST = ["tesroid-relay", "example-sub", "workers", "dev"].join(".");
const SAMPLE_HTTPS_URL = `https://${SAMPLE_HOST}`;
const SAMPLE_WSS_URL = `wss://${SAMPLE_HOST}/_relay/connect`;

describe("仕様 09 deploy/relay-worker/setup.mjs helpers", () => {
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

  it("resolves Cloudflare TURN Key ID or HTTPS API URL and rejects non-HTTPS URLs", async () => {
    const mod = (await import(setupModuleUrl)) as RelaySetupModule;
    const cfTurnHost = ["rtc", "live", "cloudflare", "com"].join(".");
    const expectedFromKey = `https://${cfTurnHost}/v1/turn/keys/turn-key-123/credentials/generate-ice-servers`;
    const customTurnUrl = `https://${cfTurnHost}/v1/turn/keys/custom-key/credentials/generate-ice-servers`;

    expect(mod.resolveTurnApiUrlInput("   ")).toBeNull();
    expect(mod.resolveTurnApiUrlInput("turn-key-123")).toBe(expectedFromKey);
    expect(mod.resolveTurnApiUrlInput(`\u001b[32mturn-key-123\u001b[0m`)).toBe(expectedFromKey);
    expect(mod.resolveTurnApiUrlInput("abc%def")).toBe(
      `https://${cfTurnHost}/v1/turn/keys/abc%25def/credentials/generate-ice-servers`,
    );
    expect(mod.resolveTurnApiUrlInput("a@b&c")).toBe(
      `https://${cfTurnHost}/v1/turn/keys/a%40b%26c/credentials/generate-ice-servers`,
    );
    expect(mod.resolveTurnApiUrlInput(customTurnUrl)).toBe(customTurnUrl);
    for (const invalid of [
      `http://${cfTurnHost}/v1/credentials`,
      "https://[invalid-host",
      "bad key id",
      "bad/key",
      "bad\\key",
      "bad?key",
      "bad#key",
      "bad\rkey",
      "bad\nkey",
      "bad\tkey",
      "bad\x7fkey",
    ]) {
      expect(
        () => mod.resolveTurnApiUrlInput(invalid),
        `should reject: ${JSON.stringify(invalid)}`,
      ).toThrow();
    }
  });

  it("validates reused WEBRTC_RELAY_TOKEN and WEBRTC_TURN_API_TOKEN strictly", async () => {
    const mod = (await import(setupModuleUrl)) as RelaySetupModule;
    const validRelay = "a".repeat(mod.MIN_RELAY_TOKEN_LENGTH);
    expect(mod.validateRelayToken(`  ${validRelay}  `)).toBe(validRelay);
    for (const badRelay of [
      "",
      "   ",
      "a".repeat(mod.MIN_RELAY_TOKEN_LENGTH - 1),
      `${validRelay} extra`,
      `${validRelay}\nmore`,
      `${validRelay}\rmore`,
      `${validRelay}\tmore`,
      `${validRelay}\x7f`,
    ]) {
      expect(() => mod.validateRelayToken(badRelay)).toThrow();
    }

    expect(mod.validateTurnApiToken("  cf-token-123  ")).toBe("cf-token-123");
    for (const badTurnToken of [
      "",
      "   ",
      "tok en",
      "tok\nen",
      "tok\ren",
      "tok\ten",
      "tok\x7fen",
    ]) {
      expect(() => mod.validateTurnApiToken(badTurnToken)).toThrow();
    }
  });

  it("escapes special characters safely in .env and Compose YAML snippets", async () => {
    const mod = (await import(setupModuleUrl)) as RelaySetupModule;
    const cfTurnHost = ["rtc", "live", "cloudflare", "com"].join(".");
    const turnApiUrl = `https://${cfTurnHost}/v1/turn/keys/k1/credentials/generate-ice-servers`;
    const dollarToken = "tok$VAR_NAME";
    const trickyToken = `tok"en\\with'quote$FOO`;
    const trickyIce = `[{"urls":"stun:stun.example.test:3478","note":"it's$x"}]`;

    const envDollar = mod.formatEnvSnippet({
      signalingUrl: SAMPLE_WSS_URL,
      relayToken: dollarToken,
      turnApiUrl,
      turnApiToken: trickyToken,
      includeTurn: true,
    });
    expect(envDollar).toContain("WEBRTC_RELAY_TOKEN='tok$VAR_NAME'");
    expect(envDollar).toContain('WEBRTC_TURN_API_TOKEN="tok\\"en\\\\with\'quote\\$FOO"');
    expect(() =>
      mod.formatEnvSnippet({ signalingUrl: SAMPLE_WSS_URL, relayToken: "line1\nline2" }),
    ).toThrow();

    const yaml = mod.formatComposeYamlSnippet({
      signalingUrl: SAMPLE_WSS_URL,
      relayToken: trickyToken,
      iceServersJson: trickyIce,
      turnApiUrl,
      turnApiToken: dollarToken,
      includeTurn: true,
    });
    expect(yaml).toContain('WEBRTC_RELAY_TOKEN: "tok\\"en\\\\with\'quote$$FOO"');
    expect(yaml).toContain('WEBRTC_TURN_API_TOKEN: "tok$$VAR_NAME"');
    expect(yaml).toContain(
      `WEBRTC_ICE_SERVERS: '[{"urls":"stun:stun.example.test:3478","note":"it''s$$x"}]'`,
    );
    expect(() => mod.escapeComposeSingleQuoted("a\nb")).toThrow();
  });

  it("quotes win32 cmd.exe arguments with special characters and rejects newlines", async () => {
    const mod = (await import(setupModuleUrl)) as RelaySetupModule;
    const inv = mod.buildSpawnInvocation("npx", ["path with space", 'a"b', ""], "win32", "cmd.exe");
    expect(inv).toEqual({
      file: "cmd.exe",
      args: ["/d", "/s", "/c", '"npx "path with space" "a""b" """'],
      windowsVerbatimArguments: true,
    });
    expect(() => mod.buildSpawnInvocation("npx", ["bad\narg"], "win32", "cmd.exe")).toThrow();
  });

  it("formats 7-variable .env and Compose YAML snippets with TURN values or placeholders", async () => {
    const mod = (await import(setupModuleUrl)) as RelaySetupModule;
    const relayToken = "b".repeat(64);
    const cfTurnHost = ["rtc", "live", "cloudflare", "com"].join(".");
    const turnApiUrl = `https://${cfTurnHost}/v1/turn/keys/my-key/credentials/generate-ice-servers`;
    const turnApiToken = "turn-secret-token-value";

    const envWithTurn = mod.formatEnvSnippet({
      signalingUrl: SAMPLE_WSS_URL,
      relayToken,
      turnApiUrl,
      turnApiToken,
      includeTurn: true,
    });
    expect(envWithTurn).toContain(`WEBRTC_TURN_API_URL=${turnApiUrl}`);
    expect(envWithTurn).toContain(`WEBRTC_TURN_API_TOKEN=${turnApiToken}`);
    expect(envWithTurn).toContain(`WEBRTC_TURN_TTL_SECONDS=${mod.DEFAULT_TURN_TTL_SECONDS}`);

    const yamlWithPlaceholders = mod.formatComposeYamlSnippet({
      signalingUrl: SAMPLE_WSS_URL,
      relayToken,
      includeTurn: true,
    });
    expect(yamlWithPlaceholders).toContain(
      `WEBRTC_TURN_API_URL: "${mod.CLOUDFLARE_TURN_API_URL_PLACEHOLDER}"`,
    );
    expect(yamlWithPlaceholders).toContain(
      `WEBRTC_TURN_API_TOKEN: "${mod.TURN_API_TOKEN_PLACEHOLDER}"`,
    );
    expect(yamlWithPlaceholders).toContain(
      `WEBRTC_TURN_TTL_SECONDS: "${mod.DEFAULT_TURN_TTL_SECONDS}"`,
    );
  });
});
