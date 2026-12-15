/**
 * dsh-type-text —— 把一段文字打进当前前台窗口的 DSH 用户插件。
 *
 * 做的事只有一件：往「当前前台窗口」注入一段 Unicode 键盘输入（SendInput +
 * KEYEVENTF_UNICODE，每字符一对 down/up 事件），可选再按一次回车。
 *
 * 为什么是 SendInput 而不是剪贴板：
 *   v0.1 用的是「Set-Clipboard + Ctrl+V」，中文能进但会**覆盖用户的剪贴板**。
 *   SendInput + KEYEVENTF_UNICODE 把字符当作 VK_PACKET 注入键盘输入队列，目标窗口
 *   收到的是 WM_CHAR，中文/emoji 一样能进，而且完全不碰剪贴板。
 *   代价：少数程序（游戏、部分受保护的窗口）会忽略注入输入，且我们检测不到。
 *
 * 明确不做的事：
 *   - 不模拟鼠标点击 / 拖拽 / 滚轮 / 其它快捷键（只有文字和一个可选 Enter）。
 *   - 不读剪贴板、不读屏幕、不落盘任何输入内容、不写日志文件。
 *   - 不校验「目标程序真的接收了这段文字」—— 只报告发了什么。
 *
 * 实现：起一个 Windows PowerShell 5.1 子进程，用 -EncodedCommand 传脚本（避免任何引号/
 * 编码问题），参数以 base64 的 JSON 塞进脚本里，子进程只往 stdout 写一行
 * `RESULT <base64(JSON)>`。文字全程只在内存里过，不落盘。
 *
 * @module dsh-type-text
 */

import { spawn } from 'node:child_process'

/** 插件名。 */
export const name = 'type-text'

/** 需要 tools 服务来注册工具。 */
export const inject = ['tools']

const POWERSHELL = 'powershell.exe'

/** 单次调用最多等多久（毫秒）。 */
const TIMEOUT_MS = 30_000

/**
 * 生成要交给 PowerShell 的脚本。所有外部输入都通过 base64 JSON 传进去，
 * 脚本本身不含任何拼接进来的文字。
 * @param {{ text: string, pressEnter: boolean, windowTitle: string }} payload
 * @returns {string} PowerShell 脚本文本
 */
