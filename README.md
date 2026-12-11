# dsh-yonyou

用友「智能交付」账号接入的 DSH 插件：登录用友账号后，把平台模型接入 DSH，并按工作区管理知识库、技能与双层记忆。

## 功能

- **账号登录**：设备码登录（浏览器授权一次），登录态存在本机 `~/.dsh/yonyou/session.json`；
- **模型接入**：向宿主与每个 agent 组合注册 `yonyou` 模型路由（记忆插件等隔离子代理也可用），支持默认 / max 两档推理强度；
- **知识库**：从平台同步 Knowledge Pack（校验 sha256），按**工作区**绑定，绑定列表带版本与「已同步/待同步」状态；
- **知识检索**：`yonyou_knowledge_search` / `read` 提供有预算的证据卡检索，输出「来源对照」；
- **技能市场**：按分类浏览/搜索/下载平台技能，下载到公共缓存后按工作区部署；支持版本更新提醒；技能包详情在右侧抽屉只读展示；
- **BIP OpenAPI 集成**：按工作区保存地址/AppKey/AppSecret，写入统一接入文件（`.dsh/yonyou/openapi.env`），技能与模型侧工具直接读取，无需技能自行取 token；
- **双层记忆**：个人记忆（跨工作区）+ 项目记忆（单工作区），可编辑、可用 AI 修饰；
- **环境事实注入**：把当前工作区的知识库绑定、技能数量与两层记忆注入模型运行上下文；
- **可视化设置**：左侧栏「用友交付」页签 + 会话视图「用友交付」视图。

## 安装

插件以 Git 仓库形式分发，仓库根目录就是包目录。

### 命令行

```bash
dsh plugin --profile <你的 profile> add git+https://github.com/<你>/dsh-yonyou.git
```

### 界面

设置 / 插件 → 安装插件 → 从 Git 安装，填仓库地址：

```
https://github.com/<你>/dsh-yonyou.git
```

私有仓库需要 Git 凭据（SSH key 或带 token 的 HTTPS 地址）。

安装后重启 DSH，左侧栏出现「用友交付」入口。

## 配置

插件行由 `cordis.patch.yml` 注入，默认配置：

```yaml
config:
  port: 8735              # 首选端口；被占用时自动顺延到下一个空闲端口
  platformBaseUrl: https://aiimpl.yonyoucloud.com
  autoLogin: false
  contextWindows: {}      # 分模型上下文窗口上限档位，见下文
  knowledge:
    bases: []      # 启动时同步的全局知识库（可选）
    maxPacks: 5
    autoSync: false
```

网关只监听回环地址，默认端口 `8735`：如果该端口已被其它软件占用，插件会自动顺延到下一个空闲端口，面板会通过 Host 注入（`__DSH_YONYOU_GATEWAY__`，失败时回退同源 `/yonyou/gateway.json`）自行发现实际端口，不需要改客户端。`port` 只决定首选值，实际端口显示在「全局设置」里（只读）。

上面的 `config:` 是首次启动时的默认值。面板里保存的设置不会改写 profile 配置，而是写入 `~/.dsh/yonyou/settings.json`，下次启动时优先于 profile 配置生效；`contextWindows`、`platformBaseUrl` 等模型相关项保存后立即生效，不需要重启插件。

`knowledge.bases` 只是启动时的兜底同步；日常在「用友交付 → 知识库」里按工作区绑定。

`contextWindows` 是插件声明给 Harness 的分模型上下文窗口上限，形如 `{ "deepseek-v4.1-flash": 512000 }`；未列出的模型默认声明 256000 tokens（即面板与上下文监控里显示的 **256K**；档位按十进制取值，256000 会让 Harness 的十进制计量恰好显示 256K，实际比平台的 262144 真实上限少约 6K，属可接受的取舍），可在「用友交付 → 全局设置 → 模型上下文长度」里按模型上调，最高档 1M（1000000 tokens，低于模型的 1048576 真实上限）。保存后**立即生效，无需重启插件**；配置同时写入 `~/.dsh/yonyou/settings.json` 供下次启动使用。

