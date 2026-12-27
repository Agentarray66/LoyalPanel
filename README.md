# LoyalPanel

**本地优先的模型推理控制面板与 API 网关。** 一个 Node.js 进程提供暖石墨/金色/薄荷主题的单页控制台，同时把本机推理运行时包装成 OpenAI Chat Completions 与 Anthropic Messages 兼容接口。

> 本仓库只包含可公开的通用源码。真实模型、原生运行时、密钥、配置、日志、调优数据与本机截图全部排除；首次运行在本机生成所需数据。

## 功能

- **单一控制台**：总览 / 脉冲 / API 接入 / 密钥 / 设置 / 日志，导航在页面内定位，不加载第二套独立界面。
- **多模型工作台**：后端注册表区分 `llama`（GGUF/llama-server）与 `fermion`（Neutrino-2/fermion-research）后端；选择另一模型时先停止当前引擎，再加载该模型独立保存的参数。未安装对应权重/运行时的条目只做状态提示，不会尝试启动。
- **界面随模型切换**：Hero 标题、标签、模型 ID 与设置表单由当前后端 profile 驱动。llama.cpp 显示 GPU 分层、Flash Attention、线程、KV精度、采样与磁盘按需模式；Fermion 运行时只显示有效上下文、KV压缩模式、思考强度与自启动，并隐藏不适用的控件，不提交错误字段。
- **主视觉轨道**：六边形徽章内部有冰白、薄荷、琥珀三个发光质点。停止时三点静止在徽章内部；启动加载时平滑飞入三个共用屏幕法线轴的伪3D大圆；运行中持续绕轨并带很淡的同轨拖尾；停止或待命时平滑飞回内部。核心颜色、装饰环速度和亮度随状态过渡。
- **实时推理脉冲**：从 `llama-server` 原始输出解析阶段、近3秒生成速度与曲线、累计平均速度、本轮 tokens、上下文负载估算、当前任务进度与计时。只使用一条状态轮询和一条 SSE 日志流。
- **后端感知遥测**：Fermion 运行时没有 llama.cpp 的逐 token 日志时，显示运行时健康接口返回的有效上下文、KV 模式、解码速率与本轮用量；流式请求期间由网关统计输出增量估算速度，最终用 usage 校正。不保留提示词或回复正文。
- **硬件遥测**：GPU显存/利用率/温度/功耗、系统内存、CPU负载；每种数据只显示一次，GPU型号只在主视觉展示。数据来自本机运行时、`nvidia-smi` 与操作系统接口。
- **完整原始日志流**：从引擎、API网关和控制台日志文件按增量推送原文，支持搜索、类别筛选、暂停视图但后台继续接收、自动换行、单行检查器、复制当前视图与下载完整日志。
- **密钥与接入**：首次启动生成独立 API Key，可在面板创建、命名、复制、轮换与撤销；显示 OpenAI/Anthropic base URL 和模型别名。具体接口见 [API 文档](docs/API.md)。
- **采样与运行时设置**：上下文、GPU层数、线程、Flash Attention、KV缓存精度、温度/Top-P/Top-K/Min-P/存在惩罚；可选磁盘按需模式与空闲卸载（取决于推理运行时是否支持对应参数）。
- **Windows 桌面辅助**：`start.cmd`、`stop.cmd`、`status.cmd`、隐藏启动脚本和运行时“保持唤醒”开关；后者只请求当前会话保持系统/屏幕唤醒，不修改电源计划。

## 项目结构

```text
public/                 无构建步骤的前端：HTML / CSS / 原生 JS
  index.html            单页控制台
  app.js                状态轮询、设置、密钥、API 接入
  hero-orbit.js         三态大圆轨道控制器
  pulse.js              推理/硬件遥测与 SSE 日志客户端
  styles.css / pulse.css
src/
  gateway.cjs           回环监听的控制面 + API网关
  engine.cjs            推理运行时子进程管理
  config.cjs            通用默认值与配置校验
  model-registry.cjs    模型目录、能力/可用性、各后端独立配置与选择
  keys.cjs              API Key 生成、摘要比较、轮换
  anthropic.cjs         Anthropic ↔ OpenAI 请求/响应/流式适配
  logstream.cjs         SSE 原文日志流
  launcher.cjs          后台启动/停止/状态
  awake.cjs / awake-helper.ps1
docs/API.md             面板与兼容 API 说明
tests/unit.test.cjs     无模型、无网络、无真实密钥的单元测试
config.example.json     脱敏示例配置
```

`data/`、`runtime/`、`models/`、`logs/` 与 `test-results/` 不存在于版本控制中，运行时按需创建。

模型选择与每个后端的独立设置保存在本机 `data/models.json`（不提交）。旧版 `data/config.json` 仍作为 llama.cpp 模型配置兼容保存；切换模型不会把某后端的字段写入另一后端。Fermion 运行时状态放在 `data/fermion`。

## 环境要求

