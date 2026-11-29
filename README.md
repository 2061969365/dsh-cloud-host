# dsh-cloud-host

在**翼龙面板（Pterodactyl）单公网端口**小主机上托管 DeepSeek Harness `dsh web` 的启动入口。

```
公网 0.0.0.0:$SERVER_PORT  →  Node 网关 (index.js)  →  127.0.0.1:<内部端口>  dsh web
```

`dsh web` 拒绝绑定 `0.0.0.0`（只接受具体网卡地址），所以不能把它直接暴露到公网端口。
这个网关自己监听公网端口，把 HTTP 与 `/api/remote.mux` 的 WebSocket 原样转发给 loopback 上的 DSH，
并重写 `Host` / `Origin` / `Referer`，让 DSH 的 Host 信任栅栏放行。

## 特性

- **单端口**：面板只分配一个端口即可，DSH 内部端口自动选空闲（默认 18787 起）。
- **零依赖**：只用 Node 内置模块。
- **自举运行时**：容器 Node 低于 24.9 时，自动下载 Node 24 到 `$DSH_HOME/runtimes` 并安装 `pnpm@11`；
  首次启动还会自动安装 `@deepseek-ai/dsh`，所以 Node 20/22 的 egg 也能直接跑。
- **令牌入口**：控制台打印带 launch token 的地址；`/` 无令牌时显示引导页而不是 401。
- **小主机控制台**：`/__host` 查看状态、启动/停止/重启、实时日志、手动清理。
- **资源护栏**：内存跟面板（`SERVER_MEMORY`）、磁盘默认 `auto`；RSS 超 95% 自动重启；定时清理临时文件。
- **适配翼龙**：读 `SERVER_PORT`；`DSH_HOME=/home/container/.dsh` 持久化；响应 `SIGTERM` 与控制台 `stop`。

## 部署

> 运行期要求：**网关宿主 Node ≥20**（本文件自身）；**DSH 子进程 ≥24.9**，低于此版本会自动下载 Node 24 补齐
> （仅 Linux 容器）。所以 Node 20/22 的翼龙 egg 可以直接用。

1. 面板新建 **Node.js** egg（Node 20/22 也能用：启动时会自动下载 Node 24 运行时），分配 **1 个公网端口**。
2. 服务器限制：**Memory 25600 MB**、**Disk 25600 MB**（25GB）。
3. 把 `index.js` 上传到 `/home/container`，Startup Command 设为：

   ```
   node index.js
   ```

4. 首次启动会自动安装 DSH（`DSH_AUTO_INSTALL=1`，默认开启）和 `pnpm@11`（插件管理用）。
   想自己管理依赖时设 `DSH_AUTO_INSTALL=0` 并在 `/home/container` 里 `npm install @deepseek-ai/dsh`。
5. 控制台出现：

   ```
   [host] dsh ready · 入口: http://<节点IP>:<端口>/ · 控制台: http://<节点IP>:<端口>/__host
   ```

   打开 `/__host`，粘贴 `$DSH_HOME/host-token` 的内容登录（面板 File Manager 可以看这个文件）；
   控制台里有「打开 DSH」按钮，点它进 UI。**token 不打印到日志**，需要临时在面板看就把 `PRINT_SECRETS=1`。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `SERVER_PORT` / `PORT` | `8080` | 公网监听端口（翼龙自动注入 `SERVER_PORT`） |
