# 更新日志 (Changelog)

本项目版本号遵循语义化版本（SemVer）。每条记录列出该版本的新增、变更与修复。

## v2.3.0

发布日期：2026-12-02

### 新增
- **具体 Linux 发行版图标**：agent 读取 `/etc/os-release` 的 `ID` 通过 `distro` 字段上报（Windows 返回空）；控制台主机卡片与大屏按发行版显示彩色圆角徽章——Ubuntu `#E95420`「U」、Debian `#A80030`「D」、CentOS `#262577`「C」、Rocky `#10A0E0`「R」、AlmaLinux `#0E7A3C`「A」、Fedora `#294172`「F」、Alpine `#0D597F`「A」、Arch `#1796D6`「A」、openSUSE/SLES `#73BA25`「S」、RHEL/RedHat `#EE0000`「R」、Linux Mint `#4C8C2B`「M」、Amazon Linux `#FF9900`「A」；其它 Linux 回退 🐧，Windows 🪟、macOS 🍎、其它 💻。徽章内嵌 HTML/CSS，无外部图片/CDN 依赖。

### 修复
- **publicBase 被任意 bootstrap 覆盖**：旧逻辑下任何 `/api/bootstrap`（name 非 `__ui__`）都会用请求 Host 覆盖已配置的 `publicBase`，把运维手动修正的 `http://202.81.235.104:47821` 冲成不可达域名根，导致后续远程更新下发错误地址。现仅在 `publicBase` 为空时用 hubBase 初始化，已配置值不再被 bootstrap 改写。

## v2.2.0

发布日期：2026-12-01

### 新增
- **一键接入免填节点名**：「接入」标签的 NAME 留空时，生成的安装命令不再写入 NAME/TP_NAME，agent 上报空名，hub 用来源 IP（`d.ip`）自动作为节点名；已有固定 name 的 agent 完全不受影响。Linux `install.sh` / Windows `install.ps1` 在 NAME 为空时不再写死 `TP_NAME`。
- **系统图标**：主机卡片节点名旁、大屏 TOP 榜/告警按 `platform` 显示 🐧(Linux) / 🪟(Windows) / 💻(其它)。
- **IP 一键复制**：主机卡片 IP 旁新增复制按钮，`navigator.clipboard` 优先、`document.execCommand` 兜底，复制后 toast「IP 已复制」。
- **编辑模式**：主机卡片新增「编辑」按钮，内联弹层可改节点名、指定目标更新版本、进入删除入口。
- **`POST /api/host/rename`**：admin token 校验，改名时移动 hosts Map 的 key 并保留 history/pending/targetVersion；维护「旧名→新名」别名与「IP→名」映射，agent 用旧名或空名上报仍归到同一台，不会产生重复节点。

### 修复（远程更新掉线）
- **publicBase 被控制台 UI 探测污染**：控制台加载时调用 `/api/bootstrap?name=__ui__`，其 `Host` 常为 `127.0.0.1`，会覆盖可用的公网 `publicBase`，导致远程 agent 收到不可达的 `http://127.0.0.1:.../dl/` 下载地址而更新失败掉线。现跳过 `__ui__` 探测对 publicBase 的改写。
- **自托管 SHA256 来源错误**：走自身 `/dl/` 更新时，SHA 原先取自 GitHub 的 SHA256SUMS，与实际下发字节可能不一致导致校验失败、agent 拒绝替换。现优先使用 hub 本地 `dist/SHA256SUMS`（`localSums`），保证指令 hash 与下发字节一致。
- **单机更新一次失败即永久放弃**：`commandFor` 原在下发指令时就清空 `targetVersion`，一旦 SHA 不匹配/重启失败便不再重试。现改为仅在实际升级成功或达到有界重试上限（12 次，间隔 ≥90s）后才清除，失败可自动恢复。
- 全局 armed 更新同样补齐 90s 退避，避免频繁下发打断 agent。

## v2.1.0

发布日期：2026-12-01

### 视觉（1:1 复刻麦田设计系统）
- 控制台与大屏直接内联麦田（mdldm-maitian）完整设计系统 CSS（MT_CSS），DOM 骨架也改为其原生结构：`.bgfx` 光晕背景 + `.top`（logo / tag / 胶囊 nav / 状态灯 / 大时钟）+ `.screen` / `.board` / `.node` 卡片 / `.panel`。
- 主机卡片、KPI、趋势、告警、TOP 榜全部改用麦田同款组件与配色，视觉与其一致；功能（IP/国旗/国家/远程更新/主题/删除）全部保留。
- 修复大屏时钟元素结构导致的 JS 运行时错误（clock 覆盖删掉 date 子元素）。

## v2.0.0

发布日期：2026-11-27

> 运维备注（2026-12-01）：控制机本机 agent 因 NAT 回流问题改用 `127.0.0.1` 上报恢复在线；远程 agent 走公网域名不受影响。

