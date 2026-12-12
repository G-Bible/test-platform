# test-platform

从 AL1S 的三个 Git 工作区和本仓库里的测试资产计算变更范围，按实际选中的文件执行。前端、Discord Worker、Python 和 Android 的冒烟、回归及专项测试都由本仓库维护。

## 安装与使用

使用 Node.js 24 和 Git。先按产品各自的锁文件安装前端和 Discord Worker 的构建依赖，再进入本仓库安装测试依赖。两套 Vitest 使用各自的锁文件，前端测试挂载产品实际使用的 Vue 实例。

```powershell
npm.cmd ci --prefix projects/al1s/frontend
npm.cmd ci --prefix projects/al1s/discord
```

以下示例从 AL1S 根目录调用同级的测试仓库。也可以通过 `--workspace` 指定 AL1S 根目录。每个任务在修改前记录一次起点。

```powershell
$cli = (Resolve-Path ..\test-platform\cli.mjs).Path
$task = node $cli begin --purpose '修改升级预检对迟到响应的处理' --json | ConvertFrom-Json
```

完成一轮修改后，先查看 `changes`、`reasons`、`jobs`、`gaps` 和 `warnings`。

```powershell
$plan = node $cli plan $task.id --json | ConvertFrom-Json
$plan | Select-Object changes,reasons,jobs,gaps,warnings | ConvertTo-Json -Depth 6
$run = node $cli run $plan.id --json | ConvertFrom-Json
node $cli report $run.id
```

## 只跑需要验证的范围

| 参数 | 覆盖范围 |
|---|---|
| `--suite frontend`、`--suite discord` | 各自的产品冒烟 |
| `--suite frontend-regression`、`--suite discord-regression` | 对应产品的全部日常回归 |
| `--suite frontend-deployment` | 前端历史发布制品、会话及 Nginx 等检查。单文件继续接受 `frontend-<文件名去掉 .test.ts>` |
| `--suite backend`、`--suite backend-regression` | Python 管理页冒烟、后端日常回归 |
| `--suite performance-batching` | 组件库存批量查询，用例只在这个专项里运行 |
| `--suite deployment-contracts`、`--suite deployment-logging` | 部署脚本、绘图工作流及日志保留 |
| `--suite legacy-unified-platform` | 旧版统一部署和测试构建配置 |
| `--suite android-unit`、`--suite android-regression` | Android JVM 冒烟、回归，可合并为一次 Gradle 任务 |
| `--suite p0-discord-worker` | 独立镜像与隔离 P0 服务的集成验证 |
| `--scenario upgrade.dialog`、`--scenario upgrade.client` | 升级弹窗，或弹窗和客户端一起验证 |
| `--scenario drawing.cleanup` | 绘图与任务历史共用的选择控件、分批清理和失败保留 |
| `--scenario discord.health`、`--scenario discord.startup` | 健康状态，或规则加载及启动生命周期 |

多个 `--suite` 和 `--scenario` 取并集。按文件和专项用例去重。不同参数分别命名，重名的实跑结果会提示覆盖缺口。使用 `node $cli --help` 查看可用场景。

- `plan` 对比任务开始和现在的文件内容，包括任务内提交、暂存、未暂存、未跟踪、删除、改名两端及子仓内部变化。缺少起点时，`plan --from-head` 用产品各仓当前未提交变化兜底。要识别外置用例变更，应使用 `begin` 记录起点。
- 已判定为简单功能修改时使用 `plan $task.id --simple`，仅审阅。纯 Markdown 或 rst 变更也仅审阅。点名测试时按指定范围验证。
- 同一任务内按文件选中的已登记 Vitest 用例，在相关输入和环境相同的条件下可以沿用既有证据。Python 和 Android 每次实跑。整套回归、发布检查以及存在本地环境文件的运行都重新执行。`reused` 与 `executed` 分开计数。强制复跑使用 `run $plan.id --fresh`，过期计划需重新选择。
- 要识别 Vitest 既有失败，在 `begin` 之后、修改之前先选择并执行对应回归套件。首份完整回执作为对照，后续按文件及用例名区分 `existing` 和 `new`。分类反映相对差异。

## Python 和 Android

Python 执行器依次查找本仓库的 `projects/al1s/python/.venv`、产品的 `backend/al1s-backend/.venv` 和 PATH 中的 `python`。在 Linux 的 Python 3.12 环境中，从测试仓库根目录按产品和测试锁文件安装依赖。

```sh
python -m venv projects/al1s/python/.venv
projects/al1s/python/.venv/bin/python -m pip install -r ../AL1S/backend/al1s-backend/requirements.lock -r ../AL1S/backend/al1s-backend/requirements-dev.lock -r projects/al1s/python/requirements-test.lock
```

绘图区域和细化区域两组 unittest 使用 PyTorch。若单独安装，计划和执行时都将 `AL1S_COMFY_TEST_PYTHON` 指向已安装这些依赖的解释器。其他用例由 pytest 在对应产品工作目录中执行。Windows 无法创建符号链接时，部署契约中的真实链接检查会使用本机已缓存的只读、断网 Python 容器，运行前请确认有权使用该环境。