| `BIND_ADDR` | `0.0.0.0` | 网关绑定地址 |
| `DSH_INTERNAL_PORT` | `18787` | DSH 内部端口起点，占用则顺延 |
| `DSH_HOME` | `$HOME/.dsh` | DSH 状态目录（持久化） |
| `DSH_WORKSPACE` | `$HOME` | DSH 工作区 |
| `DSH_BIN` | 自动探测 | 指定 `@deepseek-ai/dsh/lib/bin.js` |
| `DSH_NODE_BIN` | `process.execPath` | 用指定 Node 跑 DSH |
| `DSH_AUTO_INSTALL` | `1` | 找不到 DSH 时自动 npm 安装 |
| `DSH_VERSION` | `latest` | 自动安装的版本 |
| `DSH_PNPM_VERSION` | `11` | 自动安装的 pnpm 版本（插件管理用） |
| `MEM_LIMIT_MB` | `SERVER_MEMORY` / `25600` | 内存软限制，DSH 堆上限取其 75%；`0` = 不限 |
| `DISK_LIMIT_MB` | `auto` | 磁盘软限制：`auto` 读 `SERVER_DISK`，没有则不设上限、只按剩余空间守；填 MB（如 `40960`）则固定 |
| `CLEAN_INTERVAL_MIN` | `30` | 定时清理间隔 |
| `TMP_TTL_HOURS` | `24` | `tmp/`、`attachments/v1/tmp/` 保留时长 |
| `CACHE_TTL_HOURS` | `168` | `cache/` 保留时长 |
| `LOG_TTL_HOURS` | `168` | `logs/` 保留时长 |
| `SESSION_TTL_HOURS` | `0` | `>0` 时才清理旧会话 |
| `DSH_TEMP_WARN_MB` | `8192` | 临时目录压力阈值 |
| `DSH_MIN_FREE_MB` | `5120` | 剩余空间压力阈值 |
| `AUTO_RESTART` | `1` | 崩溃自动重启（最多 5 次退避） |
| `DSH_OPEN_GATE` | `0` | `1` 时 `/` 自动带 token 跳转（等于公开执行入口） |
| `BASIC_AUTH` | 空 | `user:pass`，给全站加一层 Basic Auth |
| `HOST_TOKEN` | 空 | 覆盖控制台令牌（默认用 DSH launch token） |
| `DSH_EXTRA_ARGS` | 空 | 追加给 `dsh web` 的参数 |
| `LOG_FILE` | `$DSH_HOME/logs/host.log` | 网关日志文件；设为空字符串关闭 |
| `LOG_MAX_MB` | `10` | 日志文件上限，超过轮转为 `host.log.1` |
| `PRINT_SECRETS` | `0` | `1` 时把带 token 的入口地址打到**终端**（不进日志文件） |
| `DSH_PUBLIC_HOST` | 空 | 公网 `host:port`；设置后按 DSH 官方反代姿势启动（保留浏览器 Host + `--trusted-host`） |
| `DSH_ALLOW_ALL_BUILDS` | `1` | 往 profile 的 `pnpm-workspace.yaml` 写 `dangerouslyAllowAllBuilds: true`，让插件能跑构建脚本 |
| `DSH_ALLOW_BUILDS` | 空 | 逗号/换行分隔的额外 `allowBuilds` 条目，如 `dshmarket@https://codeload.github.com/.../tar.gz/<sha>` |

## 插件安装与 pnpm 构建脚本

pnpm 11 默认**拦截**依赖的 `preinstall/install/postinstall`，装带原生依赖或 git 来源的插件会报：

- `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`（git 依赖要跑构建脚本）
- `ERR_PNPM_IGNORED_BUILDS`（普通依赖有未审批的构建脚本）

网关启动时会自动往 `$DSH_HOME/profiles/<profile>/pnpm-workspace.yaml` 写入一个**幂等**的受管块：

```yaml
# managed by dsh-cloud-host: pnpm build-script policy for plugin installs
dangerouslyAllowAllBuilds: true
strictDepBuilds: false
allowBuilds:
  'dshmarket@https://codeload.github.com/dsh-market/dsh-market/tar.gz/<sha>': true
```

