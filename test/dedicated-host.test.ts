// deploy/hetzner/dedicated-host-check.sh: Boundry CI is never installed on a host that serves production.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dirname, "..", "deploy", "hetzner", "dedicated-host-check.sh");

function host(opts: { marker?: boolean; containers?: string[]; dockerFails?: boolean; prodPath?: boolean; addresses?: string; denied?: string }) {
  const d = mkdtempSync(join(tmpdir(), "bci-host-"));
  const marker = join(d, "dedicated-ci-host");
  if (opts.marker ?? true) writeFileSync(marker, "");
  const prod = join(d, "appboundry");
  if (opts.prodPath) mkdirSync(prod);
  // Stub docker: prints "<name> <owner label>" per running container, like `docker ps --format`.
  const docker = join(d, "docker");
  const lines = (opts.containers ?? []).map((c) => `echo '${c}'`).join("\n");
  writeFileSync(docker, opts.dockerFails ? "#!/bin/sh\necho 'Cannot connect to the Docker daemon' >&2\nexit 1\n" : `#!/bin/sh\n${lines}\n`);
  chmodSync(docker, 0o755);
  const r = spawnSync("bash", [script], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH, BCI_DEDICATED_MARKER: marker, BCI_PRODUCTION_PATHS: prod, BCI_DOCKER: docker,
      BCI_HOST_ADDRESSES: opts.addresses ?? "10.0.0.5", BCI_PRODUCTION_ADDRESSES: opts.denied ?? "",
    },
  });
  return { code: r.status, out: r.stdout + r.stderr };
}

test("a declared host running only Boundry CI containers is dedicated", () => {
  const r = host({ containers: ["boundry-ci-ci-control-1 boundry-ci", "boundry-ci-ci-feltdb-1 boundry-ci"] });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /dedicated CI host: yes/);
});

test("an empty declared host (first install) is dedicated", () => {
  assert.equal(host({}).code, 0);
});

test("no operator declaration: refused", () => {
  const r = host({ marker: false });
  assert.equal(r.code, 1);
  assert.match(r.out, /has not declared this host CI-only/);
});

test("any container not owned by Boundry CI: refused, even with the declaration", () => {
  const r = host({ containers: ["boundry-ci-ci-control-1 boundry-ci", "boundry-feltdb-control ", "vote-app platform"] });
  assert.equal(r.code, 1);
  assert.match(r.out, /boundry-feltdb-control vote-app/);
});

test("containers cannot be listed: refused (unknown is not dedicated)", () => {
  const r = host({ dockerFails: true });
  assert.equal(r.code, 1);
  assert.match(r.out, /cannot list running containers/);
});

test("production state directory present: refused", () => {
  const r = host({ prodPath: true });
  assert.equal(r.code, 1);
  assert.match(r.out, /production state directory/);
});

test("an address listed as production: refused", () => {
  const r = host({ addresses: "10.0.0.5 192.0.2.7", denied: "192.0.2.7" });
  assert.equal(r.code, 1);
  assert.match(r.out, /192\.0\.2\.7 is listed as a production address/);
});
