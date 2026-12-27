// Release settings that reach the control plane without Docker: AuthBoundry enforcement (AUTHZ-1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deployer, type ReleaseManifest } from "../src/deploy/lifecycle.ts";

const d = () => { const t = mkdtempSync(join(tmpdir(), "bci-l-")); return new Deployer({ root: join(t, "opt"), etc: join(t, "etc"), var: join(t, "var"), project: "boundry-ci", portControl: 21032, portFeltdb: 21031, subnet: "172.31.8.0/24", identityScript: "/dev/null", workerDriver: "process", workerUnit: "x", workerId: "w", verifyTimeoutMs: 1, drainTimeoutMs: 1 }); };
const pin = { ref: "img@sha256:" + "a".repeat(64), configDigest: "sha256:" + "b".repeat(64) };
const manifest = (settings: Partial<ReleaseManifest["settings"]>): ReleaseManifest => ({ releaseId: "r1", revision: "c".repeat(40), images: { control: pin, feltdb: pin, canary: pin },
  settings: { workerCapabilities: "linux-small", ociCli: "podman", casMinFreeBytes: 1, requireGithubApp: false, ...settings } } as ReleaseManifest);

test("AuthBoundry settings reach the control plane, with the check credential as a mounted secret file", () => {
  const env = d().composeEnv(manifest({ authboundryUrl: "https://auth.example.com", authboundryApplication: "boundry-ci" }));
  assert.equal(env.BCI_AUTHBOUNDRY_URL, "https://auth.example.com");
  assert.equal(env.BCI_AUTHBOUNDRY_APPLICATION, "boundry-ci");
  assert.equal(env.BCI_AUTHBOUNDRY_CHECK_CREDENTIAL_FILE, "/run/secrets/authboundry-check");
  const off = d().composeEnv(manifest({}));
  assert.deepEqual([off.BCI_AUTHBOUNDRY_URL, off.BCI_AUTHBOUNDRY_APPLICATION, off.BCI_AUTHBOUNDRY_CHECK_CREDENTIAL_FILE], ["", "", ""], "unset: the control plane treats empty as not configured");
  const compose = readFileSync(join(import.meta.dirname, "..", "deploy", "hetzner", "compose.yml"), "utf8");
  for (const k of ["BCI_AUTHBOUNDRY_URL", "BCI_AUTHBOUNDRY_APPLICATION", "BCI_AUTHBOUNDRY_CHECK_CREDENTIAL_FILE"]) assert.match(compose, new RegExp(`${k}: \\$\\{${k}:-\\}`));
});