### 全新视觉（Apple / 麦田风格）
- 控制台与中控大屏整体重构为 Apple 极简浅色风（参考 mdldm-maitian 大屏设计语言）：Apple 灰背景 + 径向渐变光晕、白色圆角卡片（20px）+ 柔和阴影、胶囊导航、状态灯徽章、大号细体时钟、平台/主机品牌色图标。
- 默认主题改为浅色；暗色主题保留（右上角一键切换）。
- 主机卡片改为 metric 小格布局（CPU/内存/磁盘/网络）+ 状态灯 + 归属地国旗，全部功能保留（IP、国家、远程更新、删除、主题切换）。
- 大屏 KPI/图表/告警/TOP 榜沿用新视觉语言，功能不变。

## v1.3.2

发布日期：2026-11-27

### 修复（更新管理员令牌）
- 点单台「更新」报 "admin token required" 的根因：前端没有任何令牌来源，用户没在令牌框手填导致请求无 `X-Admin-Token`。
- `/api/bootstrap` 返回明文 token（与安装命令里的 base64 同一凭据），控制台加载时自动填入令牌框并同步到 `adminToken`，管理操作（更新/删除/配置）无需手动输入即可带上令牌。

## v1.3.1

发布日期：2026-11-27

### 修复（下拉无法选择）
- 单主机更新表格之前每 2 秒用 innerHTML 整体重建，导致展开的版本下拉框被强制关闭、无法选择。改为仅在主机版本数据或版本列表真正变化时重建，且有下拉处于焦点时跳过重建，下拉可正常展开选择。
- **全部版本被误标"当前版本"且都禁用的根因**：前端版本号比较函数 `verKey` 用了正则 `/v?(\d+)\.(\d+)\.(\d+)/`，该正则写在 HTML 模板字符串里，反斜杠被模板字符串吞掉变成 `/v?(d+).(d+).(d+)/`，导致所有版本解析失败得到 0、全部被判为"当前版本"。改用 split 解析版本号，彻底避开转义问题。

## v1.3.0

发布日期：2026-11-27

### 修复（版本下拉显示）
- 单主机更新下拉不再只显示更高版本（已是最新时显示"无更高版本"的空白困惑），改为**列出全部已发布版本**：更高版本可选升级，当前版本标注"（当前版本）"并禁用，更低版本标注"（降级）"并禁用。始终能看到完整版本列表。
- 保持"只能升级不能降级"：后端拒绝降级与同版本请求。

## v1.2.9

发布日期：2026-11-27

### 修复（版本选择逻辑）
- **只能升级不能降级**：单机更新下拉只列出高于当前版本的 Release；后端 `/api/update/host` 与 `commandFor` 均校验目标版本必须大于当前版本，降级/同版本请求返回 400。
- **下拉不再跳回当前版本**：用 `hostSel` 保存每台主机的选择，跨 2 秒自动刷新保持；表格重建时优先用用户所选版本。

### 说明
- agent 上报的 version 来自二进制内注入的 `main.Version`，是真实版本（非控制端伪造）。当前 agent 实际为 v1.2.7，需下拉选 v1.2.8/v1.2.9 并点更新才会真正升级。

## v1.2.8

发布日期：2026-11-27

### 修复（大屏告警国旗）
- 实时告警文本被整体 HTML 转义，导致国旗 `<img>` 标签以源码形式显示为文本。改为不再二次转义告警文本（动态部分已在生成时转义），国旗图片正常渲染。

## v1.2.7

发布日期：2026-11-27

### 修复（单主机更新鉴权）
- 「按主机单独更新」区新增管理令牌输入框，与全局令牌框双向同步；`cfgHeaders()` 每次从两个输入框读取最新值，填入令牌后点「更新」即带上 `X-Admin-Token`，无需先点保存，解决 "admin token required" 报错。

## v1.2.6

发布日期：2026-11-27

### 修复（国旗显示）
- 国旗从 emoji 字符改为**真实图片**：hub 查询归属地时自动从 flagcdn 下载对应国旗 PNG 到隐藏 `flags/` 目录，经 `/dl/flags/{code}.png` 自托管提供；前端用 `<img>` 渲染，不依赖系统 emoji 字体（解决部分环境国旗显示为空/方框的问题）。

## v1.2.5

发布日期：2026-11-27

### 变更（更新源自托管）
- 远程更新下载源改为**中控自身 `/dl/`**（agent 无需访问 GitHub，解决部分服务器访问 GitHub 超时导致更新失败）。bootstrap 时自动记录中控可达地址为 `publicBase`。
- `/dl/` 支持可选版本路径 `/dl/{ver}/probe-linux-{arch}`，始终提供当前 dist 文件。
- 更新 URL 拼装优先级：`perArch` 手动 > 中控 `/dl/` > GitHub Releases。

