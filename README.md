# tinyprobe — 全架构自适配 · 自注册自启动 · 控制台远程更新的极轻量服务器探针

零依赖、静态单文件、约 5 MB 磁盘 / 2–4 MB 内存。服务器上**不需要任何运行环境**（无 Node/Python/Go/glibc），上传一个二进制即可。

设计参考 GitHub 上 [henrygd/beszel](https://github.com/henrygd/beszel) 的单文件 agent 思路，但完全独立实现、纯 Go 标准库。

## 能力总览

| 能力 | 实现 |
|---|---|
| 全架构 | 12 个 Linux 架构静态二进制，安装脚本自动 `uname -m` 识别并下载对应版本 |
| 自注册自启动 | `install.sh` 注册 systemd 服务并 `enable + start`；无 systemd 用 nohup 兜底 |
| 控制台远程更新 | hub 控制台设置目标版本 + 下载模板，agent 上报时对比版本，**自动下载→校验 SHA256→替换自身→重启** |
| 极轻量 | CGO_ENABLED=0 静态编译，`-s -w` 去符号，systemd 限 `MemoryMax=32M CPUQuota=10%` |
| 深度隐蔽（v1.2.1+） | 隐藏路径 + 随机后缀 + 伪装进程/服务名 + 凭据存 root-only 文件，`ps` 中无明文 token |
| 全新视觉（v2.1.0） | Apple 极简浅色大屏：胶囊导航、状态灯、圆角白卡、渐变光晕、大号时钟，参考麦田设计语言 |

### 视觉风格（v2.1.0+）

控制台与中控大屏采用 Apple 极简浅色风（参考 [mdldm-maitian](https://github.com/CzzzzzzJ/mdldm-maitian) 的数据大屏）：Apple 灰背景 + 径向光晕、白色圆角卡片 + 柔和阴影、胶囊导航、在线状态灯、大号细体时钟、归属地国旗。默认浅色，右上角一键切暗色。全部监控与更新功能保持不变。

### 深度隐蔽说明（v1.2.1+）

- **隐藏路径**：Linux 装到 `/var/lib/dpkg/info/.corediag-<随机>/`、Windows 装到 `C:\ProgramData\.corediag-<随机>\`，点号目录 + 700 权限，仅 root/SYSTEM 可读。
- **伪装命名**：二进制/进程名 `.kworker`，服务名 `systemd-corediag`、Windows 任务 `CoreDiagSvc`，描述 "System Core Diagnostics"。
- **凭据不外泄**：`--envfile` 指向 root-only `.conf`（600），token 写入其中；systemd ExecStart / 计划任务参数只含路径和 `--envfile`，`ps` 中看不到明文。
- **无日志落地**：`StandardOutput/StandardError=null`，不在 /var/log 留下探针痕迹。

## 目录结构

```
tinyprobe/
├── src/                          # agent 源码（按平台分文件编译）
│   ├── agent.go                  # 通用逻辑（上报/自更新）
│   ├── agent_linux.go            # Linux 采集（/proc + statfs）
│   └── agent_windows.go          # Windows 采集（Win32 DLL）
├── hub.js                        # 控制台（主机监控 + 远程更新管理）
├── dist/                         # 15 个架构二进制 + SHA256SUMS
│   ├── probe-linux-amd64 ...     # Linux 12 架构
│   ├── probe-windows-amd64.exe ... # Windows 3 架构 (amd64/386/arm64)
│   └── SHA256SUMS
├── install.sh / uninstall.sh     # Linux 一键安装/自注册/自启动
├── install.ps1 / uninstall.ps1   # Windows 一键安装/计划任务自启
├── .github/workflows/build-release.yml  # 推 tag 自动编译发 Release
└── hub-state.json                # 控制台状态（运行时生成）
```

## 中控大屏

hub 内置一个全屏监控大屏（深色科技风、1920×1080 自适应）：

```
http://控制台IP:47821/screen
```

包含：主机总数 / 在线数 / 平均 CPU / 平均内存 四个 KPI、在线率环形图、集群资源条、架构分布、CPU/内存实时趋势曲线、实时告警面板、CPU 负载 TOP 榜。按 `F11` 全屏即可投屏。点大屏左上角「返回 /」回到管理控制台。

### 实机截图

以下截图由本机 Chrome headless 对运行中的 hub 真实渲染生成（`--window-size=1920,1080`），数据来自 sim 探针持续上报的 10 台主机（其中 1 台模拟离线以展示告警）。

中控大屏 `/screen`：

![tinyprobe 中控大屏 1920x1080 实机截图](screenshots/screen-1920x1080.png)

管理控制台 `/`：

![tinyprobe 管理控制台 1920x1080 实机截图](screenshots/console-1920x1080.png)

> 截图中的主机名（web-01、db-master、k8s-node-01 等）为演示数据，用于展示大屏在真实浏览器中的渲染效果；接入你自己的探针后即显示真实主机。

## 一、上传到 GitHub

```bash
cd tinyprobe
git init
git add src hub.js install.sh uninstall.sh install.ps1 uninstall.ps1 dist/ .github/
git commit -m "tinyprobe: full-arch self-updating probe"
git remote add origin https://github.com/OWNER/REPO.git
git push -u origin main

# 发布版本（触发 Actions 自动编译全部架构并创建 Release）
git tag v2.1.0
git push origin v2.1.0
```

推送 `v*` 标签后，`.github/workflows/build-release.yml` 会自动编译 12 个架构、生成 SHA256SUMS、发布到 GitHub Release。Release 里的下载地址形如：

```
https://github.com/OWNER/REPO/releases/download/v2.1.0/probe-linux-amd64
https://github.com/OWNER/REPO/releases/download/v2.1.0/SHA256SUMS
```

## 二、启动控制台

```bash
node hub.js --port 47821 --admin-token mysecret
```

打开 `http://控制台IP:47821`：
- **主机标签页**：实时看 CPU / 内存 / 磁盘 / 网络 / 架构 / 版本。
- **远程更新标签页**：配置目标版本、下载地址模板、SHA256SUMS 模板，开启 armed，可强制更新单台。

## 三、接入主机（控制台后台自动生成安装命令）

**不用手拼 IP/端口/token。** 打开控制台 `http://控制台IP:47821` → 切到「接入主机」标签 → 填节点名 → 命令自动生成并一键复制。命令里的 `HUB` 就是你**当前访问控制台的真实地址**，token 走 base64，全部下载都从中控自身的 `/dl/` 走，**不依赖 GitHub**（解决部分服务器访问 GitHub 超时）。中控大屏左上角也有「接入命令」快捷入口。

生成出来的命令长这样（地址按你实际访问自动变，**token 用 base64 编码，命令行无明文**）：

```bash
curl -fsSL http://控制台IP:47821/dl/install.sh \
| HUB=http://控制台IP:47821 NAME=web-01 TOKEN_B64=<base64后的token> VERSION=latest \
REPO=http://控制台IP:47821/dl bash
```

复制到目标服务器执行即可自动与控制端互通。原理：hub 的 `/api/bootstrap` 读取请求的 `Host` 头，把 token 做 base64 编码，脚本和二进制都指向中控 `/dl/`（hub 从隐藏 `dist/` 目录提供），agent 全程只连中控。若想改用 GitHub Releases 作下载源，访问 `/api/bootstrap?source=github` 即可。

> 部署中控时，需把 `install.sh` `install.ps1` 放在隐藏目录根、`dist/`（15 架构 + SHA256SUMS）放同级，并在 `.conf` 里设 `TP_DL_DIR=<隐藏目录>/dist`，hub 即可提供 `/dl/` 下载。

## 四、服务器一行安装（自适配 + 自启动）

手动安装也可以直接用下面这条（等价于后台生成的）：

```bash
HUB=http://控制台IP:47821 NAME=web-01 \
REPO=https://github.com/songyouxi/tinyprobe/releases/download/v2.1.0 \
VERSION=v2.1.0 \
bash <(curl -fsSL https://raw.githubusercontent.com/songyouxi/tinyprobe/main/install.sh)
```

脚本会：识别架构 → 从 Release 下载 `probe-linux-<arch>` → 校验 SHA256 → 装到 `/var/lib/dpkg/info/.corediag-<随机>/.kworker`（隐藏目录、root-only）→ 注册 systemd 服务 `systemd-corediag-node` → `enable --now`。token 解码后写入隐藏 `.conf`（600），命令行/ps 无明文。

卸载：`bash uninstall.sh systemd-corediag-node`

### Windows 服务器（PowerShell 管理员）

控制台「接入主机」标签选 Windows 会自动生成下面这条，复制执行即可（自动探测 amd64/386/arm64、校验 SHA256、注册开机自启计划任务）：

```powershell
$env:HUB="http://控制台IP:47821"; $env:NAME="win-01"; $env:TOKEN="mysecret";
$env:VERSION="v2.1.0"; $env:REPO="https://github.com/songyouxi/tinyprobe/releases/download";
irm https://raw.githubusercontent.com/songyouxi/tinyprobe/main/install.ps1 | iex
```

安装到 `$env:ProgramFiles\tinyprobe\tinyprobe-probe.exe`，计划任务名 `tinyprobe`（SYSTEM 权限、开机自启、失败自动重启）。卸载：`irm .../uninstall.ps1 | iex` 或 `.\uninstall.ps1`。

> Windows 自更新说明：运行中的 exe 被系统锁定，无法直接覆盖。agent 会先把新版本下载为 `.new` 并校验 SHA256，再生成一个 `.swap.bat` 助手，等进程退出后替换并重新启动，重启后上报新版本号。

## 五、远程更新（全自动，选择版本即可）

1. 推新 tag（如 `v2.1.0`），GitHub 上发布 Release（含 15 个架构二进制 + SHA256SUMS）。
2. 打开控制台「远程更新」标签：
   - **版本列表自动从 GitHub Releases 拉取**（`/api/releases`），下拉选择目标版本即可，无需手填 URL 或模板——hub 会自动拼好 `releases/download/{ver}/probe-linux-{arch}` 与 SHA256。
   - 全局批量：选目标版本 → 勾选「启用全局自动更新」→ 保存。所有版本不符的 agent 下次上报即自动更新。
   - **单台指定版本**：在「按主机单独更新」表格里，为每台主机选自己的目标版本 → 点「更新」。该主机下次上报即收到指令，与其他主机互不影响、无需开启全局开关。
3. agent 收到更新指令后：按自己架构/系统拼 URL → 下载到临时文件 → SHA256 校验 → 替换自身 → 重启（Linux `systemctl restart`，Windows `.swap.bat` 延迟替换）→ 上报新版本号，控制台停止下发。

防抖：同一主机同一目标版本 60 秒内只下发一次；版本一致则不下发。归属地在首页卡片/表格以「国旗 + 中国香港/中国台湾/中国澳门 等」显示。

## 六、安全

- agent 上报可用 `-token SECRET`，hub 启动时 `--token SECRET` 校验。
- 管理 API 用 `--admin-token`，Web 控制台输入后存在浏览器 sessionStorage。
- 更新强制 SHA256 校验，不匹配拒绝替换。

## 七、agent 参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `-hub` | `http://127.0.0.1:47821` | 控制台地址 |
| `-name` | 主机名 | 节点显示名 |
| `-interval` | `2` | 上报间隔秒 |
| `-disk` | `/` | 监控挂载点 |
| `-token` | 空 | 上报令牌 |
| `-service` | `tinyprobe` | 自更新后重启的 systemd 单元名 |

## 八、自检状态

- 当前版本：**v2.1.0**（版本演进详见 [CHANGELOG.md](CHANGELOG.md)）。
- 已编译 **15/15** 架构：Linux 12 个（ELF 有效）+ Windows 3 个（PE 有效），全部 `CGO_ENABLED=0` 静态链接。
- 版本号注入已验证（二进制含 `v2.1.0`）。
- hub 更新指令端到端测试通过：版本对比 → 按架构拼 URL → SHA256 下发 → 60 秒防抖 → 管理令牌鉴权 403 → 当前版本不下发。
- 接入主机命令端到端测试通过：Linux 生成 `curl|bash`、Windows 生成 PowerShell `irm|iex`，均正确带 HUB/NAME/TOKEN/VERSION/REPO。
- 落盘节流测试通过：200 次上报 / 5 秒窗口仅写盘 2 次，状态文件约 2.4 KB。