## BIP OpenAPI 集成（按工作区）

需要调用 BIP OpenAPI 的技能（如 `iuap-c-openapi-integration`）依赖 BIP 环境的地址 / AppKey / AppSecret。集成**按工作区隔离**：在「用友交付 → 集成」页签为当前工作区填写 `base_url`、`app_key`、`app_secret`，可选 `tenant_id`。插件不要求技能获取 access_token，技能只需要这三个值。

保存后只影响当前工作区：

1. **工作区接入文件**：写入 `<工作区>/.dsh/yonyou/openapi.env`（0600），变量为 `YONYOU_OPENAPI_BASE_URL` / `YONYOU_OPENAPI_APP_KEY` / `YONYOU_OPENAPI_APP_SECRET` / `YONYOU_OPENAPI_TENANT_ID`。技能脚本、命令行与模型侧统一从这里读取，不必关心技能作者用了什么命名；
2. **兼容旧技能**：对该工作区已安装、含 `config.yaml` / `scripts/` / `.env.example` 的技能额外写入 `.env`（`API_BASE_URL` / `API_APP_KEY` / `API_APP_SECRET` / `YONBIP_TENANT_ID`，带 `# managed by dsh-yonyou` 标记，已有 `.env` 先备份为 `.env.dsh-backup`）；
3. **模型侧工具**：`yonyou_openapi_call` / `yonyou_openapi_status` / `yonyou_openapi_credentials`。SKILL.md 若向用户索要地址/密钥，模型会先调用 `yonyou_openapi_credentials` 拿到接入文件路径，再执行 `set -a; source <工作区>/.dsh/yonyou/openapi.env; set +a` 后运行技能脚本，不会把 appSecret 打印到对话；
4. **运行上下文**：已配置时会注入一行「BIP OpenAPI 已配置」，引导模型直接使用接入文件，而不是重复向用户索要。

凭证从 `~/.dsh/yonyou/openapi.json`（0600，按工作区分组）读取；接口只返回「是否已设置」，不返回明文；不会向宿主进程导出全局环境变量。`yonyou_openapi_call` 内部仍会按需用 AppKey/AppSecret 签名获取 access_token 并缓存在 `~/.dsh/yonyou/openapi-tokens.json`（0600）——这是插件内部实现，技能无需感知。

「测试连通性」会实际请求一次 access_token 校验地址与密钥；「同步到技能 .env（兼容）」强制重写旧技能 `.env`；「清除配置」只清除当前工作区并删除接入文件。

## 本地知识包（自建知识库）

除了平台知识库，也可以把本地资料整理成 Knowledge Pack 后手动导入。

**1. 用 `knowledge-pack-builder` 技能生成（全局技能，所有工作区可用）**

该技能由插件安装到全局技能目录 `~/.dsh/skills/knowledge-pack-builder`；在插件的「已下载/已安装」列表中，每个工作区都会显示它（标记「全局」，不可卸载）。流程：

```bash
# 资料转 Markdown 后放到 sources/normalized/，按主题写 wiki/
node .dsh/skills/knowledge-pack-builder/scripts/build.mjs \
  --dir ./my-kb --id my-kb --name "我的交付知识库" --revision 1
```

脚本会：给原文逐行加 `<a id="Ln"></a>` 锚点 → 生成 manifest.json 与 KNOWLEDGE.md → 校验引用 → 打包 `dist/<id>-r<rev>.zip`。

**2. 在插件里导入（左侧栏与会话视图都支持）**

「用友交付 → 知识库 → 导入本地包」：选择 ZIP（或填本地路径）→ 导入 → 勾选绑定到当前工作区；会话视图的「知识库」页签同样有该入口。
本地包带「本地」标记，可删除（删除时自动解除各工作区绑定）；同 id 新 revision 会作为新版本。

