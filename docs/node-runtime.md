# Node.js 便携运行时与离线包制作

源码仓库不提交 Node.js 运行时、安装器或发行压缩包。Node 运行时体积较大且按操作系统/CPU 架构区分，`dist/node-runtime/` 已由 `.gitignore` 排除。请使用项目打包脚本制作自包含离线交付包，再通过 GitHub Release 附件、制品库或交付介质分发。

本项目没有 npm 运行依赖；离线包制作只需要准备对应平台的 Node.js 可执行文件，不需要联网运行 `npm install`。

## 准备 Node.js 运行时

从 [Node.js 官方下载页](https://nodejs.org/en/download) 获取与目标系统和 CPU 架构匹配的发行包。项目要求 Node.js 22.5.0 或更高版本，建议固定使用已验证的版本。Windows、Linux x64 与 Linux ARM64 的运行时不能互换。

### Windows

在 Windows 打包机解压官方 ZIP，并把 `node.exe` 放到本地忽略目录：

```powershell
$runtimeStage = Join-Path $env:TEMP 'smart-gate-node-win'
Expand-Archive -LiteralPath .\node-v22.14.0-win-x64.zip -DestinationPath $runtimeStage -Force
New-Item -ItemType Directory -Force dist\node-runtime | Out-Null
Copy-Item (Join-Path $runtimeStage 'node-v22.14.0-win-x64\node.exe') dist\node-runtime\node.exe
& .\dist\node-runtime\node.exe --version
```

按实际下载版本修改 ZIP 文件名和解压目录。

### Linux

在与目标架构匹配的 Linux 打包机准备运行时：

```sh
tar -xJf node-v22.14.0-linux-x64.tar.xz
mkdir -p dist/node-runtime/bin
install -m 0755 node-v22.14.0-linux-x64/bin/node dist/node-runtime/bin/node
dist/node-runtime/bin/node --version
```

ARM64 目标需下载 `linux-arm64` 发行包，并在对应架构环境中准备和验证。

## 制作自包含离线包

先准备好目标平台运行时，再从仓库根目录执行打包。脚本会生成 `local` 演示包和 `blank` 空白包，并把运行时复制到每个包的 `runtime/` 目录。交付包不含真实 `.env` 或 API 密钥。

### Windows x64

```powershell
$env:SMART_GATE_NODE_RUNTIME = (Resolve-Path .\dist\node-runtime).Path
$env:SMART_GATE_TARGET = 'win-x64'
& .\dist\node-runtime\node.exe .\scripts\package-dist.mjs
Remove-Item Env:\SMART_GATE_NODE_RUNTIME
Remove-Item Env:\SMART_GATE_TARGET
```

产物位于 `dist/ascend-smart-gateway-win-x64-<profile>-<版本>.zip`。用户在 Windows 目标机离线解压后运行 `install-local.cmd` 或 `install-blank.cmd`。

### Linux x64 / ARM64

在 Linux 打包机准备对应架构的 `dist/node-runtime/bin/node`，然后执行：

```sh
SMART_GATE_NODE_RUNTIME="$PWD/dist/node-runtime" \
SMART_GATE_TARGET=linux-x64 \
./dist/node-runtime/bin/node ./scripts/package-dist.mjs
```

ARM64 包将 `SMART_GATE_TARGET` 改成 `linux-arm64`，并使用 ARM64 Node.js 运行时。产物是 `dist/ascend-smart-gateway-linux-<架构>-<profile>-<版本>.zip`；目标 Linux 主机离线解压后执行 `./install-local.sh` 或 `./install-blank.sh`。

离线安装表示部署网关不需要目标机联网下载 Node.js 或 npm 依赖。若 `local` profile 要访问 OpenCode Zen 等上游服务，仍需目标环境具备相应网络连接并配置上游凭据；完全隔离网络环境应使用可访问的本地上游。

## 发布检查

- 每个目标系统和架构单独制作、验证离线包，不能交叉复用 Node 二进制。
- 在包内确认 `runtime/node.exe`（Windows）或 `runtime/bin/node`（Linux）存在并能输出版本。
- 记录 Node.js 版本、操作系统、CPU 架构与包的 SHA-256。Windows 使用 `Get-FileHash <zip> -Algorithm SHA256`；Linux 使用 `sha256sum <zip>`。
- 将离线 ZIP 放在 Release 附件或制品库，不要强制添加到源码仓库或 GitHub Pages 分支。
- GitHub Pages 用于托管网页静态资源，不能运行 Node.js 后端服务。
