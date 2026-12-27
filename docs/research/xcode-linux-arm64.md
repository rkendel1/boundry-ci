# Experimental backend `experimental-linux-arm64-xcode`: investigation (2026-12-27)

**Status: blocked (licence).** Not implemented, not run, not advertised by any worker. Nothing in Boundry CI
selects it, and it can never be a fallback for native macOS. This document records why, with the evidence, so the
question is not re-investigated from scratch.

## 1. What was asked

Run unmodified `xcodebuild` on Linux ARM64 (`ubuntu-24.04-arm`, then Hetzner ARM64) with
`owngoal-dev/xcodebuild-linux-action-arm64` and iDroid, opt-in, and compare it with native macOS on a real Swift project.

## 2. What the upstream action actually does (source read at `owngoal-dev/xcodebuild-linux-action-arm64@06cedbf`, 2026-12-27)

The repository has two unrelated parts.

**Root `action.yml` (the xcodebuild path).** Composite action; every step was read:

| Step | What it does | Evidence |
|---|---|---|
| Validate host | refuses anything but `Linux/aarch64`; on GitHub-hosted runners deletes preinstalled toolchains with `sudo rm -rf` | `action.yml` step `init` |
| Prerequisites | `sudo apt-get install cmake ninja-build g++ zlib1g-dev zstd unzip curl python3 git` | `action.yml` |
| iDroid | `git clone --depth 1 https://github.com/tiann/iDroid` (unpinned HEAD), builds `ikernel`, patches and builds `fwprep` (downloads the latest Go from go.dev, unpinned) | `scripts/setup-idroid-macos.sh` |
| macOS | range-downloads members of Apple's `UniversalMac_27.2.1_26B131_Restore.ipsw` from `updates.cdn-apple.com`, unpacks a pruned macOS 27.2.1 root file system for `MacBookAir10,1` | `scripts/fetch-macos-firmware.py`, `setup-idroid-macos.sh` step 3–4 |
| Xcode | default `toolchain-mode: release`: downloads `xcode-27.3-trimmed.tar.zst` and `xcode-27.3-metal.tar.zst` **from the action author's GitHub Releases**, "synced weekly from `MiniMillionaire/macos-image`" (README). Alternatives: any URL, or `xcfetch` with the user's Apple ID cookies | `action.yml` inputs, `scripts/fetch-toolchain.sh` |
| Workspace | `sudo mount --bind $GITHUB_WORKSPACE <rootfs>/work/workspace` | `action.yml` step `bind` |
| Run | `ikernel --root <rootfs> … /bin/sh -c "<command>"` under a headless launchd, as guest `root` | `scripts/run-xcodebuild-linux.sh` |

The README states "zero redistributed Apple SDK files". That holds for the git tree only: the default mode downloads
a full (trimmed) Xcode that the author publishes as release assets.

**`actions/setup` + `actions/package` (Linux cross-compilation).** Streams `MacOSX.sdk` from Apple's software-update
CDN after `accept-apple-sdk-license: "true"`, then cross-compiles with clang/ld64 on Linux. With `skip-sdk: "true"` it
installs only `lipo` and `rcodesign` (open source, no Apple software).

## 3. What iDroid needs from the machine (source read at `tiann/iDroid@e3aeb39`)

From `docs/contracts/substrate.md`:

- `ikernel` is a user-space stand-in for XNU: guest system calls are trapped with seccomp `SECCOMP_RET_TRAP` and
  answered in a `SIGSYS` handler (S8, S9). **No hypervisor, no KVM, no nested virtualisation, no root, no
  capabilities, no kernel module** (S23).
- Native AArch64 (S1); Linux ≥ 5.13 where the CPU has PAuth, ≥ 4.19 without (S3); a ≥ 39-bit user address space,
  up to 192 GiB of fixed mappings for a Mac guest (S6); 4 or 16 KiB pages (S7).
- An outer sandbox must not forbid seccomp: "Docker needs `--security-opt seccomp=unconfined`" (S10). Boundry CI's
  job sandbox uses the runtime's default seccomp profile, so it would need an exception for this one backend.
- The root file system must support shared writable `mmap` (S13).
- macOS guest status in iDroid's own README: **"Experimental"**, 14 GB download, 65 GB free storage.

