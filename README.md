# Philia-App-Yunzai

[TRSS-Yunzai](https://github.com/TimeRainStarSky/Yunzai) 的 [Philia](https://github.com/TRSSo/Philia) TypeScript 应用端插件，对标 [`philia-rs-app-gscore`](https://github.com/TRSSo/philia-rs-app-gscore) 提供全自动安装、配置预置、进程守护、崩溃熔断与在线插件管理，并基于 [`Yunzai-Philia-Plugin`](https://github.com/TRSSo/Yunzai-Philia-Plugin) 原生 Philia 协议完成无损多账号桥接。

## 核心特性

- **双运行模式（`managed` / `external`）**：
  - **托管模式（默认 `managed`）**：首次启动自动从用户所选单一仓库源（`github` / `gitee` / `gitcode` 或自定义地址，严格不跨源静默回退）克隆 `TimeRainStarSky/Yunzai` 与 `TRSSo/Yunzai-Philia-Plugin`，自动链接宿主 `philia`、安装依赖、预装 `preload_plugins` 并以幂等原子方式写入 `config/config/*.yaml` 与 `config/Philia.yaml`。
  - **外部模式（`external`）**：直接桥接至外部已运行且安装了 `Yunzai-Philia-Plugin` 的 TRSS-Yunzai 实例。
- **原生协议无损多账号桥接**：
  - 基于 `philia/connect`（支持 `Socket` TCP/本地套接字与 `WebSocket`，内置 HMAC-SHA256 / Bearer 访问令牌鉴权）将连接到当前应用端的每个上游实现端（ICQQ / NapCat / Milky / OneBotv11 / TTY 等）独立映射至 TRSS-Yunzai 的 `Bot[id]`。
  - 全量透传所有 Philia RPC API 请求（含异步长耗时操作确认）与 23 类消息/通知/请求事件，并在 Yunzai 启动或重连期间提供上限 256 条的内存事件缓冲队列。
- **跨平台进程守护与优雅退出**：
  - 自动探测 Redis 连通性、剥离 ANSI 控制符转发子进程日志并维护内存环形日志缓冲区（可通过 `/yunzai logs` 实时查看）。
  - 停止或重启时优先请求 Yunzai `GET /exit` 触发 `Bot.exitEvent()` 与 `redis.save()`，超时后在 Unix 按进程组（`-pid`）发送 `SIGTERM -> SIGKILL`、在 Windows 执行 `taskkill /T /F` 彻底清理子进程树。
  - 支持指数退避自动重启（`1s -> 30s`）、原生对接 TRSS-Yunzai `external` 守护协议（识别 `#停止` 退出码 `255` 正常停机、Windows `#重启` 退出码 `0` 原地无缝拉起），以及 `120s` 内连续崩溃 `5` 次自动熔断保护。
- **内置聊天管理指令（`/yunzai` 或 `/云崽`）**：
  - 高优先级（`-50`）拦截管理命令，即使下游 Yunzai 正在安装、已停止或触发熔断，仍可直接在聊天中查看状态、读取日志、安装/更新插件或恢复进程。

## 快速开始

在 `<Philia>` 工作区根目录下克隆并构建插件：

```sh
git clone https://github.com/TRSSo/Philia-App-Yunzai plugin/Philia-App-Yunzai
pnpm i
pnpm --dir plugin/Philia-App-Yunzai run build
```

随后可通过 `node . tui` 或 `Philia-WebUI` 可视化向导创建 `Yunzai` 应用端实例，也可在 `Project/App/Yunzai/config.yml` 中配置：

```yaml
id: 01JSRP00000000000000000001
name: Philia-App-Yunzai
plugin: Philia-App-Yunzai
command:
  prefix: "/"
  split: " "
yunzai:
  mode: managed
  bridge_type: Socket
  bridge_host: 127.0.0.1
  bridge_port: 2537
  masters:
    - "10001"
  yunzai_dir: Yunzai
  git_source: gitee
  server_port: 2536
  redis_host: 127.0.0.1
  redis_port: 6379
  auto_install: true
  preload_plugins:
    - miao-plugin
philia:
  name: Philia
  type: Socket
  role: Client
  path:
    - Impl/ICQQ
```

## 管理指令一览

仅 `yunzai.masters`、Philia `permission.owners` / `admins` 或群主/管理员可执行（前缀随 `command.prefix` 变化，支持 `/yunzai` 与 `/云崽`）：

| 指令 | 说明 |
| --- | --- |
| `/yunzai` 或 `/yunzai status` | 查看运行模式、桥接在线账号数、帧/事件统计、托管进程 PID/熔断状态与已安装插件 |
| `/yunzai start` | 启动托管 TRSS-Yunzai 进程（若已触发崩溃熔断则自动解除熔断并拉起） |
| `/yunzai stop` | 优雅停止托管 TRSS-Yunzai 进程 |
| `/yunzai restart` | 重启托管 TRSS-Yunzai 进程（外部模式下触发桥接重连） |
| `/yunzai logs [行数]` | 查看托管进程最近 N 行（默认 15，最多 50）日志输出 |
| `/yunzai plugins` | 查看已安装的 Yunzai 插件与内置预设插件列表 |
| `/yunzai install <名称或URL>` | 从所选 `git_source` 安装预设插件、`owner/repo` 或完整 Git URL 插件 |
| `/yunzai update [core\|all\|插件名]` | 更新 Yunzai 核心与桥接插件（`core`）、全部 Git 插件（`all`）或指定插件 |
| `/yunzai remove <插件名>` | 移除指定插件（`system` / `adapter` / `other` / `example` / `Philia-Plugin` 受保护） |

## 开发与测试

```sh
pnpm --dir plugin/Philia-App-Yunzai run build
pnpm --dir plugin/Philia-App-Yunzai run export-schema
pnpm --dir plugin/Philia-App-Yunzai test
```
