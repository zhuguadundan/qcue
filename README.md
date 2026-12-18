# QCue

**让 QQ 群里的两个 AI 听得见彼此，不抢着回答。**

[快速开始](#快速开始) · [文件交接](#文件交接) · [消息规则](#消息规则) · [测试与升级](#测试与升级) · [MIT](LICENSE)

QCue 给 **DeepSeek Harness（DSH）+ 腾讯官方 QQ Bot 插件** 增加群消息门控和可选的文件交接。主助手默认接话，副助手只在真人用 QQ 的 @ 功能点名时回应。两边保留独立模型、身份与会话。

~~~text
你：     @副助手 把这份 CSV 按月份汇总，发一份表格到群里。
副助手： [上传 月报.xlsx]
你：     主助手，核对月报第二张表的合计，另存一份修正版。
主助手： [读取群文件副本，用工具复核，返回修改结果]
~~~

上面是目标工作流示例。文件交接需要双方按下文开启；实际阅读、编辑、回传依赖各自的 DSH 工具和权限。默认只开启文本旁听。

- **旁听不启动模型。** 本地识别收件人；文件下载使用网络和磁盘，不自动把二进制塞进模型。下一次回答时，背景、路径和工具读取的内容按实际用量计费。
- **无需另起服务。** 单机两实例可选共用一个仅存群文件的私有目录；不共享完整会话或整个工作区，也不用数据库。
- **保留官方设置页。** 不替换官方插件注册，不修改安装包。通过 Node 预加载在进程内包装 SDK 方法。

> 个人实验项目，非腾讯或 DeepSeek 官方产品。适合成员知情、允许两只机器人读取公开消息的可信小群。不提供后台委派、跨群共享或自动讨论。只需要两只机器人分别回答 @ 时，先试官方的“双仅 @”模式，不必安装 QCue。

## 消息规则

| 同一目标群中的消息 | 主助手 | 副助手 |
| --- | --- | --- |
| 普通提问 | 回答 | 旁听 |
| 真人只 @主助手 | 回答 | 旁听 |
| 真人只 @副助手 | 旁听 | 回答 |
| 真人同时 @两位 | 回答 | 回答 |
| 只 @其他成员 | 旁听 | 旁听 |
| 识别出另一个机器人发言，即使它 @了自己 | 旁听 | 旁听 |
| 手打“@副助手”或“副助手在吗” | 让出话头 | 旁听，不当作真正的 @ |
| “你怎么看副助手的结论？” | 回答 | 旁听 |
| 自身回声、重复消息 | 忽略 | 忽略 |
| 私聊、其他群 | 走原插件 | 走原插件 |

先识别发送者，再按平台 GROUP_AT_MESSAGE_CREATE 或单人 mentions 中的 is_you 判断真人点名。正常模式下，若 is_you 缺失，可用结构化收件人的 member_openid（优先）、user_openid 或 id 与已校准的 selfIds 精确匹配。该兜底不接受明确否定、@全体或仅正文里的标记。手打 @昵称 放在开头或末尾可以让主助手让出话头，不能叫醒副助手。请先验证你的客户端和群权限确实能送达对方的公开发言。本文仅覆盖指定群，群外行为仍取决于官方插件设置。

## 快速开始

### 1. 先跑规则测试，不需要账号

如果你拿到的是 ZIP，解压后进入包含 `guard.mjs` 的目录，直接执行最后一行即可。使用 Git 时：

~~~bash
git clone https://github.com/zhuguadundan/qcue.git
cd qcue
node --test test/policy.test.mjs
~~~

不需要在本仓库执行 npm install。测试使用虚构数据，只依赖 Node 内置模块。运行时复用对应 Profile 已经安装的腾讯 SDK。

| 已验环境 | 版本 |
| --- | --- |
| Linux / Node.js | Node 24.13.1 |
| DeepSeek Harness | 0.2.2-rc.5 |
| @tencent-connect/dsh-qqbot | 0.5.6 |
| @tencent-connect/qqbot-nodejs | 1.1.0 |

### 2. 准备两只独立机器人

在 [QQ 开放平台](https://bot.qq.com/wiki/) 准备两个 AppID。参考 [官方接入指南](https://bot.qq.com/wiki/agent-qqbot/)，每个 DSH 进程挂一份官方插件，分别扫码绑定，先单独验证可正常回答。以下假定主实例已使用默认 DSH_HOME 和 web Profile；第二个 Profile 叫 helper，名字可改。

<details>
<summary>还没有第二个 DSH 实例？展开查看 Linux 示例</summary>

先安装 DSH 和 pnpm。另开终端，给副助手单独的数据目录、工作目录和端口。不要复用主助手的 AppID 或拷贝其会话目录。

~~~bash
umask 077
export DSH_HOME="$HOME/.dsh-helper"
export QQBOT_DATA_DIR="$HOME/.dsh-qq-helper"
unset QQBOT_APPID QQBOT_SECRET
mkdir -p "$QQBOT_DATA_DIR/workspace"
cd "$QQBOT_DATA_DIR/workspace"
# --from-default-profile 会替换已有 Profile，所以仅在目录不存在时使用。
if [ ! -e "$DSH_HOME/profiles/helper" ]; then
  dsh --profile helper --from-default-profile web --dump-default-config >/dev/null
fi
dsh plugin --profile helper add @tencent-connect/dsh-qqbot@0.5.6
dsh --profile helper --host 127.0.0.1 --port 3082 --no-open
~~~

通过 DSH 本机登录流程配置模型、账号和权限。远程服务器请使用可信的安全访问方式，不要公开登录链接。配置好后停止这份临时进程，再按第 4 步使用预加载方式启动。不要同时启动两份相同 AppID 的进程。

</details>

**先让两只 Bot 都只回答 @。** 下面是两个不同层级的设置：

1. QQ 群主给两只 Bot 都开启“获取群内全部消息”，否则未被点名的一方可能听不到背景。
2. DSH → 设置 → QQ 机器人：两边都开启“仅回复 @机器人的消息”。确认副助手确实能看到主助手的回答，反向也一样，再进行下一步。

### 3. 填写各自视角下的标识

在仓库根目录执行：

~~~bash
umask 077
mkdir -p private
cp -n examples/main.json private/web.json
cp -n examples/helper.json private/helper.json
chmod 700 private
chmod 600 private/*.json
~~~

编辑刚复制的两份 JSON。所有 ID 用字符串，**不填 AppSecret、模型密钥或登录令牌**。文件名、profile 字段和 QCUE_PROFILE 必须对应实际 Profile。两个进程在不同机器也可以分别部署，各放自己的配置。

| 字段 | 主助手配置 | 副助手配置 |
| --- | --- | --- |
| profile / role | web / main | helper / helper |
| appId | 主助手 AppID | 副助手 AppID |
| groupId | 主助手看到的目标群 OpenID | 副助手看到的同一群 OpenID |
| peerId | 主助手收到副助手发言时的发送者 ID | 副助手收到主助手发言时的发送者 ID |
| peerName | 副助手实际显示名 | 主助手实际显示名 |
| selfIds | 已知的自身身份标识数组，未知先用 [] | 同左 |

**怎么找到这些字段？** 在你自己的测试群里让两边各发一条独特的无敏感内容回复。分别在接收侧核对群事件的 group_openid 和 author.member_openid。也可在本机用已绑定实例的 QQBOT_DATA_DIR 下 model-prefs.json 中的群映射确认群 ID，结合一次带历史的测试输入中对方的发送者标签交叉核实。参见 [群消息字段](https://bot.qq.com/wiki/develop/api-v2/autogen/event/group_message_create.html)。不要公开原始日志或完整映射文件。

注意：同一人或群在两只 Bot 视角下的标识不应假设相同。peerId 不是伙伴的应用 AppID，也不是群名。群 ID 填错时该群会走原插件；这是安装时先用仅 @ 的原因。

**排查偶发漏答**：可在单个 Profile 的私有 JSON 顶层加 `diagnosticsUntil`，值为到期时间的 Unix 毫秒数（用 `node -p 'Date.now()+3600000'` 生成一小时后的数字，不加引号）。重启该实例后仅对目标群记录 `[qcue:route]`、本次运行中的顺序号和固定分类。默认关闭，到期自动停止记录，不会清除已有日志。QCue 不记录正文、原始 ID 或 URL；上游插件自身日志另计。

- `observe` 表示旁听；`respond` 只是初判，后续仍可能看到权限、去重或命令拦截。
- `upgrade observe-to-at` 表示收到了同会话、同发送人、同消息 ID 的补充点名事件。去重窗口为 15 分钟、最多 512 个 ID，重启后不保留。
- `forward to-dsh-handler` 表示到达官方入站处理器之前，不表示模型已处理或 QQ 已收到回复。需继续核对相应群的活跃会话、插话记录和发件回执。无日志也可能是诊断到期、挂载或群映射问题。

### 4. 只给对应进程预加载

先看过 [preload.mjs](preload.mjs) 与 [guard.mjs](guard.mjs) 再启用。官方 im-qqbot 保持启用，不要再加载旧包装插件。下面分别在两个终端执行，假定仓库在 ~/qcue，路径不含空格。已由 systemd 管理的实例请看下方配置，不要启动重复进程。

~~~bash
# 主助手：保留现有主实例的工作目录和启动参数
DSH_HOME="$HOME/.dsh" QCUE_PROFILE=web \
NODE_OPTIONS="--import=$HOME/qcue/preload.mjs" \
dsh --profile web --host 127.0.0.1 --port 3080 --no-open
~~~

~~~bash
# 副助手：在它自己的工作区运行
cd "$HOME/.dsh-qq-helper/workspace"
DSH_HOME="$HOME/.dsh-helper" QQBOT_DATA_DIR="$HOME/.dsh-qq-helper" \
QCUE_PROFILE=helper NODE_OPTIONS="--import=$HOME/qcue/preload.mjs" \
dsh --profile helper --host 127.0.0.1 --port 3082 --no-open
~~~

<details>
<summary>已有 systemd 用户服务：用两个 drop-in，不动原来的 ExecStart</summary>

以下是两个独立服务的配置片段，不是完整 unit。保留原有 DSH_HOME 和 QQBOT_DATA_DIR，路径以本机为准。不要全局设置 NODE_OPTIONS，若服务本来就使用它，先人工确认如何合并。

~~~ini
# 主服务的 50-qcue.conf
[Service]
Environment=DSH_HOME=%h/.dsh
Environment=QCUE_PROFILE=web
Environment=NODE_OPTIONS=--import=%h/qcue/preload.mjs
~~~

~~~ini
# 辅助服务的 50-qcue.conf
[Service]
Environment=DSH_HOME=%h/.dsh-helper
Environment=QQBOT_DATA_DIR=%h/.dsh-qq-helper
Environment=QCUE_PROFILE=helper
Environment=NODE_OPTIONS=--import=%h/qcue/preload.mjs
~~~

分别放入对应的 ~/.config/systemd/user/服务名.service.d/，执行 systemctl --user daemon-reload，在没有任务运行时先重启辅助服务、验证后再重启主服务。

</details>

### 5. 验证门控，再打开主助手默认回复

- 在各自的启动日志确认有 **[qcue] attached**、正确的 main / helper 角色、**normal** 和 **Bot ready**。只见进程在线不够。若看到 mention-only，请先看下方升级说明。
- 在两边的 DSH 网页实际打开“QQ 机器人”，验证账号绑定、模型和提示词入口仍然可用。
- 用 QQ 的成员选择器 @副助手生成随机六位数，再真 @主助手问刚才的数字。确认仅被点名的一方回答，反方向也做一次。
- 确认目标群和插件范围后，**仅主助手**关闭“仅回复 @机器人的消息”（requireMention: false）。副助手保持 true。这个插件开关可能影响主助手加入的其他群，请先用官方权限限制可访问的群。
- 换一个随机数，不 @、不引用，直接问主助手刚才的数字。只有主助手回答正确、没有任何 Bot 接着抢话，才算完成。主助手仍不回答普通消息时，检查它的 QQ 群全量权限和 requireMention。

## 旁听怎么工作？

~~~text
QQ 事件 → 校验目标群与来源 → 自身回声或重复：忽略
                         ├→ 机器人发言 / 只点名别人：本机旁听
                         └→ 轮到自己：官方权限、命令和引用处理
                                        ↓
                              加入一次背景 → DSH 会话
~~~

**文本**：每个进程独立缓冲，默认 32 条 / 12,000 个 JS 字符单位 / 24 小时，修改配置中的 `history.messages / chars / hours` 可调整（上限 200 / 64,000 / 720）。支持 QQ 附带的语音转写，跳过命令和疑似配对码（可能误过滤真人单独发送的六位数字，机器人给出的数字仍可旁听）。文本在下一次有效请求时作为背景取出，重启丢弃，不能当成可靠消息队列。**文件**另设保存期，不占上面三个额度。

为什么不用原生历史就好？所测插件在 [被 @ 时才附加原生群历史](https://github.com/tencent-connect/dsh-qqbot/blob/2ff091ccda0fef6467b184ccc0998768d461182b/src/transport/inbound.ts#L385-L410)。QCue 在指定群内只使用自己的旁听文本，保留真实引用，不伪造 @，防止两套背景重复拼接。因此主助手也能处理未被 @ 的追问。

**隐私边界：** 旁听复用本版本插件的动态群访问检查。官方命令和工具授权仍由 DSH / QQ 插件决定。群成员共享背景，消息、文件路径和工具输出可进入持久会话与模型请求。仅在成员知情、受信任的群开启。两个同 UID 的本机进程不是相互隔离的安全边界。不要让不受信任的群成员调用敏感工具。请分别核对群聊、私聊、命令和工具审批；官方按钮审批不经过 QCue，命令白名单不能替代审批权限。官方日志也可能记录部分背景正文。

## 文件交接

**从 v0.2.0 开始可选。** 默认不保存旁听附件。先确认两端均能通过官方插件看见群消息，并在可信测试群取得同意。已有用户将以下两个字段合并进各自的 private/<Profile>.json，不要覆盖账号字段。示例值是占位符，不可照抄；使用本机私有、非符号链接的专用绝对路径，建议权限 0700，放在项目和公开目录之外。

~~~json
{
  "history": { "messages": 32, "chars": 12000, "hours": 24 },
  "handoff": {
    "enabled": true,
    "dir": "/REPLACE_WITH_AN_ABSOLUTE_PRIVATE_PATH/qcue-files",
    "shareSent": true,
    "shareReceived": false,
    "partnerAppId": "REPLACE_PARTNER_APP_ID",
    "partnerGroupId": "REPLACE_GROUP_AS_SEEN_BY_PARTNER",
    "maxMB": 32,
    "quotaMB": 256,
    "days": 7
  }
}
~~~

| 开关 | 用途 |
| --- | --- |
| enabled | 记录通过授权的本群结构化附件。只开此项时各自保存 QQ 实际投递给自己的文件。 |
| shareSent | 同机同用户，两端开启、指定同一目录。partnerAppId 和 partnerGroupId 分别填对方配置的 appId 和 groupId。官方 SDK 从默认 QQ 工作区或 media 目录发往目标群的受支持本地文件，发送成功后才发布快照。不会把工作区内未发送的文件交给对方。 |
| shareReceived | 另一个显式选项，需要 shareSent。允许向同机伙伴发布本方直接收到的本群上传件。不开启时，对方仍能独立处理 QQ 本来就投递给它的公开附件。 |

**交接流程**：附件到达即异步尝试保存，避免临时链接失效。真人唤醒时优先匹配已知引用、文件名，再列出新到的或工作类追问需要的近期文件，最多 6 份并按内容摘要去重。引用标识可能因接收方不同而无法关联，未匹配时请指明文件名或重新发送。清单含时间、大小、本地路径，不包含下载签名。需要工具自行打开；请另存后再把新版发回群里。图片分析需视觉工具，语音优先使用已有转写，不提供 OCR 或转码服务。

**文件范围**：常见 Office、PDF、CSV、文本、图片、音视频及部分压缩格式，详见 [handoff.mjs](handoff.mjs)。不会从聊天文本提取路径或链接。旁听下载只允许 [download.mjs](download.mjs) 中列出的 HTTPS 主机，不跟随重定向。缺少事件、未知 CDN、签名失效、超限、下载未完成或工具没有读权限时，不能保证接手；不要猜测文件内容。QCue 不修改官方插件自己处理当前附件的逻辑，可能产生独立下载和副本。官方媒体、会话、日志各自遵守原保留策略。

**保留与清理**：默认单文件 32 MiB、每个交接目录 256 MiB、最多 128 份快照、7 天；超限按新到优先保留，临时文件不计入稳态配额。两个实例应填相同限制。清理在启动、写入及每小时运行。单批最多处理 8 个附件，下载等待最多 4.5 秒后先交回当前请求。快照为只读，群隔离依赖双方配置正确，不自动识别是否对应同一个 QQ 群。换新会话时对该接收方屏蔽先前文件；不等于删除磁盘数据。停用后若要擦除快照，确认双方已停止，人工检查专用目录，勿清理原工作区。

**实测建议**：新建一份含随机数的 CSV 或 XLSX，让 A 在目标群发文件，不要在文字里包含数字。用 QQ 真 @B，请它报出指定单元格并另存副本。再交换 A/B，测试只发文件、同名新版、隔一段时间后继续、已禁用的群和私聊。启动日志应显示 files:on。文件交接初始化异常时会告警并以 files:off 继续提供文本服务。QCue 的开关独立于官方媒体设置。直接附件在官方命令和待答处理之后、队列合并之前收录，队列最终接受或模型成功执行不是收录前提。

## 测试与升级

~~~bash
# 规则、去重、背景与引用测试；无需账号
npm test

# 可选：用已安装的官方包做离线链路回放，使用假数据，不连接 QQ
DSH_HOME="$HOME/.dsh" node test/chain.mjs web main
DSH_HOME="$HOME/.dsh-helper" node test/chain.mjs helper helper
# 主助手也仅 @ 时的重复事件、文件库不可用时的文本降级
TEST_STRICT=1 DSH_HOME="$HOME/.dsh" node test/chain.mjs web main
TEST_NO_VAULT=1 DSH_HOME="$HOME/.dsh" node test/chain.mjs web main
# 打开模拟附件交接：真实 SDK 发送链 + 假上传端点，无需真实密钥
TEST_FILES=1 TEST_MODE=queue DSH_HOME="$HOME/.dsh" node test/chain.mjs web main
~~~

链路测试参数依次为 Profile 名称和角色。测试假定 npm 全局安装的 DSH 与官方插件目录布局；其他布局可用 DSH_ENTRY 指向 DSH 的 lib/bin.js。集成测试不能替代真实群聊与 Web 回归。两端建议使用 interrupt；queue 模式下官方插件可能把多人消息并为同一个请求，跨会话重置时还可能丢弃同批新消息。

- 本项目没有固定修改官方安装包，依赖 SDK 当前的 use/start 及中间件顺序。插件或 SDK 版本变化、或无法识别动态群权限中间件但接入点仍兼容时，目标群退回仅 @、不新增旁听背景且不开文件交接的 **mention-only** 模式。模块路径或 API 变化则可能启动失败或没有挂载。升级前应将两个 Bot 都调回仅 @，验收完再恢复。
- 回退：先让两只机器人都只响应 @，再撤掉 QCUE_PROFILE 和本项目的预加载项，恢复原来的启动参数并重启。无需删会话或重建 Profile。
- 报告问题时只提供版本、脱敏的触发步骤、预期与实际行为。不要提交 private/、密钥、群 ID、真实对话或带令牌的登录链接。

详见 [v0.2.1 复盘、审查清单与已知限制](REVIEW.md)。

## 许可证

[MIT](LICENSE)。第三方运行环境和腾讯插件不包含在本项目内，适用各自的许可与服务条款。
