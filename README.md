# dsh-plugin-workbuddy

DSH (DeepSeek Harness) 的 WorkBuddy 国内版模型接入插件。

注册 `workbuddy` provider：

- 模型目录读自本机 WorkBuddy CLI 的产品配置缓存，含每个模型的倍率（含时段折扣）
- 选中 WorkBuddy 模型时，会话输入框旁显示剩余额度与可调的上下文长度
- **零 API Key**：用官方设备授权登录，浏览器点一次即可，令牌自动续期

## 登录（零 API Key）

```bash
dsh-plugin-workbuddy login    # 打印一个浏览器链接，授权后自动保存凭据
dsh-plugin-workbuddy status   # 查看登录状态与凭据位置
dsh-plugin-workbuddy logout   # 清除本地凭据
dsh-plugin-workbuddy models   # 打印当前解析到的模型列表
```

`login` 走 WorkBuddy 官方设备授权流程（`/v2/plugin/auth/*`），不需要 API Key，也不需要
WorkBuddy 桌面客户端保持运行。凭据默认存在 `~/.dsh/.dsh-workbuddy-connect/auth.json`，
过期前会自动用 refresh token 续期。

令牌按以下顺序解析：

1. **插件自己的登录凭据**（推荐，上面 `login` 写入的）
2. 环境变量 `WORKBUDDY_AUTH_TOKEN`
3. DSH 模型页的凭据输入框（引用名 `WORKBUDDY_AUTH_TOKEN`）
4. CLI 会话自动发现（兜底：读取本机已登录的 CodeBuddy/WorkBuddy CLI 会话）

> 第 4 条仅作兜底。CLI 会话目录里可能混有**其他产品渠道**的令牌，用它请求
> WorkBuddy 网关会被判为「非官方渠道」。如果遇到该错误，跑一次 `login` 即可。
> 新版桌面客户端还会把 `accessToken` 加密成 `{$wbEncrypted:1,envelope:...}`
> 存储，这类记录读不出来，兜底实际不可用——所以第 1 条的自愈能力是关键。

**访问令牌与刷新令牌的生命周期不同**（实测 30 天 vs 60 天）。`credentialState()`
把两者合并成一个 `expired` 状态，旧实现因此一见到过期的访问令牌就直接报
「无可用令牌」，退化到第 4 条兜底；现在会先用仍有效的 refresh token
调用 `/v2/plugin/auth/token/refresh` 自动续期并写回凭据文件，只有 refresh
token 也失效或刷新失败时才要求重新 `login`。

## 模型与倍率刷新

模型列表和倍率会在这些时机重新读取：

- 插件启用（`apply`）时
- 定时刷新（默认 60 秒，`catalogRefreshMs` 可调）
- 请求遇到目录里不存在的模型时
- 手动执行 `dsh-plugin-workbuddy models`

倍率（倍率 = 每次调用消耗的积分倍数）带时段促销，例如夜间折扣。插件在**每次读取
目录时按当前时间重算倍率**，所以跨时段不会显示旧价格；折扣生效时模型名会显示成
`GLM-5.2 ×0.395 (原价 ×0.79)` 这样的形式。

只有模型集或显示的倍率真正变化时才通知宿主刷新界面，避免无意义的重载；倍率变化同样会触发界面重绘，所以跨促销时段不会停留在旧价格。

## 安装

方式一（推荐）——插件页安装：

1. DSH → 插件 → 安装
2. 粘贴本仓库地址：`https://github.com/liangyi328/dsh-plugin-workbuddy`

方式二——命令行：

```
dsh plugin install github:liangyi328/dsh-plugin-workbuddy
```

无构建脚本，依赖由 pnpm 自动安装；装好后在插件页出现卡片，可随时开关。

## 配置（可选）