你原有的 `packages` / `nodeLinker` / `storeDir` 等键不会被改动。想收紧就把 `DSH_ALLOW_ALL_BUILDS=0`，
只列具体包到 `DSH_ALLOW_BUILDS`。注意 git 依赖**不能只写包名**，必须写完整解析路径或仓库 URL
（见 [pnpm allowBuilds 文档](https://pnpm.io/settings/build#allowbuilds)）。

## 令牌与安全模型

- **两个令牌，互不通用**：
  - `host-token`（`$DSH_HOME/host-token`，0600，首次启动生成并持久化）：登录 `/__host` 控制台。
  - DSH launch token（每次 DSH 启动变化）：换取 DSH 的 cookie，只能从控制台页面的「打开 DSH」拿到，
    或读 `$DSH_HOME/web-url.txt`（0600）。
- **日志里没有任何 token**：`host.log`、SSE、`last-exit.json` 全部打码；只有 `PRINT_SECRETS=1`
  才会把带 token 的地址打到终端（方便你在面板临时看一眼）。
- 公网 `/` 只显示粘贴 token 的输入框；`DSH_OPEN_GATE=1` 才会自动跳转（等于公开入口）。

## 日志与排障

- **面板 Console**：实时 `[host]` / `[dsh]` / `[clean]` 输出（只保留本次启动）。
- **控制台页面**：`/__host?token=...` 底部日志窗；或 `curl -N "http://IP:PORT/__host/api/logs?token=..."`。
- **持久文件**：`$DSH_HOME/logs/host.log`（默认 10MB 轮转，token 自动打码）。
- **上次退出原因**：`$DSH_HOME/last-exit.json`，含 reason、退出码、信号、运行时长、最后 80 行日志。
- **DSH 自身日志**：`$DSH_HOME/logs/`（`startup-*.log`、`crash-*.log`、`eventloop.log`）。

> 如果一直没出现 `dsh web: ...?token=`：先看 `[host]` 有没有 `Node runtime ready` 和 `pnpm installed`。
> Node < 24.9 时 `dsh` 入口会静默退出（exit 0，没有报错），新版网关会自动下载 Node 24 到
> `$DSH_HOME/runtimes/`；下载失败时设 `DSH_NODE_BIN` 或换 Node 24 的 egg 镜像。

服务“莫名其妙停掉”时按顺序查：

1. `$DSH_HOME/last-exit.json`：`reason` 是 `shutdown-SIGTERM` 说明是面板/系统发的停止信号；
   是 `dsh-crash` 则是 DSH 自己崩了；文件不存在说明整个容器被直接杀掉（多为 OOM 或节点故障）。
2. 面板 **Activity**：看是否有 stop/restart/suspend 记录或计划任务。
3. 面板资源图：停止前内存是否顶满 `Memory` 限额（4GB 很容易 OOM，exit code 137）。
4. 节点管理员：`grep <server-uuid> /var/log/pterodactyl/wings.log`，搜 `oom`、`137`、`disk`；
   `docker inspect -f '{{.State.OOMKilled}} {{.State.ExitCode}}' <container>`。

## 定时清理策略

> 翼龙的面板磁盘配额**不会注入容器**：`SERVER_MEMORY` 会注入，磁盘不会。所以 `DISK_LIMIT_MB` 默认 `auto`
> （读不到配额就不设软上限，只按真实剩余空间守）。把面板磁盘改成 40GB 后**不用改代码**；
> 想保留“用到 90% 就提前清理”的行为，再显式设 `DISK_LIMIT_MB=40960`。

每 `CLEAN_INTERVAL_MIN` 分钟执行一次，磁盘压力时自动升级为激进模式（TTL 除以 4）：

- `$DSH_HOME/tmp/`、`attachments/v1/tmp/`、`session-purge-trash/`：超过 24h 的文件
- `$DSH_HOME/cache/`、`logs/`：超过 7 天的文件
- 工作区顶层 `.tmp`、`.tmpdir`、`.staging-*`：超过 60 分钟
- `~/.npm/_cacache`：超过 2GB 时整目录清掉
- 压力下额外清理 `$DSH_HOME/tmp/dsh-subprocess-*`、`dsh-workspace-changes-*`、`dsh-ssh-*`（60 分钟）

**永不删除**：`sessions/`、`storages/`、`attachments/` 对象、`profiles/`、`spill/`（由 DSH 自己管理）。
附件对象是你的数据，只能自己在 UI 里删；网关只清 `attachments/v1/tmp/` 这类中转目录。
这些规则来自本机 `dsh-web` 项目的运维经验：spill 不持久化、workspace-changes 是会话临时目录、
subprocess 只在磁盘压力下按年龄清理。磁盘换成 40GB 也无需改代码；真被附件填满时先手动清附件。

## 本地 / CI 测试

```bash
npm install
SERVER_PORT=7300 DSH_HOME=$PWD/.dsh-home DSH_WORKSPACE=$PWD/.dsh-work \
  DSH_AUTO_INSTALL=0 bash scripts/smoke.sh
```

GitHub Actions（`.github/workflows/ci.yml`）在 `ubuntu-24.04` + Node 24 上跑同一套 smoke：
健康检查 → token 交换 → cookie 首页 → 反代状态 → 清理 → WebSocket 隧道 → 停止。

## 安全说明

- 网关只做固定 argv 的转发，不接受任何用户输入拼命令。
- DSH 始终绑定 `127.0.0.1`；公网只暴露网关。
- 默认不带 Basic Auth，靠 launch token 保护；公开机器建议再加 `BASIC_AUTH=user:pass`。
- 这是一个个人临时使用的小主机，不要在里面放生产密钥或不可替代的数据。
