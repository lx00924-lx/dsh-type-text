# dsh-type-text

DSH 用户插件：注册一个 `type_text` 工具，把一段文字打进**当前前台窗口**。
仓库：<https://github.com/lx00924-lx/dsh-type-text>

## 它做什么

- **每个字符用 `SendInput` + `KEYEVENTF_UNICODE` 注入键盘输入队列**：每个 UTF-16 码元发一对 down/up 事件，emoji 这种代理对就按两个码元连送，由系统自己拼。目标窗口收到的是 `WM_CHAR`。
- 中文 / 标点 / emoji 不依赖键盘布局和输入法状态；**完全不碰剪贴板**。
- 可选 `windowTitle`：按标题模糊（包含，忽略大小写）找窗口，切到前台并等 200 ms 再发键；不填就打给当前前台窗口。
- 可选 `pressEnter`：打完后补一个回车。

## 能力边界（写死在工具描述里，调用方能看到）

| 做 | 不做 |
|---|---|
| 把文字送进任意接受键盘输入的窗口 | 鼠标点击 / 拖拽 / 滚轮 |
| 一次可选的回车 | 其它快捷键、菜单、按钮 |
| 激活指定标题的窗口 | 读剪贴板、读屏幕、校验目标程序真的收到了 |
| — | UAC 提权窗口 / 锁屏 / 安全桌面（直接返回失败原因） |

**已知限制**：忽略注入输入的程序（多数游戏、部分受保护 / 沙箱窗口）一个字也收不到，而工具**检测不出来** —— 它只报告"发了什么"，不报告"对方收没收"。

## 实现

- `lib/index.js` 在 `apply()` 里 `ctx.tools.register(...)`，参数只有 `text` / `pressEnter` / `windowTitle`。
- 每次调用起一个 `powershell.exe -NoProfile -NonInteractive -STA -EncodedCommand <base64>` 子进程：
  - 参数以 base64 JSON 塞进脚本（避免引号 / 编码问题），文字只在内存里过，**不落盘**；
  - 切窗口：`SetForegroundWindow` 失败时先点一下 Alt（`keybd_event` VK_MENU 按下再抬起）拿到前台权限再切 —— Windows 的前台锁会静默拒绝后台进程抢焦点；
  - 打字：C# 里拼 `INPUT[]` 调 `SendInput`，每 50 字符一批、批间 8 ms；返回的事件数必须等于 `字符数 × 2`，少了直接报失败（不假装成功）；
  - 回车：`VK_RETURN` 的 down/up 一对，同样校验返回 2；
  - 安全桌面判据：`OpenInputDesktop` 拿不到 + 前台进程是 `consent` / `LogonUI` / `LockApp` 时直接失败；
  - 子进程只往 stdout 写一行 `RESULT <base64(JSON)>`。**为什么是 base64**：PowerShell 5.1 往被重定向的 stdout 写中文时用控制台代码页（GBK），JS 侧按 UTF-8 解码会得到乱码；base64 只含 ASCII，绕开整个编码问题。
- 不写日志文件、不碰 DSH 本体、不改任何官方包。

### 为什么不用剪贴板了

v0.1 用的是 `Set-Clipboard` + Ctrl+V：中文能进，但会**覆盖用户的剪贴板**且不能恢复（恢复有竞态）。
v0.2 换成 `SendInput` + `KEYEVENTF_UNICODE`，同样能打 Unicode，而且剪贴板完全不动 —— 实测调用前后剪贴板哨兵一字不差。

## 安装（profile）

插件目录本身不带 `dsh.bundle`，所以要三步：

1. 把本目录放到任意位置（自用可直接放 `~/.dsh/user-plugins-group/plugins/dsh-type-text`），
   在 `~/.dsh/profiles/web/package.json` 的 `dependencies` 加
   `"dsh-type-text": "link:<本目录绝对路径>"`（Windows 路径写 `C:/...` 或 `C:\\...` 都行）；
2. `~/.dsh/profiles/web/node_modules/dsh-type-text` 指到本目录（符号链接）；
3. `~/.dsh/profiles/web/cordis.patch.yml` 里插一行：

```yaml
- insert:
    - id: tool-type-text
      name: dsh-type-text
```

> id 不要和任何 bundle 里已有的 id 重复，否则 loader 会抛 `duplicate loader entry id`。

改完即可（`patchReload: live` 会读到新插的行；实测 status 从 `inactive` 变成 `absent`＝已挂载且无 Config 导出）。

## 已验证 / 未验证

- ✅ **真实工具链路**：前台是 msedge 时，由子 agent 调 `type_text`（`text=你好，这是插件测试 123`、`pressEnter=true`、`windowTitle=记事本`）→ 记事本内容用 `WM_GETTEXT` 读回 `你好，这是插件测试 123\r\n`，UTF-8 逐字节核对通过。
- ✅ **不碰剪贴板**：调用前塞哨兵 `CLIP-SENTINEL-2026`，调用后读回还是一字不差。
- ✅ **Chromium**：Edge 地址栏注入「中文注入 Chromium 测试」，截图确认落字。
- ✅ `pressEnter: false` 不产生换行；`true` 只多一个 `\r\n`。
- ✅ `windowTitle` 模糊匹配（子串、忽略大小写）；不填则打给当前前台窗口。
- ✅ 找不到匹配窗口 → 返回「没有找到标题包含「…」的窗口」，不做任何输入。
- ⏳ 未验证：UAC 提权窗口 / 锁屏（判据已实现，但没法主动制造安全桌面来测）。
- ⏳ 未验证：多显示器 / 高 DPI / 远程桌面下的窗口激活。
- ⏳ 未验证：emoji（代理对）在记事本里的落地（Chromium 侧没问题）。

### 踩过的三个坑（已修）

1. **output schema 不能写 `required: true`**：`dsh-tools` 的 JsonSchema 校验会报
   `unsupported JSON schema: schema.properties.chars.required is not supported on type "integer"`，
   整个插件 `fiberPhase: failed`。改成对象级 `required: ["chars", …]` 数组才对。
   （`parameters` 里那种逐字段 `required: true` 是另一套 ParameterSchema，可以照旧。）
2. **PowerShell 5.1 的 stdout 是 GBK**：`ConvertTo-Json` 输出的中文按控制台代码页写出，
   JS 按 UTF-8 解会变成乱码（错误信息里的中文全烂掉）。改成 PS 侧 base64、JS 侧解码。
3. **Windows 前台锁**：浏览器在前台时 `SetForegroundWindow` 返回 False，连
   `AttachThreadInput` 都抢不到；实测有效的是**先点一下 Alt 再切**。
