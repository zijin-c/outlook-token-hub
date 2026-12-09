# Outlook Hub · 免登录令牌取件 & 45天自动保活中心

专为 `email----password----client_id----refresh_token` 格式的 Outlook / Hotmail 令牌号设计的自托管 Web 邮件面板，集成了**免登录直接取件**、**按导入时间 45 天自动刷新覆盖**、**项目分组标注**以及**账号密码登录与多设备云端同步**。

## 核心特性

- **免登录直接取件（多协议自动路由）**
  - 自动按令牌权限路由：优先 **Outlook REST API v2.0** → **Microsoft Graph API v1.0** → 自动回退 **IMAP XOAUTH2**
  - 支持收件箱、垃圾箱、全部邮件查看，自动识别 **4~8 位验证码（OTP）** 并支持一键复制
- **按导入时间独立计时，每 45 天自动刷新并覆盖**
  - 每个邮箱记录独立的导入时间（`importedAt`）、上次刷新时间与下次自动刷新时间（默认 **+45 天**，可在页面调整 1~89 天）
  - 到期后后台自动向微软换取新凭证，并将微软轮换返回的新 `refresh_token` **自动覆盖保存**，避免 90 天不活跃失效
  - 随时一键复制或下载覆盖后的最新 `email----password----client_id----refresh_token` 凭证（支持按项目分组导出）
- **项目分组与备注分类**
  - 支持自定义项目分组（如 `Claude`、`OpenAI`、`Cursor`、`AWS`）与 8 种颜色标识，导入时即可批量归组
  - 支持单号备注标注、搜索过滤及按分组导出
- **服务端持久保存 & 多设备同步登录**
  - 内置独立账号密码登录与 30 天持久化签名 Cookie（`scrypt` 加盐哈希存储，服务重启不掉登录）
  - 首次打开网页自助初始化管理员账号密码（也支持通过环境变量 `ADMIN_USER` / `ADMIN_PASSWORD` 预设）
  - 所有账号、分组、备注与最新凭证持久保存在服务端 `data/db.json`，电脑/手机等多设备登录同一账号即可实时同步
- **极简三栏现代 UI**
  - 支持浅色/深色主题一键切换，宽屏邮件列表 + 点开进入详情阅读视图

## 快速部署

### 方式一：Linux 服务器一键部署（无需 Docker，自动安装环境 + 开机自启）

在 Debian / Ubuntu / CentOS 服务器上直接执行这一条命令即可（重复执行可无损更新）：

```bash
curl -fsSL https://raw.githubusercontent.com/zijin-c/outlook-token-hub/main/install.sh | bash
```

部署完成后直接访问 `http://你的服务器IP:18742`，首次打开网页设置管理员账号密码即可。

### 方式二：Docker Compose 部署

```bash
git clone https://github.com/zijin-c/outlook-token-hub.git
cd outlook-token-hub
docker compose up -d --build
```

启动后访问 `http://你的服务器IP:18742`，首次打开网页即可设置管理员账号密码。

如需通过环境变量预设管理员账号密码，可编辑 `docker-compose.yml`：

```yaml
environment:
  - PORT=18742
  - TZ=Asia/Shanghai
  - ADMIN_USER=admin
  - ADMIN_PASSWORD=你的强密码
```

所有数据均持久化挂载在宿主机的 `./data/db.json`，重建容器或升级镜像不会丢失任何邮箱与最新令牌。

### 方式三：本地 Node.js 运行（需要 Node.js 18+）

```bash
npm install
npm start
```

访问 `http://localhost:18742`。

## 外部项目对接 API（`/api/v1/*`）

登录网页端后，点击左侧栏「**API 对接**」即可查看/复制持久化的 `API Key`（也支持在环境变量中设置 `API_KEY`）。
所有接口均通过请求头 `X-API-Key: <你的API_KEY>` 或 `Authorization: Bearer <你的API_KEY>` 鉴权。

| 接口 | 方法 | 说明 |
| --- | --- | --- |
| `/api/v1/groups` | `GET` / `POST` | 查询或创建专属项目分类目录（`POST` 默认幂等 `ensure: true`） |
| `/api/v1/mailboxes` | `GET` | 按 `?project=项目名` / `?status=active` 读取邮箱列表 |
| `/api/v1/mailboxes/allocate` | `POST` | **核心领号**：自动创建 `project` 分类，从池中领取（或指定）邮箱并**自动归入该项目目录** |
| `/api/v1/mailboxes/move` | `POST` | **移动分组**：将单个或批量已有邮箱移动到指定 `project`（不存在自动建组，传 `"__ungrouped__"` 移回未分组）；也支持 `PATCH /api/v1/mailboxes/:emailOrId` |
| `/api/v1/mailboxes/import` | `POST` | 批量导入邮箱并自动创建归入指定 `project` 目录 |
| `/api/v1/mail/list` | `GET` | 读取指定邮箱邮件列表（支持 `folder` / `from` / `subject` / `since` / `onlyCode`） |
| `/api/v1/mail/latest` | `GET` | 读取最新一封匹配邮件，直接返回提取好的 `code`（验证码）与 `actionLink`（验证链接） |
| `/api/v1/mail/wait` | `GET` | 长轮询等待新邮件（支持 `since` / `from` / `subject` / `onlyCode` / `timeout`），收到即刻返回 |