function buildScript(payload) {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')

  return `
$ErrorActionPreference = 'Stop'

$payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))
$p = $payload | ConvertFrom-Json

Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class TypeTextWin32
{
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    [DllImport("kernel32.dll")]
    public static extern uint GetCurrentThreadId();

    [DllImport("user32.dll")]
    public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct HARDWAREINPUT
    {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }

    // INPUT 在 x64 上是 40 字节、x86 上是 28 字节；联合体里必须留 MOUSEINPUT 才有正确尺寸，
    // 只放 KEYBDINPUT 会让 cbSize 算小，SendInput 直接拒绝。
    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT
    {
        public uint type;
        public INPUTUNION u;
    }

    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    private const uint INPUT_KEYBOARD = 1;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_UNICODE = 0x0004;

    private static INPUT KeyInput(ushort virtualKey, ushort scanCode, uint flags)
    {
        INPUT item = new INPUT();
        item.type = INPUT_KEYBOARD;
        item.u.ki.wVk = virtualKey;
        item.u.ki.wScan = scanCode;
        item.u.ki.dwFlags = flags;
        item.u.ki.time = 0;
        item.u.ki.dwExtraInfo = IntPtr.Zero;
        return item;
    }

    // 每个 UTF-16 码元一对 down/up；代理对（emoji）就按两个码元连着送，由系统自己拼。
    public static int SendUnicodeText(string text)
    {
        int size = Marshal.SizeOf(typeof(INPUT));
        int sent = 0;
        const int chunk = 50;
        for (int start = 0; start < text.Length; start += chunk)
        {
            int length = Math.Min(chunk, text.Length - start);
            INPUT[] batch = new INPUT[length * 2];
            for (int i = 0; i < length; i++)
            {
                ushort code = (ushort)text[start + i];
                batch[i * 2] = KeyInput(0, code, KEYEVENTF_UNICODE);
                batch[i * 2 + 1] = KeyInput(0, code, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP);
            }
            sent += (int)SendInput((uint)batch.Length, batch, size);
            System.Threading.Thread.Sleep(8);
        }
        return sent;
    }

    public static int SendEnterKey()
    {
        int size = Marshal.SizeOf(typeof(INPUT));
        INPUT[] batch = new INPUT[]
        {
            KeyInput(0x0D, 0, 0),
            KeyInput(0x0D, 0, KEYEVENTF_KEYUP)
        };
        return (int)SendInput((uint)batch.Length, batch, size);
    }

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool CloseDesktop(IntPtr hDesktop);
}
'@

function Emit($obj) {
    # 结果一律 base64：PowerShell 5.1 往被重定向的 stdout 写中文时用的是控制台代码页（GBK），
    # 直接写 JSON 会让 JS 侧按 UTF-8 解出乱码。base64 只含 ASCII，绕开整个编码问题。
    $json = $obj | ConvertTo-Json -Compress
    $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))
    [Console]::Out.WriteLine('RESULT ' + $b64)
    exit 0
}

function Fail($message) {
    Emit ([pscustomobject]@{ ok = $false; error = [string]$message })
}

# 顶层 try 保证任何异常都变成结构化失败，而不是让 JS 侧只看到空 stdout。
try {
    $needle = [string]$p.windowTitle

    if ($needle -ne '') {
        $candidates = @(Get-Process | Where-Object {
            $_.MainWindowHandle -ne 0 -and
            $_.MainWindowTitle -and
            $_.MainWindowTitle.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0
        } | Sort-Object { $_.MainWindowTitle.Length })

        if ($candidates.Count -eq 0) {
            Fail ('没有找到标题包含「' + $needle + '」的窗口')
        }

        $target = $candidates[0]
        $handle = [IntPtr]$target.MainWindowHandle

        if ([TypeTextWin32]::IsIconic($handle)) {
            [TypeTextWin32]::ShowWindow($handle, 9) | Out-Null
            Start-Sleep -Milliseconds 150
        }

        [TypeTextWin32]::SetForegroundWindow($handle) | Out-Null
        Start-Sleep -Milliseconds 200

        # Windows 的前台锁：后台进程直接 SetForegroundWindow 会被静默拒绝。
        # 实测有效的一招是先点一下 Alt（按下再抬起）拿到前台权限，再切。
        if ([TypeTextWin32]::GetForegroundWindow() -ne $handle) {
            [TypeTextWin32]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)   # VK_MENU down
            Start-Sleep -Milliseconds 30
            [TypeTextWin32]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)   # VK_MENU up
            Start-Sleep -Milliseconds 30
            [TypeTextWin32]::SetForegroundWindow($handle) | Out-Null
            Start-Sleep -Milliseconds 200
        }

        # 还不够就借前台线程的输入队列再试一次。
        if ([TypeTextWin32]::GetForegroundWindow() -ne $handle) {
            $fg = [TypeTextWin32]::GetForegroundWindow()
            $fgPid = [uint32]0
            $fgThread = [TypeTextWin32]::GetWindowThreadProcessId($fg, [ref]$fgPid)
            $currentThread = [TypeTextWin32]::GetCurrentThreadId()
            [TypeTextWin32]::AttachThreadInput($currentThread, $fgThread, $true) | Out-Null
            [TypeTextWin32]::SetForegroundWindow($handle) | Out-Null
            [TypeTextWin32]::AttachThreadInput($currentThread, $fgThread, $false) | Out-Null
            Start-Sleep -Milliseconds 200
        }

        if ([TypeTextWin32]::GetForegroundWindow() -ne $handle) {
            Fail '找到了目标窗口，但没能把它切到前台（被系统前台锁拦住）'
        }
    }

    $foreground = [TypeTextWin32]::GetForegroundWindow()
    if ($foreground -eq [IntPtr]::Zero) {
        Fail '当前没有前台窗口（可能锁屏了）'
    }

    $fgPid2 = [uint32]0
    [TypeTextWin32]::GetWindowThreadProcessId($foreground, [ref]$fgPid2) | Out-Null
    $fgName = ''
    try { $fgName = (Get-Process -Id $fgPid2 -ErrorAction Stop).ProcessName } catch { }

    if ($fgName -eq 'consent' -or $fgName -eq 'LogonUI' -or $fgName -eq 'LockApp') {
        Fail ('前台是 ' + $fgName + '（UAC 提权 / 登录界面），普通权限的模拟输入到不了那里')
    }

    # 安全桌面（UAC 亮起时）拿不到 input desktop，直接用这个当判据。
    $desktop = [TypeTextWin32]::OpenInputDesktop(0, $false, 0x0100)
    if ($desktop -eq [IntPtr]::Zero) {
        Fail '当前不在可交互桌面（可能是 UAC 安全桌面或锁屏），无法输入'
    }
    [TypeTextWin32]::CloseDesktop($desktop) | Out-Null

    $text = [string]$p.text
    $sent = [TypeTextWin32]::SendUnicodeText($text)
    $expected = $text.Length * 2
    if ($sent -ne $expected) {
        Fail ('键盘事件被系统拒绝：只送进去 ' + $sent + ' / ' + $expected + ' 个')
    }

    if ([bool]$p.pressEnter) {
        Start-Sleep -Milliseconds 120
        $enterSent = [TypeTextWin32]::SendEnterKey()
        if ($enterSent -ne 2) {
            Fail '回车事件被系统拒绝'
        }
    }

    $windowTitle = ''
    try {
        $windowTitle = (Get-Process -Id $fgPid2 -ErrorAction Stop).MainWindowTitle
    } catch { }

    Emit ([pscustomobject]@{
        ok         = $true
        chars      = $text.Length
        pressEnter = [bool]$p.pressEnter
        window     = [string]$windowTitle
    })
} catch {
    Fail $_.Exception.Message
}
`
}

