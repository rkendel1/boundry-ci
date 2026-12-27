/**
 * Where `boundry auth login` keeps a token: the operating system's credential store, and nowhere else.
 * Same semantics as appboundry's `credential-store.ts` (appboundry/packages/appboundry/src/credential-store.ts):
 *   macOS  the login Keychain via /usr/bin/security (the secret goes to its standard input, never into its arguments)
 *   Linux  the Secret Service via secret-tool (likewise)
 * There is no plaintext fallback: without a store, set BOUNDRY_CI_TOKEN from a secret manager.
 *
 * Settings that are not secret (the control plane URL) live in <config>/boundry/cli.json.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface CredentialStore {
  readonly kind: string;
  get(account: string): Promise<string | undefined>;
  set(account: string, secret: string, label: string): Promise<void>;
  delete(account: string): Promise<void>;
}
export class CredentialStoreError extends Error {}
export const CREDENTIAL_SERVICE = "boundry-cli";

interface Ran { readonly code: number; readonly stdout: string; readonly stderr: string }
const run = (command: string, args: readonly string[], input = "") => new Promise<Ran>((done) => {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", (c) => { stdout += String(c); });
  child.stderr.on("data", (c) => { stderr += String(c); });
  child.on("error", () => done({ code: 127, stdout, stderr }));
  child.on("close", (code) => done({ code: code ?? 1, stdout, stderr }));
  child.stdin.on("error", () => {});
  child.stdin.end(input);
});
const reason = (r: Ran, secret: string) => (r.stderr || r.stdout).trim().split("\n")[0]!.split(secret).join("[redacted]").slice(0, 200) || `exit ${r.code}`;
const value = (r: Ran) => (r.code === 0 && r.stdout ? r.stdout.replace(/\n$/, "") : undefined);

function secretService(): CredentialStore {
  const attrs = (account: string) => ["service", CREDENTIAL_SERVICE, "account", account];
  return {
    kind: "the Secret Service (libsecret)",
    get: async (account) => value(await run("secret-tool", ["lookup", ...attrs(account)])),
    async set(account, secret, label) {
      const r = await run("secret-tool", ["store", `--label=${label}`, ...attrs(account)], secret);
      if (r.code !== 0) throw new CredentialStoreError(`the Secret Service did not store the token: ${reason(r, secret)}`);
    },
    async delete(account) { await run("secret-tool", ["clear", ...attrs(account)]); },
  };
}

function keychain(): CredentialStore {
  const tool = "/usr/bin/security", q = (t: string) => `"${t.replace(/["\\]/g, (c) => `\\${c}`)}"`;
  return {
    kind: "the macOS Keychain",
    get: async (account) => value(await run(tool, ["find-generic-password", "-s", CREDENTIAL_SERVICE, "-a", account, "-w"])),
    async set(account, secret, label) {
      const r = await run(tool, ["-i"], `add-generic-password -U -s ${q(CREDENTIAL_SERVICE)} -a ${q(account)} -l ${q(label)} -w ${q(secret)}\n`);
      if (r.code !== 0 || /error/i.test(r.stderr)) throw new CredentialStoreError(`the Keychain did not store the token: ${reason(r, secret)}`);
    },
    async delete(account) { await run(tool, ["delete-generic-password", "-s", CREDENTIAL_SERVICE, "-a", account]); },
  };
}

export function systemCredentialStore(platform: NodeJS.Platform = process.platform): CredentialStore {
  const without = (why: string) => new CredentialStoreError(`no credential store on this machine (${why}); tokens are never kept in files. Set BOUNDRY_CI_TOKEN from your secret manager instead.`);
  if (platform === "darwin") { if (existsSync("/usr/bin/security")) return keychain(); throw without("the macOS security tool is missing"); }
  if (platform === "win32") throw without("the Windows Credential Manager is not supported yet");
  if ((process.env.PATH ?? "").split(":").some((d) => d && existsSync(join(d, "secret-tool")))) return secretService();
  throw without("secret-tool is not installed: package libsecret-tools on Debian/Ubuntu");
}

// ── non-secret settings ──
export interface CliConfig { ciUrl?: string }
export function configDir(): string {
  if (process.env.BOUNDRY_CONFIG_DIR) return process.env.BOUNDRY_CONFIG_DIR;
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "boundry");
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "boundry");
}
export function readConfig(): CliConfig {
  const f = join(configDir(), "cli.json");
  if (!existsSync(f)) return {};
  try { return JSON.parse(readFileSync(f, "utf8")); } catch { throw new CredentialStoreError(`${f} is not valid JSON`); }
}
export function writeConfig(c: CliConfig): void {
  const dir = configDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `cli.json.${process.pid}`);
  writeFileSync(tmp, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, join(dir, "cli.json"));
}
