# tinyprobe — 极轻量服务器监控探针 + 中控台

`tinyprobe` 是一个极轻量的服务器监控探针（agent）与中控台（hub）组合：

- **agent**：Go 标准库编写的静态单文件，约 5 MB 磁盘占用、2–4 MB 内存，目标服务器不需要任何运行环境（无 Node / Python / Go / glibc）。采集 CPU、内存、磁盘、网络、负载、运行时间、系统架构与版本。
- **hub**：零依赖 Node.js 单文件 `hub.js`，内置控制台 `/`、中控大屏 `/screen`、REST API 和自托管下载 `/dl/`。
- **通信**：agent 每 2 秒主动 `POST /report` 上报（push），hub 在响应里夹带更新 / 卸载指令；**agent 不需要开放任何入站端口**。

仓库：<https://github.com/songyouxi/tinyprobe>（MIT）。界面设计参考 [mdldm-maitian](https://github.com/CzzzzzzJ/mdldm-maitian) 的 Apple 风格浅色大屏。

> 本文档按 **v2.3.0 稳定态** 编写，描述已发布、实测存在的能力。v2.3.0 已完成本地验证、部署到线上中控、同步 GitHub 并发布 Release（assets=16）。

> v2.3.0 新增：按 Linux 发行版显示彩色徽章图标；修复 `publicBase` 被任意 bootstrap 覆盖的隐患。详见 [CHANGELOG.md](CHANGELOG.md)。

---

## 一、能力总览

| 能力 | 实现 |
|---|---|
| 全架构 | Linux 12 架构 + Windows 3 架构，共 **15 个**静态二进制；`dist/SHA256SUMS` 15 条 |
| 一行安装、自注册自启动 | Linux `install.sh`（`uname -m` 识别架构、校验 SHA256、注册 systemd、`enable --now`；无 systemd 用 nohup）；Windows `install.ps1`（SYSTEM 权限计划任务开机自启） |
| 深度隐蔽 | 隐藏路径 + 随机后缀、伪装进程/服务名、凭据存 root-only 文件，`ps` 中无明文 token |
| 自动接入 | 控制台 NAME 可留空（agent 用真实 IP 自动命名），也可填固定名 → `/api/bootstrap` 按访问 Host 自动拼安装命令，agent 全程只连中控，不依赖 GitHub |
| 中控大屏 / 控制台 | 麦田 1:1 浅色视觉，亮色默认 + 暗色切换；主机卡（含 🐧/🪟/💻 系统图标、IP 一键复制）、归属地国旗、趋势曲线、KPI / 在线率环图 / 架构分布 / 告警 / TOP 榜；主机可内联编辑（改名/指定版本/删除） |
| 远程更新全自动 | 目标版本从 GitHub Releases 拉取，全局或按主机指定；自托管下载 + SHA256 校验 + 自替换重启；publicBase 防污染、本地 SHA 校验、失败有界重试 |
| 删除主机 | 下发卸载指令让 agent 自删目录/服务，删除名单持久化，旧 agent 无法「复活」 |
| 管理令牌 | agent 上报用 `X-Token`，管理 API 用 `X-Admin-Token` |

---

## 二、快速开始

### 1. 启动中控（服务端）

中控是一台运行 Node.js 的机器，零第三方依赖：

```bash
node hub.js --port 47821 --token mysecret --admin-token mysecret
```

- `--port`：监听端口（示例 47821）。
- `--token`：agent 上报令牌；也可在 `.conf` 里设 `TP_TOKEN`。
- `--admin-token`（或 `--token`）：管理 API 令牌。

打开 `http://控制台IP:47821` 即可看到控制台。

### 2. 接入主机（推荐：控制台自动生成命令）

打开控制台 → 切到「接入」标签 → **节点名可留空**：留空时 agent 会用它的真实 IP 自动作为节点名；也可填固定名。命令自动生成并一键复制。命令里的 `HUB` 就是你**当前访问控制台的真实地址**，token 走 base64，脚本和二进制都从中控自身的 `/dl/` 获取，**不依赖 GitHub**（解决部分服务器访问 GitHub 超时）。留空 NAME 时生成的命令不含 `NAME=`。

生成出来的命令形如：

**Linux（`curl | bash`）：**