Technically, Hetzner's Ampere ARM64 machines appear to satisfy S1–S21 on paper (no PAuth on Neoverse-N1 → `fwprep`
rewrites authenticated instructions, S2). **This was not executed**, so it is not a verified claim.

## 4. Licence (the blocker)

Read from Apple's published *Xcode and Apple SDKs Agreement*, document `EA2002`, dated 06/08/2026
(`https://www.apple.com/legal/sla/docs/xcode.pdf`, text extracted with `pdftotext`):

- Preamble: "USE OF APPLE SOFTWARE IS GOVERNED BY THIS AGREEMENT AND IS AUTHORIZED ONLY FOR EXECUTION ON AN
  APPLE-BRANDED PRODUCT RUNNING MACOS. ANY OTHER DOWNLOAD OR USE OF APPLE SOFTWARE IS NOT AUTHORIZED AND IS IN BREACH
  OF THIS AGREEMENT."
- §2.2A: the licence is to "Install a reasonable number of copies of the Apple Software on Apple-branded computers that
  are owned or controlled by You".
- §2.5 (copies): "You are expressly prohibited from separately using the Apple SDKs or attempting to run any part of
  the Apple Software on non-Apple-branded hardware."
- §2.7: "You agree not to, install, use or run the Apple Software or Apple Services on any non-Apple-branded computer
  or device, or to enable others to do so. … You agree not to rent, lease, lend, upload to or host on any website or
  server, sell, redistribute, or sublicense the Apple Software …"

Consequences, read plainly (this is not legal advice; counsel or Apple's written permission are the only things that
change it):

1. Running Xcode in iDroid on a Hetzner (or GitHub) ARM64 Linux machine is running Apple Software on non-Apple-branded
   hardware: prohibited by the preamble, §2.5 and §2.7.
2. Downloading the action's default toolchain obtains Xcode from a third party's redistribution, which §2.7 prohibits
   that third party from making; using it adds the first problem.
3. `actions/setup` with an SDK (cross-compiling against `MacOSX.sdk` on Linux) is "separately using the Apple SDKs"
   on non-Apple hardware: §2.5.
4. `actions/setup` with `skip-sdk: "true"` (`lipo`, `rcodesign`) uses no Apple software and is not affected.

The macOS software licence was not retrieved (Apple's SLA index page links no PDF in its text). It is not needed for
the conclusion: the Xcode agreement alone prohibits the use.

The licensing position is therefore **not unresolved; the published terms prohibit it**. Per the mission's own rule
("do not treat technical feasibility as legal authorization"), the proof of concept was **not run**: running it means
accepting and breaching the agreement on the owner's behalf.

## 5. Is there a workload for it?

No. No inventoried repository (`boundry-ci`, `flow_db`, `feltkit`, `appport`, `appboundry`, `authboundry`,
`org-agent`) contains `Package.swift`, `*.xcodeproj` or `*.xcworkspace`. The only Apple-platform jobs are authboundry's
`cli-smoke` darwin legs and `release.yml` `build-native` (Rust/Node binaries; no Xcode project). Measured 2026-12-17..27:
171 macOS minutes (`docs/audit/evidence/2026-12-27/jobs-by-conclusion.py`).

## 6. Decision and what would reopen it

- `experimental-linux-arm64-xcode` stays **blocked**. No worker advertises it; no pipeline may require it.
- Native macOS remains the only execution target for Apple-platform work. A Boundry CI worker on an Apple-branded Mac
  (Mac mini, or Hetzner/other provider macOS hardware) runs the existing agent unchanged; the executor needs a macOS
  sandbox strategy (backlog `MAC-1`).
- Reopen only with **written permission from Apple** or a written legal opinion that the owner accepts. If reopened, the
  first verification is iDroid's own `spikes/p0probe.c` on the Hetzner ARM64 machine, then a real Swift package built
  with both this backend and native macOS, comparing build success, artefacts (`otool`-equivalent Mach-O comparison),
  test results and time, exactly as backlog `XCODE-1` describes.
- Usable now without any Apple software: `rcodesign`/`lipo`/structural verification (`actions/verify`,
  `python3 -m cross_macos verify`) for checking already-built macOS artefacts on Linux.