在 profile 的 `cordis.patch.yml` 里用 id-targeted 覆盖（`- id: llm-workbuddy / config: {...}`）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `scope` | `cli` | `cli` = 对话模型；`all` = 账户目录全部模型 |
| `multiplierInName` | `true` | 在模型名中标注倍率 |
| `catalogRefreshMs` | `60000` | 目录与倍率的刷新间隔（毫秒） |
| `rateLimitMinGapMs` | `700` | 两次请求的最小间隔，避免网关限流 |
| `rateLimitRetries` | `3` | 429 时的重试次数 |
| `channelRetries` | `2` | 遇到渠道校验失败（11128）时换令牌重试的次数 |
| `providerRetries` | `2` | 遇到上游模型服务不可用（HTTP 500 / 11134）时的重试次数 |
| `providerRetryAfterCapMs` | `20000` | 单次重试的等待上限（毫秒）；实际等待取服务端 `retry_after` 与此值的较小者 |
| `contextWindowStorePath` | `''`（~/.workbuddy） | 上下文长度选择的持久化位置；`off` 关闭持久化 |
| `loginAuthPath` | `''`（~/.dsh） | 登录凭据的自定义位置 |
| `debugLogPath` | 未设置 | 诊断日志文件；不设置则静默 |

## 说明

国内网关会以业务码 `11128`「非官方渠道」拒绝它判定为第三方客户端的请求，而 DSH
会把这个 `AUTH` 错误显示成「API 密钥无效」——令牌其实是有效的，换 key 无用。

实测（2026-11-06）网关只扫描 `system` / `developer` / `assistant` 角色的消息，
`user` / `tool` 不扫；且除了产品名，宿主系统提示词里的「@ 路径 / 工作区根目录」
说明段也会单独触发拦截。因此插件做两件事：

- 把 `DeepSeek` + `Harness` 的任意空白写法（含无分隔的 `DeepSeekHarness`）替换成
  中性表述，只改发给网关的文本，不改变工具名和参数；
- 把宿主的 `system` / `developer` 指令移到开头的 `user` 消息（模型仍会读到），
  另保留一条极简的中性 `system` 消息维持请求结构。

国际版插件**不做**这套降级：国际网关的 `11128` 是「首条消息必须是 system」，
规则正好相反。

## 上游模型服务临时不可用（11134）

网关偶尔会返回 `HTTP 500 / code 11134`，响应里带
`retry_policy: {"retry": true, "retry_after": 20}`，含义是某个上游模型 provider
短暂不可用，请稍后重试或换模型。这**不是** API Key 失效，也不是渠道拦截：
实测同一个模型几十秒后即可正常返回 200。

插件会按服务端给出的 `retry_after` 自动重试（`providerRetries` 次，单次等待不超过
`providerRetryAfterCapMs`），每次重发都换新的关联 ID，避免被当成重放。重试耗尽仍
失败时，错误信息明确写出「上游模型服务临时不可用」并提示换模型，不会再被误认成
凭据问题。

若某个模型持续不可用，在 DSH 里临时换一个模型即可；目录里的模型分属不同上游，
通常换一个就能继续。

## 跨 realm 令牌与 11102

桌面端的 auth 目录会同时存放多个产品的会话文件（本机实测有
`www.workbuddy.cn`、`www.workbuddy.ai`、`www.codebuddy.cn` 三种）。插件登录短暂失败时
会回退扫描这些文件；早期版本只按修改时间挑最新的一条，可能拿到**别的产品 realm**
的令牌，网关在该账号下查不到模型，于是返回 `HTTP 400 / code 11102`
`model [xxx] service info not found` —— 看起来像模型下线，实际是令牌串了渠道。

现在 `discoverSession()` 会按 `baseURL` 的主机名过滤：只接受 `auth.domain` 与该主机名
一致的会话（旧格式缺 `domain` 时按文件名判断）。适配器同时把 11102 与 11128 归为
同一类可恢复错误：刷新插件登录令牌后重发，错误文案也会明确说明这不是模型不存在。

已用插件登录的情况下，也可以在插件配置里设 `discoverCliSession: false` 彻底关闭回退。

## 兼容性

DSH `>=0.2.0-rc.2`（见 `package.json` 的 `dsh.engines`）。MIT License。