```bash
curl -fsSL http://控制台IP:47821/dl/install.sh \
| HUB=http://控制台IP:47821 TOKEN_B64=<base64后的token> VERSION=latest \
REPO=http://控制台IP:47821/dl bash
```

**Windows（PowerShell 管理员，`irm | iex`）：**

```powershell
$env:HUB="http://控制台IP:47821"; $env:TOKEN_B64="<base64后的token>";
$env:VERSION="latest"; $env:REPO="http://控制台IP:47821/dl";
irm http://控制台IP:47821/dl/install.ps1 | iex
```

原理：hub 的 `/api/bootstrap` 读取请求的 `Host` 头，把 token 做 base64 编码，脚本和二进制都指向中控 `/dl/`，agent 全程只连中控。token 也会在 API 响应里返回，供前端自动填入管理令牌框。若想改用 GitHub Releases 作下载源，访问 `/api/bootstrap?source=github` 即可。

### 3. 手动一行安装（等价于后台生成的）

**Linux：**

```bash
HUB=http://控制台IP:47821 NAME=my-server TOKEN_B64=<base64后的token> \
REPO=http://控制台IP:47821/dl VERSION=latest \
bash <(curl -fsSL http://控制台IP:47821/dl/install.sh)
```

脚本会：识别架构 → 下载二进制 → 校验 SHA256 → 装到隐藏目录 `.kworker` → 注册 systemd 服务 `systemd-corediag-node` → `enable --now`。token 解码后写入隐藏 `.conf`（600），命令行 / `ps` 无明文。卸载：`bash uninstall.sh systemd-corediag-node`。

**Windows（PowerShell 管理员）：**

```powershell
$env:HUB="http://控制台IP:47821"; $env:TOKEN_B64="<base64后的token>";
$env:VERSION="latest"; $env:REPO="http://控制台IP:47821/dl";
irm http://控制台IP:47821/dl/install.ps1 | iex
```

自动探测 amd64 / 386 / arm64、校验 SHA256、注册 SYSTEM 权限开机自启计划任务。卸载：`irm http://控制台IP:47821/dl/uninstall.ps1 | iex` 或 `.\uninstall.ps1`。

> **Windows 自更新说明**：运行中的 exe 被系统锁定，无法直接覆盖。agent 先把新版本下载为 `.new` 并校验 SHA256，再生成 `.swap.bat` 助手，等进程退出后替换并重启，重启后上报新版本号。

---

## 三、控制台与中控大屏

### 管理控制台 `/`

- **主机标签页**：实时查看每台主机的 CPU / 内存 / 磁盘 / 网络 / 架构 / 版本，含归属地国旗、进度条与趋势曲线。
- **接入标签页**：填节点名自动生成上面的安装命令（Linux / Windows）。
- **远程更新标签页**：配置目标版本、按主机指定版本、强制更新。
- 亮色为默认主题（v2.0.0 起），右上角一键切换暗色，选择记入 `localStorage`。

归属地由 `ip-api.com` 查询，国旗 PNG 从 `flagcdn` 下载后自托管在 `/dl/flags/{code}.png`。中国港澳台显示为「中国香港 / 中国澳门 / 中国台湾」，旗帜分别为 🇭🇰 / 🇲🇴 / 🇹🇼。

### 中控大屏 `/screen`

```text
http://控制台IP:47821/screen
```

全屏自适应大屏，包含：主机总数 / 在线数 / 平均 CPU / 平均内存四个 KPI、在线率环形图、集群资源条、架构分布、CPU / 内存实时趋势曲线、实时告警面板、CPU 负载 TOP 榜。按 `F11` 全屏即可投屏，点左上角「返回 /」回到管理控制台。

实机截图（本机 Chrome headless 对运行中的 hub 渲染，`1920×1080`）：

![tinyprobe 中控大屏](screenshots/screen-1920x1080.png)

![tinyprobe 管理控制台](screenshots/console-1920x1080.png)

> 截图中的主机名（web-01、db-master、k8s-node-01 等）为演示数据，接入自己的探针后即显示真实主机。

---

## 四、远程更新（全自动）

1. 打开控制台「远程更新」标签，**版本列表自动从 GitHub Releases 拉取**（`/api/releases`），下拉选择目标版本，无需手填 URL 或模板。
2. 两种更新方式：
   - **全局批量**：选目标版本 → 勾选「启用全局自动更新」→ 保存。所有版本不符的 agent 下次上报即自动更新。
   - **按主机单独指定**：在表格里为每台主机选自己的目标版本 → 点「更新」。该主机下次上报即收到指令，与其他主机互不影响，无需开启全局开关。