- Node.js **20 或更高版本**。
- 从源码运行面板和网关不依赖第三方 npm 包，无需 `npm install`。
- 要实际启动推理，需要自行提供兼容的模型权重与 `llama-server` 原生运行时（含所需的 CUDA/运行库 DLL）。它们不随本仓库分发。
- 可选的 Neutrino-2 后端需要自行安装 `fermion-research` 官方运行时、兼容的 NVIDIA 驱动/cuBLAS 与 `neutrino-2-server.weights`。公开默认不指向任何个人目录；可用环境变量 `LOYAL_NEUTRINO_DIR` 指定模型目录、`FERMION_PYTHON` 指定隔离运行时解释器。Fermion 模型采用其自身许可证，需自行确认使用条款。
- `start.cmd`、隐藏启动、`taskkill` 进程管理以及保持唤醒辅助脚本面向 **Windows 10/11**。直接执行 `npm start` 时，静态面板、网关与部分跨平台接口可在其它系统使用，但启动推理前请自行确认进程管理、路径和原生库是否兼容。

## 快速开始

```powershell
git clone https://github.com/Agentarray66/LoyalPanel.git
cd LoyalPanel
npm test
```

先准备自己的模型与运行时。默认查找项目根目录下的相对路径：

```text
models/model.gguf
runtime/llama-server.exe
```

可以从脱敏示例开始配置：

```powershell
New-Item -ItemType Directory -Force data | Out-Null
Copy-Item config.example.json data/config.json
npm start
```

打开 <http://127.0.0.1:8787/>。默认 `autoStartEngine=false`、`gpuLayers=0`、`diskMode=false`，代表不会擅自启动模型；配置好模型路径和运行时后，在面板「启动模型」或自行把 `autoStartEngine` 设为 `true` 并重启面板。Windows 也可用 `start.cmd` 启动后台进程并由 `npm run panel` 打开浏览器。

首次启动会创建：

- `data/config.json`：本机运行配置。
- `data/keys.json`：随机生成的本机 API Key，明文权限仅当前用户可读。**绝不提交。**
- `data/internal.json`：网关与推理运行时之间的随机内部密钥。
- `data/runtime.json`：受管进程 PID 等即时信息。
- `logs/`：运行时原始日志。**可能含路径、硬件信息或请求内容，绝不提交。**

也可以在首次运行前通过环境变量指定默认模型/运行时位置：

```powershell
$env:LOYAL_MODEL_PATH = 'D:\your-models\model.gguf'
$env:LOYAL_SERVER_EXE = 'D:\your-runtime\llama-server.exe'
npm start
```

环境变量用于创建初始默认值；若 `data/config.json` 已存在，请直接编辑该文件中的 `modelPath`、`serverExe`。示例配置中的相对路径会相对项目根目录解析。若移动了项目目录，请更新已保存的绝对路径或删除本机 `data/config.json` 让面板重新生成；不要为了上传而删除本机数据。

### 关于推理后端

网关调用兼容 `llama-server` 的参数样式启动子进程。基础对话/流式输出使用通用参数；`diskMode=true` 需要运行时支持 `--load-mode mmap`、`--cache-ram 0` 与 `--sleep-idle-seconds`，并且支持磁盘按需待命的引擎日志格式。不同模型架构、量化类型或定制补丁的运行时由使用者自行准备并遵守各自许可。面板的原文解析是启发式的：缺失某些日志行时遥测会保留上一条已知值并归零当前速率，不影响 API 转发。

## 测试

```powershell
npm test
```

单元测试只在系统临时目录创建生命短暂的测试密钥库，不读取真实 `data/`，不启动模型、不访问外网。涉及真实模型性能、GPU/CPU型号、PID、密钥指纹或本机日志的端到端记录仅用于本地验收，不属于公开仓库。

## 隐私与上传前检查

本项目按“源码可公开、运行数据只留本机”设计：

1. `.gitignore` 排除 `data/`、`logs/`、`runtime/`、`models/`、`test-results/`、环境文件、常见密钥/证书、模型权重、原生二进制与日志/追踪报告。
2. 公开默认配置不包含任何硬件型号、绝对用户路径、端口转发、GitHub token、API Key 或真实主机名。运行时才采集硬件遥测供本机面板显示；`/api/status` 不返回主机名。
3. 发布前仍应实际检查暂存区，而不是只相信 `.gitignore`：

```powershell
git status --short
git add -n .
git diff --cached --stat
git grep -n -I -E "loy_live_|gh[pousr]_|github_pat_|[A-Za-z]:\\\\Users\\\\|BEGIN (RSA|OPENSSH|EC) PRIVATE KEY" --cached
```

4. 若不慎提交真实密钥：立刻在面板/对应平台轮换或撤销，并用 `git filter-repo` 等工具清理历史后再公开；仅删除最新提交中的文件不足以消除历史泄露。
5. 公开仓库不需要、也不应包含 `.git/config` 里的凭据。推荐用 Git Credential Manager 或 `gh auth login` 在系统凭据库保存访问令牌，不要使用 `git remote set-url origin https://<token>@github.com/...`。

## 许可

本仓库未自动附带任何开源许可证。公开可见不等同于授予复制、修改或再分发许可；如需采用 MIT、Apache-2.0 等许可证，请由项目所有者在发布前选择并添加 `LICENSE`。第三方模型、CUDA、llama.cpp 及其他依赖仍受各自许可约束。