/**
 * 起一个 PowerShell 子进程跑脚本，返回 stdout。
 * @param {string} script 脚本文本
 * @param {AbortSignal | undefined} signal 取消信号
 * @returns {Promise<string>}
 */
function runPowerShell(script, signal) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    const args = ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded]

    let child
    try {
      child = spawn(POWERSHELL, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      reject(error)
      return
    }

    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch { /* already gone */ }
      reject(new Error(`发键超时（${TIMEOUT_MS} ms 内没跑完）`))
    }, TIMEOUT_MS)

    const stop = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { child.kill() } catch { /* already gone */ }
      reject(new Error('调用被取消'))
    }

    if (signal) {
      if (signal.aborted) stop()
      else signal.addEventListener('abort', stop, { once: true })
    }

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => { stdout += chunk })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk) => { if (stderr.length < 4000) stderr += chunk })

    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', stop)
      reject(error)
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', stop)
      if (code !== 0 && !stdout.includes('RESULT ')) {
        reject(new Error(`PowerShell 退出码 ${code}：${(stderr || stdout).trim().slice(-600)}`))
        return
      }
      resolve(stdout)
    })
  })
}

/**
 * 解析子进程最后一行 `RESULT {...}`。
 * @param {string} stdout
 * @returns {{ ok: boolean, error?: string, chars?: number, pressEnter?: boolean, window?: string }}
 */
function parseResult(stdout) {
  const lines = String(stdout).split(/\r?\n/).filter((line) => line.startsWith('RESULT '))
  if (lines.length === 0) {
    throw new Error('PowerShell 没有返回结果行（脚本可能被系统策略拦住）')
  }
  const encoded = lines[lines.length - 1].slice('RESULT '.length).trim()
  try {
    return JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'))
  } catch {
    throw new Error('PowerShell 返回的结果行解不开')
  }
}

/**
 * 注册 type_text 工具。
 * @param context cordis 上下文
 */
export function apply(context) {
  context.tools.register({
    name: 'type_text',
    description: [
      'Type text into whichever window has keyboard focus, as if a person typed it.',
      'Mechanism: every character is injected as a Unicode key event (SendInput + KEYEVENTF_UNICODE), so Chinese, punctuation and emoji arrive as typed characters without touching the clipboard and without depending on the keyboard layout or the IME state.',
      'Use it when you must put text into a GUI input field, editor or chat window and writing a file or calling an API cannot reach that target.',
      'Do not use it when the target is a web page you can drive with browser automation, or when the job also needs a click, menu choice, scroll or shortcut other than Enter.',
      'Requirement: the target window must be in the foreground — pass windowTitle to bring one forward first. The tool activates it and waits ~200 ms before sending keys.',
      'A UAC prompt, lock screen or other secure-desktop window cannot receive these keystrokes, and the call fails with the reason.',
      'Limits: windows that ignore injected input (many games, some protected or sandboxed windows) receive nothing and this tool cannot detect that — it reports what was sent, not what the receiving app did with it.',
    ].join(' '),
    parameters: {
      text: {
        type: 'string',
        required: true,
        description: 'The exact text to type. Multi-line text is typed as-is, newlines included.',
      },
      pressEnter: {
        type: 'boolean',
        required: false,
        description: 'Send one Enter after typing. Default false; leave it false for multi-line text unless the target expects a submit.',
      },
      windowTitle: {
        type: 'string',
        required: false,
        description: 'Activate the window whose title contains this string (case-insensitive substring match) before typing, then wait for it to come forward. Omit to type into the current foreground window.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          chars: { type: 'integer' },
          pressEnter: { type: 'boolean' },
          window: { type: 'string' },
          elapsedMs: { type: 'integer' },
        },
        required: ['chars', 'pressEnter', 'window', 'elapsedMs'],
      },
      render: (_args, value) =>
        [
          {
            type: 'text',
            text: `已向「${value.window || '前台窗口'}」注入 ${value.chars} 个字符${value.pressEnter ? '并回车' : ''}（用时 ${value.elapsedMs} ms）。`,
          },
        ],
    },
    async execute(args, exec) {
      const text = typeof args?.text === 'string' ? args.text : ''
      if (text.length === 0) {
        throw new Error('type_text 需要一个非空 text')
      }

      const payload = {
        text,
        pressEnter: args?.pressEnter === true,
        windowTitle: typeof args?.windowTitle === 'string' ? args.windowTitle.trim() : '',
      }

      const startedAt = Date.now()
      const stdout = await runPowerShell(buildScript(payload), exec?.signal)
      const result = parseResult(stdout)

      if (!result.ok) {
        throw new Error(`输入失败：${result.error || '未知原因'}`)
      }

      return {
        chars: result.chars,
        pressEnter: result.pressEnter,
        window: result.window || '',
        elapsedMs: Date.now() - startedAt,
      }
    },
    presentCall: (args) => ({
      card: 'generic',
      title: '输入文字',
      kind: 'other',
      rawInput: args,
    }),
  })
}