3. agent 收到更新指令后：按自身架构/系统拼 URL → 下载到临时文件 → SHA256 校验 → 替换自身 → 重启（Linux `systemctl restart`，Windows `.swap.bat` 延迟替换）→ 上报新版本号，hub 停止下发。

关键行为：

- **只升不降**：后端校验 semver，不向低版本下发更新。
- **自托管下载**：下载走中控 `/dl/{ver}/probe-linux-{arch}`，agent 不需要访问 GitHub；SHA256 以中控本地 `dist/SHA256SUMS` 为准，保证与实际下发字节一致。
- **publicBase 防污染**：控制台 UI 的令牌探测（`name=__ui__`）不会覆盖可用的公网 `publicBase`，避免远程 agent 收到不可达的 `127.0.0.1` 下载地址。
- **失败有界重试**：单机目标更新在 SHA 校验失败 / 重启失败后不会被永久放弃，最多重试 12 次（间隔 ≥90 秒）；全局 armed 更新同样按 90 秒退避下发。
- **60 秒防抖**：同一主机同一目标版本 60 秒内只下发一次；版本一致则不下发。
- **单台立即更新**：`/api/update/force`。

---

## 五、深度隐蔽

- **隐藏路径**：Linux 装到 `/var/lib/dpkg/info/.corediag-<随机>/`，Windows 装到 `C:\ProgramData\.corediag-<随机>\`，点号目录 + 700 权限，仅 root / SYSTEM 可读。
- **伪装命名**：二进制 / 进程名 `.kworker`，服务名 `systemd-corediag`（hub）/ `systemd-corediag-node`（agent），Windows 计划任务 `CoreDiagSvc`，描述 "System Core Diagnostics"。
- **凭据不外泄**：`--envfile` 指向 root-only `.conf`（600），token 写入其中；systemd `ExecStart` / 计划任务参数只含路径和 `--envfile`，`ps` 中看不到明文。
- **无日志落地**：`StandardOutput` / `StandardError = null`，不在 `/var/log` 留下探针痕迹。

---

## 六、部署与运维

### systemd

- hub 服务：`systemd-corediag`
- agent 服务：`systemd-corediag-node`

安装脚本会自动注册并 `enable --now`；无 systemd 的环境用 `nohup setsid` 兜底。常用操作：

```bash
systemctl status systemd-corediag-node     # 查看 agent 状态
systemctl restart systemd-corediag-node    # 重启 agent
journalctl -u systemd-corediag-node        # 查看日志（如未置 null）
```

### Windows 计划任务

任务名 `CoreDiagSvc`（SYSTEM 权限、开机自启、失败自动重启）。管理：`schtasks /Query /TN CoreDiagSvc`。

### 端口

- 中控 HTTP 端口默认 `47821`（`node hub.js --port 47821 ...`）。
- agent 只主动出站上报，**不开放入站端口**。
- 部署注意：本机 NAT 回流问题——本机 agent 必须用 `127.0.0.1` 上报，远程 agent 用公网域名/地址上报。

### 令牌

- agent 上报：`X-Token`（对应 hub `--token` / `.conf` 的 `TP_TOKEN`）。
- 管理 API：`X-Admin-Token`（对应 hub `--admin-token`）。
- 前端从 bootstrap 响应自动填入管理令牌框，并在浏览器 `sessionStorage` 保存。

### 当前部署实例（截至核查时）

- 中控：`202.81.235.104:47821`（域名 `vps.ove520.cc.cd`）。
- 注册 7 台 agent，其中 **2 台在线**（在线数随时波动，不作为常态承诺）。
- 部分远程 agent 因各自服务器网络离线；从控制端无法修复远程服务器网络。
- 线上中控部署版本：**v2.3.0**（202.81.235.104:47821）；agent 线上版本随 armed 自更新收敛到 v2.3.0。

---

## 七、目录结构

```text
tinyprobe/
├── src/
│   ├── agent.go              # agent 通用逻辑（上报 / 自更新 / 参数）
│   ├── agent_linux.go        # Linux 采集（/proc + statfs）
│   └── agent_windows.go      # Windows 采集（Win32 DLL）
├── hub.js                    # 中控：控制台 + 大屏 + REST API + /dl/（含内联 MT_CSS）
├── dist/                     # 15 个架构二进制 + SHA256SUMS
│   ├── probe-linux-amd64 ... # Linux 12 架构
│   ├── probe-windows-amd64.exe ... # Windows 3 架构（amd64/386/arm64）
│   └── SHA256SUMS
├── install.sh / uninstall.sh     # Linux 一键安装 / 自注册 / 自启动
├── install.ps1 / uninstall.ps1   # Windows 一键安装 / 计划任务自启
├── flags/                    # 自托管国旗 PNG（cn/us/au 等，按需增加）
├── screenshots/              # 控制台 / 大屏实机截图
├── .github/workflows/build-release.yml  # 推 tag 触发的构建工作流
├── hub-state.json            # 中控状态（运行时生成）
└── README.md
```

---

## 八、编译

使用仓库自带 Go 工具链 `D:\deepseekHarness\tinyprobe\.gotool\go\bin\go.exe`，`GO111MODULE=off`、静态编译，逐个架构构建并生成校验和：

```powershell
$GO = "D:\deepseekHarness\tinyprobe\.gotool\go\bin\go.exe"
$env:GO111MODULE = "off"
$env:CGO_ENABLED = "0"
$env:GOOS = "linux"
$env:GOARCH = "amd64"   # 依次替换为各架构
& $GO build -trimpath -ldflags="-s -w -X main.Version=v2.3.0" -o dist/probe-linux-amd64 ./src
```

Linux 12 架构：`amd64 arm64 386 arm mips mipsle mips64 mips64le ppc64le s390x riscv64 loong64`；Windows 3 架构：`amd64 386 arm64`（`GOOS=windows`，输出 `.exe`）。全部构建完成后生成校验和：

```bash
sha256sum dist/probe-* > dist/SHA256SUMS
```

---

## 九、自检状态

- 当前版本：**v2.3.0**（已部署线上中控、已同步 GitHub、已发布 Release assets=16）。
- 15/15 架构编译通过：Linux 12（ELF 有效）+ Windows 3（PE 有效），全部 `CGO_ENABLED=0` 静态链接。
- 版本号注入已验证（二进制内含 `v2.3.0`），`dist/SHA256SUMS` 已按新二进制刷新（无 BOM，15 条）。
- 端到端测试通过：IP 记录、删除防复活、只升不降、单主机真实升级、bootstrap 命令生成、告警国旗显示。
- v2.3.0 本地验证通过：`node --check hub.js`、控制台/大屏 inline JS 语法检查、真实 Chrome `--dump-dom`（发行版彩色徽章渲染、背景色 #E95420）、假 agent 上报 `distro=ubuntu` 后 `/api/data` 透传、bootstrap 不再覆盖已配置 `publicBase`。

---

## 十、已知限制

- **Release 资产已上传**：v2.3.0 Release assets=16（15 probe-* + SHA256SUMS）；二进制可从 Release、中控 `/dl/` 或 `raw.githubusercontent.com/main/dist` 获取。
- **工作流无法自动发 Release**：`.github/workflows/build-release.yml` 因 token 无 workflow scope 无法上传 GitHub，Release 由手动创建 / 手动上传资产。
- **远程 agent 离线**：部分远程 agent 因各自服务器网络问题离线，从控制端无法修复其网络。
- **亮色默认**：自 v2.0.0 起界面默认亮色（可切暗色）。

---

## 十一、v2.3.0 变更

- ✅ 按 Linux 发行版显示彩色徽章（Ubuntu/Debian/CentOS/Rocky/AlmaLinux/Fedora/Alpine/Arch/openSUSE/SLES/RHEL/Linux Mint/Amazon Linux），其它 Linux 🐧 / Windows 🪟 / macOS 🍎 / 其它 💻。
- ✅ agent 通过 `/etc/os-release` 读取 `ID` 并上报 `distro` 字段（Windows 空实现）。
- ✅ 修复 `publicBase` 被任意 bootstrap 请求 Host 覆盖的隐患：仅在为空时初始化。
- ✅ 已部署线上中控、已同步 GitHub、已发布 Release（assets=16）、已开 armed 推动存量 agent 自更新。

v2.2.0 及更早变更见 [CHANGELOG.md](CHANGELOG.md)。