## v1.2.4

发布日期：2026-11-27

### 变更（大屏归属地）
- 中控大屏的 CPU 负载 TOP 榜与实时告警也显示国旗（香港/澳门/台湾为 🇭🇰/🇲🇴/🇹🇼，其余按国家旗帜），与首页信息一致。

## v1.2.3

发布日期：2026-11-27

### 变更（远程更新全自动 + 归属地规范）
- **版本自动发现**：远程更新目标版本改为从 GitHub Releases 实时拉取，下拉选择，无需手填 URL/模板；选中即自动拼接 `releases/download/{ver}` 与 SHA256SUMS。
- **按主机单独更新**：每台主机可独立选择目标版本并下发一次性更新指令，不依赖全局 armed；全局 armed 仍可对全部主机批量更新。
- **归属地名称规范**：香港/澳门/台湾分别显示为 中国香港 / 中国澳门 / 中国台湾，旗帜按实际地区旗（🇭🇰/🇲🇴/🇹🇼）显示；新增 `/api/geo/refresh` 刷新归属缓存。
- **亮色主题输入框修复**：输入框/命令框颜色改用 CSS 变量，亮色主题不再黑底黑字。
- `/api/releases`、`/api/update/host` 接口新增。

## v1.2.2

发布日期：2026-11-27

### 新增（IP 名称 + 归属地）
- **节点名显示为真实 IP**：主机卡片、远程更新表格、大屏 TOP 榜与告警中的节点名统一显示 agent 的实际 IP。
- **归属地国家 + 国旗**：hub 从上报连接记录公网 IP，通过 ip-api.com 查询国家名（中文）与旗帜 Emoji（由 countryCode 生成），内存缓存、异步加载；首页卡片副标题、远程更新「国家」列展示 `🇨🇳 中国` 等。内网 IP 显示 🌐。
- **趋势曲线细化**：状态动态曲线线宽从 1.5/1 调整为 0.8，更纤细。

## v1.2.1

发布日期：2026-11-27

### 变更（IP 显示 + 删除 + 自托管下载）
- **显示 agent 真实 IP**：hub 从上报连接记录来源 IP（`X-Forwarded-For` / socket），主机卡片与远程更新表格展示 IP，不依赖 agent 自报。
- **删除主机 / 远程卸载**：控制台每张主机卡片新增「删除」按钮 → `DELETE /api/host`（需 admin-token）→ 主机立即从列表移除，并在该 agent 下次上报时下发 `cmd: uninstall`，agent 自动停用并删除自身隐藏目录/服务（Linux systemd + Windows 计划任务）。删除名单持久化，旧 agent 持续上报也无法"复活"该主机，始终回卸载指令。
- **中控自托管下载 `/dl/`**：hub 新增 `/dl/` 路由，直接提供 install.sh / install.ps1 / 15 个架构二进制 / SHA256SUMS，agent 全程只连中控域名+端口，无需访问 GitHub。`/api/bootstrap` 默认生成自托管命令（`VERSION=latest`、token 走 base64），支持 `?source=github` 切回 GitHub Releases。

