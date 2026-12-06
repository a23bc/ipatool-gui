# 发布规则 / Release policy

[中文](#中文) · [English](#english)

## 中文

本文定义 IPATool GUI 正式版的版本号、发布门槛和 GitHub Actions 操作。GUI 正式版与 ipatool 引擎渠道是两套独立版本：GUI 发布不会内置或自动更新 ipatool。

### 版本号

- 正式版使用稳定的 `MAJOR.MINOR.PATCH`，Git 标签写作 `vMAJOR.MINOR.PATCH`，并与 `package.json`、`package-lock.json` 的根版本保持一致。
- 只修复缺陷或安全问题时递增 PATCH；新增兼容功能时递增 MINOR；只有用户数据格式或主要使用方式不兼容时才递增 MAJOR。依赖更新本身不要求单独发版。
- 目前发布工作流没有把预发布标签标成 GitHub Pre-release 的逻辑；不要把 `-alpha`、`-beta`、`-rc` 标签当作可公开的预发布版。候选构建使用手动运行工作流，且不创建 Release。

### 发布门槛

发布提交必须已经合入 `main`，且该提交的 CI 全绿。发版前还需完成以下检查：

1. `package.json` 和 `package-lock.json` 版本一致，版本标签尚未使用；变更说明准确覆盖用户可见功能、修复、迁移影响和已知限制。
2. 在 Node 22.22.2 和 24.15.0 上通过 `npm run typecheck`、`npm test`、`npm run lint` 和 `npm run build`。GitHub CI 会执行对应检查。
3. 对账户、凭据、下载队列或升级流程有改动时，完成针对性的应用冒烟测试；涉及敏感登录流程时使用测试数据，不把真实凭据写入日志或发布材料。
4. 明确检查本次实际提供的平台包、架构、安装/升级说明及其限制。不要只根据本地构建结果宣称 CI 已产出某种格式。

### 构建与公开流程

- Pull request 和 `main` 上的 CI 用于验证；仅推送普通功能分支不会构建安装包。
- 需要检查候选包时，从 Actions 手动运行 **Release** 工作流，保持 `publish` 未勾选。它会构建并上传临时 Actions artifacts（保留 30 天），不会创建 GitHub Release。
- 正式版确认后，先推送已通过 CI 的提交，再推送与应用版本一致的 `vMAJOR.MINOR.PATCH` 标签。Release 工作流会构建 Windows x64、macOS x64/arm64、Linux x64/arm64，并在全部构建成功后自动创建 **Draft Release**。推标签不会自动公开发布。
- macOS CI 同时生成 ad-hoc 签名、未公证的 `.app.tar.gz` 和供应用内更新使用的架构匹配 `.dmg`；两者都进入架构专属产物及 SHA256 清单。正式版前应检查 DMG 中的应用与安装链接，并验证更新器选中的文件名与清单一致。
- 检查 Draft 中五个平台/架构产物、文件名、`SHA256SUMS.txt` 和安装说明；至少验证一个实际下载包能启动。将自动生成说明里的占位内容替换成清晰的版本亮点、已知问题及完整变更链接。只有审核完 Draft 后才点击 **Publish release**。
- 任一矩阵构建、校验和生成或产物检查失败时，不发布 Draft。若只是 runner 等临时故障，可重跑同一工作流；正式公开后若需要改代码，则提交修复并使用新的版本号和标签重新构建。未公开的 Draft 可在维护者明确决定撤回后删除草稿及候选标签，保留版本号重新准备；必须重新通过 CI、构建、测试和产物核验，不能沿用旧包或旧校验清单。正式公开的版本号和标签绝不复用。

### ipatool 引擎渠道

GUI 的正式版号不代表 ipatool 版本。引擎选择器中的来源应继续明确区分：上游官方 Release、无补丁的 Nightly、基于上游 `main` 的 Nightly Patch、基于上游正式版的 Stable Patch。独立加密凭据存储只兼容两个 Patch 渠道；普通 Nightly 和上游原版不支持。除非另行说明，渠道更新由用户主动选择，不随 GUI 正式版静默替换。

## English

This policy covers IPATool GUI versioning, release gates, and the GitHub Actions process. GUI releases and ipatool engine channels have separate versions; the GUI release does not bundle or automatically update ipatool.

### Versioning

- Stable releases use `MAJOR.MINOR.PATCH`. The Git tag is `vMAJOR.MINOR.PATCH` and must match the root version in both `package.json` and `package-lock.json`.
- Increment PATCH for fixes and security updates, MINOR for backward-compatible user features, and MAJOR only for incompatible data formats or major workflows. Dependency updates alone do not require a release.
- The current workflow does not mark prerelease tags as GitHub Pre-releases. Do not publish `-alpha`, `-beta`, or `-rc` tags as candidate releases. Use a manual workflow run without creating a Release for candidate builds.

### Release gates

The release commit must be merged to `main`, with green CI on that commit. Before tagging:

1. Confirm both package version files agree, the tag is unused, and the change notes accurately cover user-visible changes, fixes, migration impact, and known limitations.
2. Pass `npm run typecheck`, `npm test`, `npm run lint`, and `npm run build` on Node 22.22.2 and 24.15.0. GitHub CI runs the corresponding checks.
3. Run targeted app smoke tests for changes to accounts, credentials, the download queue, or upgrades. Use test data for sensitive sign-in flows; never put real credentials in logs or release materials.
4. Verify the actual platform packages, architectures, installation/update instructions, and limitations. Do not infer CI output formats from a local build.

### Build and publication

- Pull requests and CI on `main` validate changes. Pushing an ordinary feature branch does not build installers.
- To inspect candidate packages, manually run the **Release** workflow with `publish` unchecked. It uploads temporary Actions artifacts retained for 30 days and creates no GitHub Release.
- For an approved stable release, push the CI-verified commit and then its matching `vMAJOR.MINOR.PATCH` tag. The Release workflow builds Windows x64, macOS x64/arm64, and Linux x64/arm64. After all builds succeed, it creates a **Draft Release**; pushing a tag does not publish it.
- macOS CI produces both ad-hoc signed, not notarized `.app.tar.gz` archives and architecture-matched `.dmg` files for in-app updates. Both are included in the per-architecture artifact and SHA256 manifest. Inspect the app and Applications link in each DMG, and confirm the updater-selected filename matches the manifest before release.
- Inspect all five platform/architecture assets, filenames, `SHA256SUMS.txt`, and installation instructions in the draft; verify at least one downloaded package launches. Replace the generated notes placeholder with concise highlights, known issues, and the full changelog link. Click **Publish release** only after reviewing the draft.
- If any matrix build, checksum generation, or artifact inspection fails, do not publish. Rerun the same workflow for transient runner failures; after publication, source changes require a new version and tag. An unpublished Draft may be withdrawn by an explicit maintainer decision: delete the draft and candidate tag, then prepare the same version again with fresh CI, builds, smoke tests and artifact verification. Never reuse the old packages or checksums. Published version numbers and tags are never reused.

### ipatool engine channels

The GUI release number is independent from the ipatool version. Keep these engine sources distinct in the picker: upstream official releases, unpatched Nightly, Nightly Patch based on upstream `main`, and Stable Patch based on an upstream release. Independent encrypted credential storage is supported only by the two Patch channels; ordinary Nightly and upstream builds do not support it. Unless explicitly stated otherwise, users select and update engine channels themselves; a GUI release must not silently replace an engine channel.

## 应用内更新 / In-app updates

GUI 只查询本仓库公开的稳定 Release，Draft 与预发布不参与更新检查。用户主动下载后，先从官方仓库获取 SHA256 清单，对应平台包可使用配置的下载镜像；镜像无法提供自己的可信校验和。下载可取消，校验不通过不安装，安装前再次校验并要求用户确认、暂停下载任务。

macOS 更新必须提供对应架构的 DMG 并加入 SHA256 清单。应用只读挂载并核对应用标识、版本、架构和签名，暂存到安装目录同一文件系统，退出后替换并重启，保留回滚副本直到启动成功。无法写入安装目录或从 DMG 运行时打开安装包供用户安装。Windows 安装版打开 NSIS 安装程序；单文件便携版在退出后替换原文件。Linux AppImage 在可写目录替换自身，deb 交给系统包安装程序确认。Windows ZIP 便携版通过 NSIS 安装程序更新到安装版。系统安装程序仍可能要求系统授权。应用未获 Apple 公证/Windows 签名的限制不因更新入口改变。

The GUI checks published stable releases from this repository. Drafts and prereleases are excluded. Users request downloads and confirm installation separately. The canonical SHA256 manifest is fetched directly; a configured mirror may serve only the package. Failed verification prevents installation, and the cached file is checked again before installation. macOS updates require a matching DMG in the checksum manifest. macOS and writable AppImage installations use staged replacement with rollback; Windows uses NSIS or single-file portable replacement; deb uses the system installer. ZIP-portable Windows copies use the NSIS installer. Platform signing and authorization limitations still apply.
