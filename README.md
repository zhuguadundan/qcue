# QCue

**让 QQ 群里的两个 AI 听得见彼此，不抢着回答。**

[快速开始](#快速开始) · [消息规则](#消息规则) · [测试与升级](#测试与升级) · [MIT](LICENSE)

QCue 是给 **DeepSeek Harness（DSH）+ 腾讯官方 QQ Bot 插件** 用的轻量消息过滤器。平时主助手接话，用 QQ 的 @ 功能叫副助手。没轮到的那位暂存几条公开消息，等你问它时再把背景一起交给模型。

~~~text
你：     @副助手 随机给我一个六位数，只回数字。
副助手： 246810
你：     刚才那个数加一是多少？
主助手： 246811
~~~

第二句不用 @，也不用引用上一条。主助手能看到副助手的回答，但不会因为副助手说了一句话就启动新任务。以上对话是示意。

- **不需要路由模型。** 旁听分支只处理本地文本，当前消息不触发推理。下一次真正回答时，带入的背景按正常输入计费。
- **没有额外服务。** 两套 DSH 分别接收 QQ 群消息，不需要协调进程、数据库或共享会话文件。
- **保留官方设置页。** 不替换官方插件注册，不修改安装包。通过 Node 预加载，在进程内包装腾讯 SDK 的中间件注册和启动方法。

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

每个进程先识别发送者，再判断收件人。真正的 @ 依赖 QQ 事件类型、结构化标记和 SDK 的识别结果。名字只用于让主助手避让，不能冒充身份。若你的客户端或权限不能把对方的消息送达，本项目不会虚构消息或另建一条通信线路。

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

每个进程只管一个目标群。每次按需带入最近 **8 条**、合计约 **4,000 个 JS 字符单位**的旁听文本，读取时排除 **15 分钟**以前的内容。重启会丢弃未消费的缓存。当前实现按时间与长度截取，不判断语义相关性；下一次换话题也可能带入背景。

为什么不用原生历史就好？所测插件在 [被 @ 时才附加原生群历史](https://github.com/tencent-connect/dsh-qqbot/blob/2ff091ccda0fef6467b184ccc0998768d461182b/src/transport/inbound.ts#L385-L410)。QCue 在指定群内只使用自己的旁听文本，保留真实引用，不伪造 @，防止两套背景重复拼接。因此主助手也能处理未被 @ 的追问。

**隐私边界：** 旁听发生在官方业务中间件之前，不能用它替代访问控制。缓存取出后会作为背景发给模型，可能进入 DSH 的持久会话与后续推理。群内不同用户共享这份背景，不能隔离话题、私密内容或提示注入。只在可信、成员知情的群里部署，限制工具权限，不要把无人审批的敏感操作交给群聊。两套 DSH 目录也不等于操作系统沙箱。

## 测试与升级

~~~bash
# 规则、去重、背景与引用测试；无需账号
npm test

# 可选：用已安装的官方包做离线链路回放，使用假数据，不连接 QQ
DSH_HOME="$HOME/.dsh" node test/chain.mjs web main
DSH_HOME="$HOME/.dsh-helper" node test/chain.mjs helper helper
~~~

链路测试参数依次为 Profile 名称和角色。测试假定 npm 全局安装的 DSH 与官方插件目录布局；其他布局可用 DSH_ENTRY 指向 DSH 的 lib/bin.js。集成测试不能替代真实群聊与 Web 回归。

- 本项目没有固定修改官方安装包，依赖 SDK 当前的 use/start 及中间件顺序。插件或 SDK 版本变化但接口仍兼容时，目标群退回仅 @、不新增旁听背景的 **mention-only** 模式。模块路径或 API 变化则可能启动失败或没有挂载。升级前应将两个 Bot 都调回仅 @，验收完再恢复。
- 回退：先让两只机器人都只响应 @，再撤掉 QCUE_PROFILE 和本项目的预加载项，恢复原来的启动参数并重启。无需删会话或重建 Profile。
- 报告问题时只提供版本、脱敏的触发步骤、预期与实际行为。不要提交 private/、密钥、群 ID、真实对话或带令牌的登录链接。

## 许可证

[MIT](LICENSE)。第三方运行环境和腾讯插件不包含在本项目内，适用各自的许可与服务条款。