## 额度与用量

「用友交付 → 账号」页签（左侧栏与会话视图都有，余额/用量/申请预算都在这里）：

- **余额**：当前余额、今日消费、累计消耗/充值、剩余额度，以及所属账户（名称、类型、结算方式、预算策略、单人上限）；
- **近 30 天用量**：按日和模型列出 tokens 与金额，并给出合计；
- **申请预算**：金额可选（留空按上限）、用途分类（研发/实施/项目管理）、原因（≥11 个有效字符、≤500）；
  需要邮箱验证码的账号会显示「发送验证码」；提交后可在「我的预算申请」查看状态并撤回待审批申请；
- **平台模型解封**：当账号的平台模型调用被暂停时，可直接填写说明提交解封申请。

额度、用量与预算申请数据均通过用友账号的在线服务实时读取，插件不在本地保存账单数据；提交预算申请所需的邮箱验证码也由平台发送。

## 视觉（图片输入）

`yonyou` 路由下的**所有模型默认声明图片能力**：`adapter.js` 的 `resolveModel` / `listModels` 返回 `inputModalities: ['text', 'image']`，DSH 因此允许 `read_image`、截图等工具把图片交给这些模型。适配器会把图片块转成 OpenAI 的 `image_url`（`data:<mime>;base64,...`），工具结果里的图片则作为追加的用户消息发送。

已实测中转接受图文消息：`deepseek-v4.1-flash`、`DeepSeek-V4-Pro`、`GLM-5.3` 对同一张红底白框图都正确回答「红色」，响应含 `prompt_tokens_details.image_tokens`。若某个模型实测不支持图片，把它的 id 加进 `adapter.js` 的 `TEXT_ONLY_MODELS` 即可回退为纯文本；适配器属于服务端插件代码，改动需重启 DSH 生效。

## 登录方式与未登录行为

- **默认手动登录**：插件启动时不会自动打开浏览器；在「用友交付 → 账号」点「登录」才会发起设备码登录（配置项 `autoLogin` 默认 `false`，可在全局设置里显式开启自动登录）。
- **未登录时其它模型不受影响**：`/v1/models` 直接返回空列表并标记 `signedIn:false`，适配器据此不展示 yonyou 模型，不会触发登录流程；会话内切换其它模型、设置页的模型列表都能正常打开。
- **未登录时调用 yonyou 模型**：聊天接口立即返回 401「用友账号未登录」，不会挂起等待登录。

## 数据目录

| 内容 | 路径 |
|---|---|
| 登录态、密钥 | `~/.dsh/yonyou/{session,key}.json` |
| 面板设置（全局设置的持久化副本） | `~/.dsh/yonyou/settings.json` |
| 知识库缓存 | `~/.dsh/yonyou/knowledge/` |
| 技能缓存 | `~/.dsh/yonyou/skill/` |
| 记忆 | `~/.dsh/yonyou/USER.md`、`<工作区>/.dsh/yonyou/MEMORY.md` |
| OpenAPI 配置 | `~/.dsh/yonyou/openapi.json` |
| OpenAPI 工作区接入文件 | `<工作区>/.dsh/yonyou/openapi.env`（含 appSecret，0600，勿提交） |
| OpenAPI 令牌缓存（插件内部） | `~/.dsh/yonyou/openapi-tokens.json` |
| 错误日志 | `~/.dsh/yonyou/errors.log`（轮转：`errors.log.1`…`errors.log.3`） |

插件安装到各工作区的技能位于 `<工作区>/.dsh/skills/<技能名>`。

## 技能：缓存、已下载与工作区已有