### 变更（深度隐蔽 + 命令绝密）
- **隐藏路径**：agent / hub 安装到 `/var/lib/dpkg/info/.corediag-<随机>/`（Linux）、`C:\ProgramData\.corediag-<随机>\`（Windows），700 权限仅 root/SYSTEM 可读。
- **伪装命名**：二进制/进程名 `.kworker`，服务/计划任务名 `systemd-corediag` / `CoreDiagSvc`，描述伪装为 "System Core Diagnostics"。
- **凭据隐藏**：新增 `--envfile`，token 等敏感项写入 root-only `.conf`（600），systemd ExecStart / 计划任务参数只含路径与环境文件，`ps` 中不再出现明文 token。
- hub 同步支持 `--envfile`（`TP_TOKEN` / `TP_ADMIN_TOKEN` / `TP_PORT` / `TP_STATE`）。
- install.sh / install.ps1 / uninstall 系列同步适配隐蔽路径与随机后缀。
- **一键安装命令绝密化**：`/api/bootstrap` 生成的命令改用 `TOKEN_B64`（base64）传 token，命令行无明文；API 响应不再回传明文 token。install.sh / install.ps1 支持 `TOKEN_B64` 解码。
- **服务名冲突修复**：agent 默认服务名改为 `systemd-corediag-node`（Windows `CoreDiagNode`），与服务端 `systemd-corediag` 区分，避免同机部署覆盖服务端单元。
- **正式 Release**：创建 v1.2.1 Release 上传 15 架构 + SHA256SUMS，`releases/download/v1.2.1/...` 生效（解决此前 404）。

## v1.2.0

发布日期：2026-11-27

### 新增
- **Windows 平台支持**：agent 改用跨平台架构（Linux `/proc` + Windows Win32 API，纯标准库动态调用 DLL，无外部依赖）。
  - Windows 原生采集：CPU（GetSystemTimes）、内存（GlobalMemoryStatusEx）、磁盘（GetDiskFreeSpaceEx）、网络（GetIfTable2）、运行时间（GetTickCount64）。
  - 新增 Windows 三架构二进制：`probe-windows-amd64.exe` / `386.exe` / `arm64.exe`（静态 PE，约 5 MB）。
  - **Windows 自更新**：因运行中的 exe 被锁定，改为暂存 `.new` + SHA256 校验 + `.swap.bat` 助手等待进程退出后替换并重启。
- **Windows 一键安装**：`install.ps1` / `uninstall.ps1`，自动探测架构、下载校验、注册「开机自启计划任务」（SYSTEM 权限、失败自动重启）。
- **控制台系统选择**：「接入主机」标签新增 Linux / Windows 切换，Windows 自动生成 PowerShell `irm | iex` 安装命令（含 `$env:HUB/NAME/TOKEN/VERSION/REPO`）。
- `/api/bootstrap` 新增 `os` 参数。

### 变更
- agent 源码拆分为 `src/agent.go` + `src/agent_linux.go` + `src/agent_windows.go`，按 build tag 分平台编译。
- 二进制总数由 12 个增至 15 个（Linux 12 + Windows 3），`SHA256SUMS` 同步扩展到 15 条。
- 默认版本统一升至 `v1.2.0`（hub bootstrap 默认值、安装脚本示例、文档）。

## v1.1.0

发布日期：2026-11-27

### 新增
- **中控后台自动生成安装命令**：控制台新增「接入主机」标签，填入节点名即可按访问控制台的真实地址自动生成安装命令（含 `HUB` / `TOKEN` / `VERSION` / `REPO`），一键复制即可在目标服务器执行并自动互通。
- **`/api/bootstrap` 接口**：根据请求的 `Host` 头与启动 token 实时拼装 agent 安装命令，支持反向代理（`X-Forwarded-Proto`）。
- **中控大屏快捷入口**：大屏左上角新增「接入命令」链接（`/ #install`），控制台支持 `#install` / `#update` 锚点直达对应标签。
- **CHANGELOG.md**：正式启用版本更新日志。

### 变更
- 控制台默认端口统一从 `8090` 调整为高位不常用端口 `47821`（agent / hub / 脚本 / 文档全量一致）。
- agent 默认上报地址、安装脚本默认 `HUB` 同步升级为 `http://127.0.0.1:47821`。
- 12 个架构二进制全部按新版本号 `v1.1.0` 重新编译注入并刷新 `SHA256SUMS`。
- README 部署流程改为「接入主机自动命令优先」，补充实机截图说明。

### 修复 / 优化
- **控制端落盘性能**：状态保存从「每次上报整文件同步写盘」改为 **5 秒节流**，且仅持久化每台主机的最新快照（不再写 180 点历史），避免多主机场景下磁盘与事件循环被拖垮。实测 200 次上报在 5 秒窗口内仅写盘 2 次，状态文件由数 MB 降至约 2.4 KB。
- 配置变更与强制更新仍保持即时保存，不影响运维响应。

## v1.0.0

发布日期：2026-11-27

### 新增
- 首个正式版本。
- **极轻量 agent**：纯 Go 标准库、静态编译单文件，`CGO_ENABLED=0`、`-s -w` 去符号，约 5 MB 磁盘 / 2–4 MB 内存。覆盖 12 个 Linux 架构（amd64 / arm64 / 386 / arm / mips / mipsle / mips64 / mips64le / ppc64le / s390x / riscv64 / loong64）。
- **控制端 hub**：零依赖 Node.js，提供主机监控面板与中控大屏（`/screen`），实时展示 CPU / 内存 / 磁盘 / 网络 / 负载 / 在线率 / 架构分布 / 趋势曲线 / 告警 / TOP 榜。
- **全架构自适配安装**：`install.sh` 自动识别 `uname -m`、下载对应二进制、校验 SHA256、注册 systemd 服务并自启动；无 systemd 时 nohup 兜底。
- **远程更新**：控制端维护目标版本 + `{arch}`/`{ver}` 地址模板 + SHA256SUMS，agent 上报时对比版本，通过上报响应夹带更新指令，实现自下载 → SHA256 校验 → 替换自身 → 重启的完整闭环；含 armed 总开关、60 秒防抖、单台强制更新、admin-token 鉴权。
- **GitHub Actions**：推送 `v*` 标签自动编译全架构、生成 SHA256SUMS 并发布 Release。
- **备用形态**：`probe.sh`（纯 bash + `/dev/tcp`，连 curl 都不依赖）、`probe.js`、`tinyprobe-onefile.js`（hub+agent 单文件）。
