# IPATool GUI

<p align="center">
  <img src="build/icon.png" width="128" height="128" alt="IPATool GUI" />
</p>

<p align="center">
  <b>A desktop GUI for <a href="https://github.com/majd/ipatool">ipatool</a></b><br/>
  Search the App Store · Browse versions · Download .ipa / .pkg with any Apple ID
</p>

<p align="center">
  <a href="./README.md">English</a> · <a href="./README_CN.md">中文</a>
</p>

<p align="center">
  <a href="https://github.com/a23bc/ipatool-gui/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/a23bc/ipatool-gui"></a>
  <a href="https://github.com/a23bc/ipatool-gui/actions"><img alt="CI" src="https://github.com/a23bc/ipatool-gui/actions/workflows/ci.yml/badge.svg"></a>
  <a href="./LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
</p>

---

## Overview

**IPATool GUI** is a cross-platform desktop app (Windows / macOS / Linux) for the
command-line tool [ipatool](https://github.com/majd/ipatool). It does not reimplement
Apple protocols — it wraps the CLI into a proper GUI: search apps, browse version
history, queue downloads, and manage multiple Apple IDs.

**This repository ships no ipatool binary.** On first launch the app fetches it from
the official GitHub releases and verifies the published SHA-256.

### Features

| | |
| --- | --- |
| **Search** | Keyword / Bundle ID, platform filter, app icons, search history |
| **Version history** | Query only visible versions, adjustable concurrency, immediate results, pause/resume and retry; download any specific version |
| **Purchases** | Paginated apps owned by your Apple ID; multi-select batch download |
| **Download queue** | Parallel downloads, true pause/resume (HTTP Range), retry, reorder, speed & ETA, persists across restarts |
| **Multi-account** | Several Apple IDs side by side with one-click switching and isolated sessions |
| **Credential storage** | Original ipatool backend or per-account encrypted files using a compatible patched engine |
| **Engine routing** | Choose an ipatool build independently for search, purchases, version lookup and downloads |
| **Sign-in** | Two-factor authentication (2FA) completed inside the app |
| **Batch import** | Import text / JSON / App Store links into the download queue |
| **Activity log** | Full output of every ipatool call, secrets redacted, filter & export |
| **UI** | Dark / light theme, English & Chinese, command palette (Ctrl/⌘ + K) |

### Screenshots

| Search & account switcher | Account manager |
| --- | --- |
| ![Search and account switcher](docs/images/search-account-switcher.png) | ![Account manager](docs/images/account-manager.png) |

---

## Install

Download the build for your platform from
[Releases](https://github.com/a23bc/ipatool-gui/releases/latest).

### macOS

Download the matching `.dmg` (**arm64** for Apple silicon, **x64** for Intel), open it, and drag **IPATool GUI** into **Applications**. A `.app.tar.gz` archive is also available.

Builds are **ad-hoc signed and not notarized**. On first open, Gatekeeper may say
**“IPATool GUI” is damaged and can’t be opened** — the file is **not** corrupt;
it simply has not been notarized. After installing, run this once:

```bash
xattr -dr com.apple.quarantine "/Applications/IPATool GUI.app"
```

Notes:

- `-r` is required (files inside the app bundle are also quarantined).
- On macOS 15+, right-click → Open no longer bypasses Gatekeeper; this command is the simplest path.
- Extract with **Finder** or `tar -xzf` so symlinks and the executable bit survive.

### Windows

SmartScreen may warn about an unknown publisher — choose **Run anyway**.

### Linux

AppImage (with a `.zsync` sidecar for AppImageUpdate) and deb packages for x64 / arm64.

---

## Quick start

1. **Install and launch** the app; follow the wizard to detect or install the ipatool engine (can be automatic).
2. **Sign in with your Apple ID** (e-mail or phone number). Enter the 2FA code in-app if prompted.
3. **Search** for an app → open details / versions → **Download**. Items enter the queue where you can pause, resume, and retry.

### Choose an engine per module

Open **Settings → ipatool engine → Engine versions by module** to choose a default engine and optional overrides for search, purchased apps, version history / metadata, and downloads / licences. Modules follow the default until overridden; sign-in and account operations always use the default. You can keep using an existing system binary or custom path.

The picker keeps four sources distinct: upstream official releases, unpatched **Nightly**, **Nightly Patch** (upstream `main` plus our credential-storage patch), and **Stable Patch** (an upstream release plus that patch). The three project-built channels come from [a23bc/ipatool-nightly](https://github.com/a23bc/ipatool-nightly). Patch builds show their source and build details; select the channel and update it explicitly. Builds are cached separately, and running tasks keep the executable they started with. Engine selection by module lets you test upstream regressions or compare versions without changing every operation at once.

### Resolve historical versions

Version history queries only rows currently in view, including partially visible rows. Choose 1–8 concurrent lookups, pause/resume, or retry failures. Results appear as each lookup finishes and remain cached while browsing; the resolved count is cumulative. Scrolling cancels queries for rows that leave the viewport.

Current **Stable Patch** and **Nightly Patch** builds keep one ipatool process running and fill each free query slot immediately. Update the version-history module's engine explicitly to enable this; upstream and older engines fall back to their available commands. A GUI update does not replace your chosen engine.

### Independent encrypted credential storage

In **Settings → Account**, choose **Independent encrypted storage** to use a separate, encrypted credential/session file per account. This requires **Stable Patch** or **Nightly Patch** for the default engine and every module override; incompatible engines are blocked. It can reduce repeated macOS Keychain prompts because ipatool reads the encrypted session file directly.

The tradeoffs are that these are unofficial builds maintained by this project, macOS builds are ad-hoc signed and not notarized, and initial authorization or OS secure-storage prompts can still appear. Encrypted files include the Apple account password: recovery requires the matching local key settings and encrypted files, and a lost key cannot be recreated to decrypt old data. Switching storage creates a separate session and may require signing in again; the original session is kept for rollback. See the in-app explanation before switching.

### Network tip

On some networks, Apple purchase/download endpoints (e.g. `p47-buy.itunes.apple.com`)
are not directly reachable. If credential fetch fails before download, configure a
system proxy or VPN and try again.

---

## Development

```bash
npm install          # Node 22.22.2+ / 24.15+ (LTS)
npm run dev          # Electron + Vite HMR
npm run typecheck && npm test && npm run lint
```

Package:

```bash
npm run dist:win     # Windows NSIS + portable exe + portable zip
npm run dist:mac     # macOS (ad-hoc signed, not notarized)
npm run dist:linux   # AppImage + deb
```

More build, test, and release detail: [docs/architecture.md](docs/architecture.md).

---

## Learn more

| Doc | Contents |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | Multi-account model, pause/resume, progress parsing, security model, packaging & CI, code map |
| [docs/releasing.md](docs/releasing.md) | Versioning, release gates, platform artifacts, and draft publication process |
| [docs/troubleshooting.md](docs/troubleshooting.md) | Engine not found, macOS keychain and Gatekeeper problems, proxy/network errors |
| [SECURITY.md](SECURITY.md) | What is in scope, and how to report a vulnerability privately — do not open a public issue |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Development setup, the checks CI runs, where code belongs, what a useful test looks like |

Worth knowing (details in the docs):

- **True multi-account isolation** — each account has its own ipatool session directory and sandboxed HOME.
- **Pause is real pause** — uses ipatool’s HTTP Range resume, not cancel-and-restart.
- **Credentials are never stored in plaintext** — OS keychain / `safeStorage`; refused rather than written when unavailable.
- **Independent encrypted storage is optional** — per-account encrypted sessions can reduce repeated Keychain access prompts, with patched unofficial engines and additional recovery/maintenance tradeoffs.
- **Updates require your action** — Settings → About can check, download and verify a GUI update inside the app. Installation requires a second confirmation. Writable macOS, AppImage and Windows single-file portable installations can replace and restart themselves; Windows setup and Linux deb use their system installers. Windows ZIP copies use the setup installer. macOS builds remain ad-hoc signed and not notarized; systems may still request authorization. Engine channels are checked separately, and custom Nightly builds are never compared with upstream stable releases.

---

## Please use it responsibly

Only download apps you are entitled to. Automated App Store access may trigger Apple
rate limits or account flags.

This project is a third-party frontend for
[majd/ipatool](https://github.com/majd/ipatool) (MIT) and does not redistribute ipatool.

**License:** [MIT](LICENSE)
