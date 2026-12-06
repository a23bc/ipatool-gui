# IPATool GUI

<p align="center">
  <img src="build/icon.png" width="128" height="128" alt="IPATool GUI" />
</p>

<p align="center">
  <b>给 <a href="https://github.com/majd/ipatool">ipatool</a> 的桌面图形界面</b><br/>
  搜索 App Store · 浏览历史版本 · 按 Apple ID 下载 .ipa / .pkg
</p>

<p align="center">
  <a href="./README.md">English</a> · <a href="./README_CN.md">中文</a>
</p>

---

## 简介

**IPATool GUI** 是跨平台桌面应用（Windows / macOS / Linux）。它不重新实现 Apple 协议，
而是把命令行工具 [ipatool](https://github.com/majd/ipatool) 做成好用的 GUI：
搜应用、看版本、排队下载、管理多个 Apple ID。

**仓库不包含 ipatool 本体。** 首次运行会从官方 GitHub Releases 自动下载并校验 SHA-256。

### 功能一览

| | |
| --- | --- |
| **搜索** | 关键字 / Bundle ID，按平台筛选，结果图标，搜索历史 |
| **版本历史** | 仅查询当前可见版本，可调并发、逐项显示结果、暂停 / 继续和重试；下载任意指定版本 |
| **已购项目** | 分页浏览名下应用，多选批量下载 |
| **下载队列** | 并行下载、真·暂停/继续（断点续传）、重试、排序、速度与剩余时间、跨重启保留 |
| **多账户** | 多个 Apple ID 并存，一键切换，会话互相隔离 |
| **凭据存储** | 使用 ipatool 原有后端，或通过兼容补丁引擎保存按账户加密的会话 |
| **模块引擎** | 为搜索、已购列表、版本查询和下载分别选择 ipatool 构建 |
| **登录** | 两步验证（2FA）直接在应用内完成；支持邮箱或手机号 Apple ID |
| **批量导入** | 文本 / JSON / App Store 链接一键导入下载列表 |
| **活动日志** | 每次调用的完整输出，密钥自动脱敏，可过滤导出 |
| **界面** | 深色 / 浅色主题，中英双语，命令面板（Ctrl/⌘ + K） |

### 截图

| 搜索与账户切换 | 账户管理 |
| --- | --- |
| ![搜索与账户切换](docs/images/search-account-switcher.png) | ![账户管理](docs/images/account-manager.png) |

---

## 安装

到 [Releases](https://github.com/a23bc/ipatool-gui/releases/latest) 下载对应平台的安装包。

### macOS

下载对应架构的 `.dmg`（Apple 芯片选 **arm64**，Intel 选 **x64**），打开后把 **IPATool GUI** 拖入 **Applications**。同时提供 `.app.tar.gz` 压缩包。

构建产物是 **ad-hoc 签名、未公证** 的应用。首次打开时 Gatekeeper 可能提示
**「IPATool GUI」已损坏，无法打开**——这**不是文件损坏**，而是未通过公证校验。
安装后执行一次：

```bash
xattr -dr com.apple.quarantine "/Applications/IPATool GUI.app"
```

注意：

- `-r` 不能省（应用包内部也有带标记的文件）；
- macOS 15+ 的「右键 → 打开」已无法绕过，这条命令是最省事的路径；
- 请用 **Finder 双击解压** 或终端 `tar -xzf`（保留符号链接与可执行位）。

### Windows

SmartScreen 提示「未知发布者」属正常现象，选择「仍要运行」即可。

### Linux

提供 AppImage（附带用于 AppImageUpdate 的 `.zsync`）与 deb（x64 / arm64）。

---

## 快速开始

1. **安装应用**并启动，按向导安装/检测 ipatool 引擎（可自动完成）。
2. **登录 Apple ID**：邮箱或手机号 + 密码；若开启两步验证，在应用内输入验证码即可。
3. **搜索应用** → 打开详情/版本 → **下载**。下载会进入队列，可暂停、继续、重试。

### 按模块选择引擎

在 **设置 → IPATOOL 引擎 → 模块引擎版本** 中设置默认引擎，并可为搜索、已购列表、版本查询 / 详情、下载 / 获取许可分别指定版本。未单独设置的模块跟随默认引擎；登录和账户操作始终使用默认引擎。已有系统引擎或自定义路径也可以继续使用。

列表将四类来源分开显示：上游正式版、无补丁的 **Nightly**、基于上游 `main` 并加入凭据存储补丁的 **Nightly Patch**，以及基于上游正式版并加入该补丁的 **Stable Patch**。三个项目构建渠道来自公开仓库 [a23bc/ipatool-nightly](https://github.com/a23bc/ipatool-nightly)。用户可查看构建来源并主动选择、更新。不同构建独立缓存，已运行的任务继续使用启动时的引擎。按模块选择可以单独测试上游回归或比较版本，不必一次切换所有操作。

### 解析历史版本号

版本历史仅查询实际进入视口的行，包括露出一部分的行。可设置 1–8 个并发查询、暂停 / 继续或重试失败项。每项完成后立即显示，浏览期间保留已查结果，底部显示累计已解析数量。滚动会取消已经离屏的查询。

最新 **Stable Patch** 和 **Nightly Patch** 在同一个 ipatool 进程中持续补位，每次完成一项就启动下一项。需要在版本查询模块主动更新对应引擎才能启用；上游或旧引擎回退到其支持的命令。GUI 更新不会替换你选择的引擎。

### 独立加密凭据存储

在 **设置 → 账户** 中选择“独立加密”，可让每个账户使用独立的加密凭据与会话文件。默认引擎和每个模块覆盖项都必须使用 **Stable Patch** 或 **Nightly Patch**；应用会拦截不兼容引擎。ipatool 直接读取加密会话文件，可减少反复访问 macOS 钥匙串时出现的授权弹窗。

代价是需要信任本项目维护的非官方引擎；macOS 构建为临时签名、未公证；首次授权或系统安全存储仍可能弹窗。加密文件包含 Apple 账户密码，恢复需要匹配的本地密钥设置和加密文件，密钥丢失后无法解密旧数据。切换存储方式会创建独立会话，可能需要重新登录；旧会话会保留以便回退。切换前请阅读应用内的优缺点说明。

### 网络提示

部分网络环境下，Apple 的购买/下载接口（如 `p47-buy.itunes.apple.com`）
可能无法直连。若下载前获取凭证失败，请配置系统代理或 VPN 后重试。

---

## 本地开发

```bash
npm install          # Node 22.22.2+ / 24.15+ (LTS)
npm run dev          # 启动 Electron + Vite HMR
npm run typecheck && npm test && npm run lint
```

打包：

```bash
npm run dist:win     # Windows NSIS + portable exe + portable zip
npm run dist:mac     # macOS（ad-hoc 签名、未公证）
npm run dist:linux   # AppImage + deb
```

更多构建、测试与发布细节见 [docs/architecture.md](docs/architecture.md)。

---

## 深入了解

| 文档 | 内容 |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | 多账户模型、暂停续传原理、进度解析、安全模型、打包与 CI、代码地图 |
| [docs/releasing.md](docs/releasing.md) | 版本号规则、发布检查、平台产物与草稿发布流程 |
| [docs/troubleshooting.md](docs/troubleshooting.md) | 引擎装不上、macOS 钥匙串与 Gatekeeper 问题、代理/网络报错对照表 |
| [SECURITY.md](SECURITY.md) | 安全边界与私密报告渠道，勿开公开 issue |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 开发环境、CI 检查项、代码该放哪一层、什么算有用的测试 |

几个值得知道的设计点（细节在文档里）：

- **多账户真正隔离**：每个账户独立的 ipatool 会话目录 + HOME 沙箱，切换不串号。
- **暂停 = 真暂停**：利用 ipatool 的 HTTP Range 续传，不是取消重来。
- **凭据不落明文**：系统钥匙串 / safeStorage 加密；不可用时拒绝保存而不是写明文。
- **独立加密为可选项**：按账户加密的会话文件可减少反复访问钥匙串，但需要补丁引擎，并有非官方维护与密钥恢复限制。
- **更新由用户确认**：在设置 → 关于中检查、下载并校验 GUI 更新，安装时再次确认。安装位置可写的 macOS、AppImage 和 Windows 单文件便携版支持退出后替换并重启；Windows 安装版与 Linux deb 使用系统安装程序，Windows ZIP 版使用安装程序更新到安装版。macOS 仍为临时签名、未公证，系统可能要求授权。引擎更新独立检查，不会把非官方 Nightly 与上游正式版比较。

---

## 请合规使用

请只下载你有权获取的应用。自动化访问 App Store 可能触发 Apple 限流或账户标记。

本项目是 [majd/ipatool](https://github.com/majd/ipatool)（MIT）的第三方前端，不重新分发 ipatool。

**License:** [MIT](LICENSE)
