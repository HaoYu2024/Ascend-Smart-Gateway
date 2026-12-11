# Node.js 便携运行时制作

仓库可选择提交一个 Node.js 可执行文件，让用户无需单独安装 Node.js。Windows 和 Linux 必须分别准备各自平台的官方 Node.js 发行包，不能跨平台复用。不要把安装器、压缩包或整个开发工具链提交到仓库。

## 大小与提交约定

GitHub 对单个普通 Git 文件的大小上限为 100 MiB。Node.js 可执行文件当前约 83 MB，低于此上限，可按需提交为：

- Windows：`dist/node-runtime/node.exe`
- Linux：`dist/node-runtime/bin/node`

若目标文件达到 100 MiB、仓库托管策略不允许，或需要同时发布多个版本，请将运行时留在本地或发布到制品库，并按项目约定使用 Git LFS。不要将超大压缩包改名后提交。

## Windows

1. 从 [Node.js 官方下载页](https://nodejs.org/en/download) 获取与目标机器架构一致的 Windows ZIP 发行包。生产环境固定使用经过项目验证的 Node.js 22.x 或 24.x 版本。
2. 解压到临时目录，确认包内 `node.exe` 版本和架构。
3. 在仓库根目录执行以下 PowerShell 命令：

```powershell
$runtimeStage = Join-Path $env:TEMP 'smart-gate-node-win'
Remove-Item -LiteralPath $runtimeStage -Recurse -Force -ErrorAction SilentlyContinue
Expand-Archive -LiteralPath .\node-v22.14.0-win-x64.zip -DestinationPath $runtimeStage
New-Item -ItemType Directory -Force dist\node-runtime | Out-Null
Copy-Item (Join-Path $runtimeStage 'node-v22.14.0-win-x64\node.exe') dist\node-runtime\node.exe
dist\node-runtime\node.exe --version
```

把 ZIP 文件名和解压目录改成实际下载的版本。启动脚本会优先使用 `dist/node-runtime/node.exe`，否则回退到系统 Node.js。

## Linux

1. 在目标 Linux 架构对应的环境中，从 [Node.js 官方下载页](https://nodejs.org/en/download) 获取 Linux tar.xz 发行包。x64 与 ARM64 构建不可互换。
2. 解压并验证二进制文件：

```sh
tar -xJf node-v22.14.0-linux-x64.tar.xz
mkdir -p dist/node-runtime/bin
install -m 0755 node-v22.14.0-linux-x64/bin/node dist/node-runtime/bin/node
dist/node-runtime/bin/node --version
```

3. Linux 启动脚本可优先调用 `dist/node-runtime/bin/node`，找不到时调用系统 `node`。打包前需检查交付目录包含该二进制并保留可执行权限。

## 发版检查

- 运行时版本必须符合 `package.json` 的 Node.js 最低版本要求，并通过项目测试。
- 只提交目标平台的运行时可执行文件，不提交下载缓存、SDK、npm 缓存和临时解压目录。
- GitHub Pages 只托管页面资源，不负责分发或执行 Node.js 后端运行时。
- 若在不同平台打包，分别记录 Node.js 版本、CPU 架构及 SHA-256 校验值。