- **缓存**：技能从市场下载后先写入公共缓存 `~/.dsh/yonyou/skill/`，下载一次即可供所有工作区使用；市场里的一个「技能包」可能包含多个技能目录，缓存会完整解压并记录它包含的目录；
- **已部署**：在「已下载」页签按技能包勾选后点「保存」，插件把这个包里的全部技能复制到当前工作区的 `<工作区>/.dsh/skills/`；取消勾选整包保存会统一移除包内全部技能；
- **本工作区已有**：工作区 `.dsh/skills` 中原本就存在的技能（例如旧版用友 Bridge 直接下载进去的），不依赖插件缓存。插件会把这些目录/单文件技能一并识别为「已部署」，在市场卡片上显示「已部署」而不是「未下载」；
- 对「本工作区已有」的技能点一次「保存」，插件会把它们纳入 `~/.dsh/yonyou/skills.json` 管理，之后可在页签里更新或移除；
- 若某个市场技能显示「已部署」但尚未缓存，可点「下载到缓存」把它纳入缓存，之后才能跟踪版本更新。
- 「已下载」页签按市场技能包聚合：一个包只显示一行，展开「详情」可看到包内技能；名称、简介和版本号取自市场卡片，与「市场技能」页签一致。早期下载的缓存会在打开面板时自动补齐名称和包内目录；技能包更新后若移除了某个技能，其旧目录也会一并清理。

## 错误日志

插件运行期间被 `catch` 掉、面板上看不到细节的失败会写入滚动日志 `~/.dsh/yonyou/errors.log`（JSON Lines，一行一个事件），以后排查历史报错不必再复现。

- 覆盖范围：本地网关（`gateway.http` / `gateway.relay` / `gateway.models`）、模型转发（`adapter.*`）、BIP OpenAPI（`openapi.token` / `openapi.call` / `openapi.config` / `openapi.env`）、登录（`auth.login`）、技能与知识库同步（`skillmarket.*` / `knowledge.sync`）、插件激活（`activation.gateway`）等。
- 每条含 `at`、`scope`、`message`、`error.stack` 和上下文（工作区、模型、HTTP 状态、token 路径、请求 URL 等）。
- 敏感值（appSecret、access_token、signature、Authorization/Bearer、JWT 等）写入前已脱敏；文件权限尽力设为 600。
- 轮转：单文件上限 1 MiB，保留 `errors.log.1`…`errors.log.3`，总量不超过约 4 MiB；写日志失败不会影响插件运行。
- 同一错误 5 秒内只记一次，避免刷屏。

查看最近事件：

```bash
tail -n 50 ~/.dsh/yonyou/errors.log
```

## 安全

- 本地网关只监听 `127.0.0.1:<port>`（默认 8735，被占用时自动顺延）；
- 请求需通过 Host / Origin（DSH 页面自身来源或任意回环地址）/ `Sec-Fetch-Site` 校验，其它网页返回 403；
- 被拒绝的来源写入 `~/.dsh/yonyou/gateway-rejects.log`，便于排查；
- 账号凭据只保存在本机，插件不上传任何数据。

## 常见问题

- **面板提示「本地网关未响应」**：确认插件已启用；端口默认 8735、被占用时会自动顺延，实际端口见「全局设置」里的只读显示。若仍失败，查看 `~/.dsh/yonyou/gateway-rejects.log`（被拒绝的 Host/Origin 会记在这里）。
- **想排查历史报错**：先看 `~/.dsh/yonyou/errors.log`，网关、模型转发、OpenAPI、登录等失败连同上下文都在里面。
- **对话下方报「登录状态已过期」或技能页提示未登录**：在「账号」页签重新登录即可；插件不会直接显示英文/网页原文错误，若提示「上游连接超时」多为网络波动，可稍后重试。
- **思考模式报 `reasoning_content` 错误**：1.0.1 起会把历史 assistant 消息的 reasoning 原样回传；旧会话中已经缺失 reasoning 的历史仍可能触发，建议新开会话。

## 卸载

在 DSH 插件页卸载；如需彻底清理，删除 `~/.dsh/yonyou` 与各工作区的 `.dsh/skills`（按需）。

## 许可

MIT