Android 需要 JDK 17 或更高版本、Android SDK 36 和现有的 Gradle 8.13 离线缓存。优先使用 AL1S 的 `.tool-cache/gradle-8.13`，否则使用 PATH 上的 Gradle。Windows 下如 JAVA_HOME 不兼容，尝试 Android Studio 自带的 JBR。初始化脚本仅在测试任务中引入独立源码、JUnit 和 JSON 依赖。运行不会安装 APK 或连接设备。

```powershell
$plan = node $cli plan $task.id --suite backend --suite android-unit --suite android-regression --json | ConvertFrom-Json
node $cli run $plan.id
```

[选测规则](projects/al1s/native.mjs)保留迁出前的 29 个 CTest 套件名。后端按直接导入关系选文件，无法定位时补选冒烟与回归并报告缺口。修改 Android 产品代码时合并两组 JVM 测试，单独修改测试时只选所属组。按文件选中组件库存时会补上批量查询专项。数据库性能和网关运行时用例需要单独点名。跳过的用例、收集失败、方法缺失或重复都会在回执里标记为缺口。

## 发布与隔离验证

历史用例在 AL1S 前端目录中运行，读取相对于工作区的版本化制品。以下路径对应已核验的历史基线，在生成计划和执行时都要提供。缺少指定制品而跳过的用例会显示验证不完整。

```powershell
$env:AL1S_SESSION_BUNDLE = (Resolve-Path 'artifacts/image-search-framework-release/baseline/index.js').Path
$env:AL1S_IMAGE_SEARCH_BUNDLE = (Resolve-Path 'artifacts/image-search-framework-release/baseline/BotManagement.js').Path
$plan = node $cli plan $task.id --suite frontend-deployment --json | ConvertFrom-Json
node $cli run $plan.id
```

`p0-discord-worker` 使用本仓库的 Python/pytest 执行器和 [共用部署夹具](projects/al1s/python/deployment)。它需要单独授权的隔离 Docker 环境、已缓存的完整 P0 镜像、`AL1S_TEST_P0_STACK=1` 和 `AL1S_TEST_P0_DISCORD_IMAGE`。探针会启动临时服务、操作隔离库并清理测试卷，必须使用合成身份与非生产数据。

前端和后端容器冒烟由同级 AL1S 仓库的 `platform.ps1 test` 或 `platform.sh test` 入口调用，构建使用[前端配方](projects/al1s/frontend/Dockerfile)、[后端配方](projects/al1s/python/Dockerfile)和命名上下文 `verification`。常规产品构建只需产品仓库。

数据库、MQTT、S3、P0 和网关专项需事先准备并获准使用隔离环境。P0 旧版回滚单独检查 `AL1S_TEST_P0_ROLLBACK`。执行内核验证脚本会重建专用测试库。MAA 图像往返专项会清空隔离库中的测试表，只能在已核验的断网、临时存储容器内执行。Linux 发布契约和 RKNN 转换夹具分别在 `python/backend/fixtures` 和 `python/linux/burn-rknn`，转换所需的模型和工具包由隔离环境提供。

## 如何解读结果

| 状态 | 进程退出码 | 含义 |
|---|---:|---|
| ready / planned | 0 | 已记录起点或生成计划 |
| review-only | 0 | 按规则仅审阅，需要由开发者检查代码与 diff |
| passed | 0 | 计划内用例全部通过或有匹配的有效回执 |
| failed | 1 | 存在实跑失败，需同时查看覆盖缺口和既有失败 |
| incomplete / error | 2 | 必要用例缺失、环境未满足、跳过、输入变化或命令错误 |

所有命令均支持 `--json`。一份含缺口的计划仍可运行其中可执行的部分。若输入或平台版本变化，旧计划被拒绝。运行中的输入变化会使回执失效。计划失败时先看 `gaps`，测试失败时先看 `failures`。记录位于工作区的 `artifacts/test-platform/`，按编号读取。记录包含版本指纹和用例结果，复现原始代码还需要对应工作区内容。

## 维护和验证

[项目规则](projects/al1s/index.mjs)登记了跨组件行为，并从测试文件里的 `@product` 引用补充直接依赖。无法定位的前端或 Worker 变化回退到本组件的冒烟和回归，报告覆盖缺口。AL1S 的部分 Rust 测试继续通过 CTest 执行。复核 CTest 清单及其副作用后，才更新规则中的清单摘要。

在本仓库运行 `npm test` 验证平台自身。运行 `node tests/al1s-pilot.mjs ..\AL1S` 在临时目录比较升级弹窗与完整前端回归。等价改写应通过，旧设备响应、旧版本响应和永久禁用确认按钮应各自触发匹配的失败。结果在 AL1S 的 `artifacts/test-platform/pilot-*/summary.json`。测试使用模拟升级接口。

工作区内的计划和执行串行。进程被强制中止时，核对 `workspace.lock` 内的主机、进程号及开始时间，确认进程和子进程均已结束后再处理遗留锁。被中断的回执不能沿用。
