# THE-VEL desktop driver (Windows UI Automation). One persistent process, line-delimited JSON on stdin/stdout.
# Request:  {"id":1,"op":"snapshot",...}   Reply: {"id":1,"ok":true,"result":{...}} or {"id":1,"ok":false,"error":"...","code":"GUARD"}
# All non-ASCII characters are written as \uXXXX in both directions, so the console code page never matters.
# Rules kept here, whatever the caller asks:
#  - before every key and every paste the foreground window must be the target (hwnd, or a window of the same process);
#  - password fields are never read, written or listed;
#  - only InvokePattern on a Button is used to "click", and never on Regenerate/Retry/Redo-like buttons;
#  - no mouse input at all.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase, System.Windows.Forms, System.Drawing

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Win {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageW")] public static extern IntPtr SendText(IntPtr h, uint msg, IntPtr w, string l);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, EnumProc cb, IntPtr l);
  private delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public static System.Collections.Generic.List<IntPtr> Children(IntPtr parent) {
    var l = new System.Collections.Generic.List<IntPtr>();
    EnumChildWindows(parent, (h, x) => { l.Add(h); return l.Count < 200; }, IntPtr.Zero);
    return l;
  }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public InputUnion u; }
  public static uint Key(ushort vk, bool up) {
    INPUT[] a = new INPUT[1];
    a[0].type = 1;
    a[0].u.ki.wVk = vk;
    a[0].u.ki.dwFlags = up ? 2u : 0u;
    return SendInput(1, a, Marshal.SizeOf(typeof(INPUT)));
  }
}
'@

$UIA = [System.Windows.Automation.AutomationElement]
$script:snapSeq = 0
$script:els = @{}
$script:snapHwnd = 0

function ConvertTo-AsciiJson($o) {
  $s = ConvertTo-Json -InputObject $o -Depth 8 -Compress
  return [regex]::Replace($s, '[^\x00-\x7F]', { param($m) ('\u{0:x4}' -f [int][char]$m.Value) })
}
function Send-Line($o) {
  [Console]::Out.WriteLine((ConvertTo-AsciiJson $o))
  [Console]::Out.Flush()
}
function Fail($code, $msg) { throw ($code + ': ' + $msg) }

function Short-Type($e) { return ($e.Cached.ControlType.ProgrammaticName -replace '^ControlType\.', '') }

function Rect-Of($b) {
  if ($b.IsEmpty -or [double]::IsInfinity($b.X) -or [double]::IsInfinity($b.Y) -or [double]::IsInfinity($b.Width)) { return @(0, 0, 0, 0) }
  return @([int]$b.Left, [int]$b.Top, [int]$b.Right, [int]$b.Bottom)
}

# ---------- foreground guard ----------
function Test-Guard($g) {
  if ($null -eq $g) { Fail 'GUARD' 'no guard given: nothing is sent without one' }
  $fg = [Win]::GetForegroundWindow()
  if ($g.hwnd -and ([int64]$fg -eq [int64]$g.hwnd)) { return $true }
  [uint32]$fpid = 0
  [void][Win]::GetWindowThreadProcessId($fg, [ref]$fpid)
  return (@($g.pids) -contains [int]$fpid)
}
function Foreground-Info() {
  $fg = [Win]::GetForegroundWindow()
  [uint32]$fpid = 0
  [void][Win]::GetWindowThreadProcessId($fg, [ref]$fpid)
  $name = ''
  try { $name = [System.Diagnostics.Process]::GetProcessById([int]$fpid).ProcessName } catch { }
  return @{ hwnd = [int64]$fg; pid = [int]$fpid; exe = $name }
}
function Assert-Guard($g) {
  if (-not (Test-Guard $g)) {
    $f = Foreground-Info
    Fail 'GUARD' ('the foreground window is not the target (it belongs to ' + $f.exe + ' pid ' + $f.pid + '); nothing was sent')
  }
}

# $force: for a target window only. Windows often refuses a background process; minimising and restoring the target itself is then
# allowed to activate it. No input goes to any other window.
function Set-Foreground($hwnd, $force = $false) {
  $h = [IntPtr][int64]$hwnd
  if ([Win]::IsIconic($h)) { [void][Win]::ShowWindow($h, 9) }
  $fg = [Win]::GetForegroundWindow()
  [uint32]$d = 0
  $fgThread = [Win]::GetWindowThreadProcessId($fg, [ref]$d)
  $cur = [Win]::GetCurrentThreadId()
  $attached = $false
  if ($fgThread -ne 0 -and $fgThread -ne $cur) { $attached = [Win]::AttachThreadInput($cur, $fgThread, $true) }
  [void][Win]::BringWindowToTop($h)
  [void][Win]::SetForegroundWindow($h)
  if ($attached) { [void][Win]::AttachThreadInput($cur, $fgThread, $false) }
  Start-Sleep -Milliseconds 200
  if ($force -and [int64][Win]::GetForegroundWindow() -ne [int64]$h) {
    [void][Win]::ShowWindow($h, 6)
    Start-Sleep -Milliseconds 150
    [void][Win]::ShowWindow($h, 9)
    [void][Win]::SetForegroundWindow($h)
    Start-Sleep -Milliseconds 400
  }
  return ([int64][Win]::GetForegroundWindow() -eq [int64]$h)
}

# ---------- keys ----------
$VK = @{ 'ENTER' = 0x0D; 'RETURN' = 0x0D; 'TAB' = 0x09; 'ESC' = 0x1B; 'ESCAPE' = 0x1B; 'SPACE' = 0x20; 'CTRL' = 0x11; 'SHIFT' = 0x10; 'ALT' = 0x12; 'DELETE' = 0x2E; 'BACKSPACE' = 0x08 }
for ($c = [int][char]'A'; $c -le [int][char]'Z'; $c++) { $VK[[string][char]$c] = $c }
for ($c = [int][char]'0'; $c -le [int][char]'9'; $c++) { $VK[[string][char]$c] = $c }
for ($i = 1; $i -le 12; $i++) { $VK['F' + $i] = 0x6F + $i }

function Send-Chord($keys, $g) {
  $parts = @(($keys.ToUpper() -split '\+') | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
  if ($parts.Count -eq 0) { Fail 'BAD_REQUEST' 'empty key chord' }
  $codes = @()
  foreach ($p in $parts) { if (-not $VK.ContainsKey($p)) { Fail 'BAD_REQUEST' ('unknown key ' + $p) }; $codes += [uint16]$VK[$p] }
  $mods = @()
  if ($codes.Count -gt 1) { $mods = @($codes[0..($codes.Count - 2)]) }
  $key = $codes[$codes.Count - 1]
  $down = New-Object System.Collections.ArrayList
  try {
    foreach ($m in $mods) { Assert-Guard $g; [void][Win]::Key([uint16]$m, $false); [void]$down.Add($m) }
    Assert-Guard $g
    [void][Win]::Key([uint16]$key, $false)
    Start-Sleep -Milliseconds 30
    [void][Win]::Key([uint16]$key, $true)
  } finally {
    $down.Reverse()
    foreach ($m in $down) { [void][Win]::Key([uint16]$m, $true) }
  }
}

# ---------- clipboard (saved and restored) ----------
function Save-Clip() {
  $saved = @{ text = $null; image = $null; files = $null; lossy = $false; had = $false }
  for ($try = 0; $try -lt 5; $try++) {
    try {
      $d = [System.Windows.Forms.Clipboard]::GetDataObject()
      if ($null -ne $d) {
        $formats = @($d.GetFormats())
        if ($formats.Count -gt 0) { $saved.had = $true }
        if ($d.GetDataPresent([System.Windows.Forms.DataFormats]::UnicodeText)) { $saved.text = [string]$d.GetData([System.Windows.Forms.DataFormats]::UnicodeText) }
        elseif ($d.GetDataPresent([System.Windows.Forms.DataFormats]::Bitmap)) { $saved.image = New-Object System.Drawing.Bitmap ([System.Drawing.Image]$d.GetData([System.Windows.Forms.DataFormats]::Bitmap)) }
        elseif ($d.GetDataPresent([System.Windows.Forms.DataFormats]::FileDrop)) { $saved.files = @($d.GetData([System.Windows.Forms.DataFormats]::FileDrop)) }
        elseif ($formats.Count -gt 0) { $saved.lossy = $true }
      }
      return $saved
    } catch { Start-Sleep -Milliseconds 80 }
  }
  $saved.lossy = $true
  return $saved
}
function Restore-Clip($saved) {
  for ($try = 0; $try -lt 6; $try++) {
    try {
      if ($null -ne $saved.text) { [System.Windows.Forms.Clipboard]::SetText($saved.text) }
      elseif ($null -ne $saved.image) { [System.Windows.Forms.Clipboard]::SetImage($saved.image) }
      elseif ($null -ne $saved.files) {
        $col = New-Object System.Collections.Specialized.StringCollection
        foreach ($f in $saved.files) { [void]$col.Add([string]$f) }
        [System.Windows.Forms.Clipboard]::SetFileDropList($col)
      } else { [System.Windows.Forms.Clipboard]::Clear() }
      return (-not $saved.lossy)
    } catch { Start-Sleep -Milliseconds 100 }
  }
  return $false
}

# ---------- reading helpers for the human-like last resort ----------
# Ask every child window of the target for its accessibility object (WM_GETOBJECT / OBJID_CLIENT), which is what any screen reader does and
# what makes Chromium build its accessibility tree. No setting is changed and nothing is typed.
function Wake-Accessibility($hwnd) {
  $asked = 0
  $targets = @([IntPtr][int64]$hwnd) + @([Win]::Children([IntPtr][int64]$hwnd))
  foreach ($h in $targets) {
    $r = [IntPtr]::Zero
    [void][Win]::SendMessageTimeout($h, 0x3D, [IntPtr]::Zero, [IntPtr](-4), 2, 300, [ref]$r)
    $asked++
  }
  try { [void]$UIA::FromHandle([IntPtr][int64]$hwnd) } catch { }
  return $asked
}

function Await-Op($op, [Type]$type) {
  $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
  $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
  [void]$t.Wait(30000)
  return $t.Result
}

# Windows' own OCR (Windows.Media.Ocr) on a bitmap. No service, nothing leaves the machine.
function Ocr-Bitmap($bmp) {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  [void][Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType = WindowsRuntime]
  [void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
  [void][Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
  [void][Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  if ($null -eq $engine) { Fail 'OCR_UNAVAILABLE' 'Windows has no OCR language pack installed for the user profile languages' }
  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $ras = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
  $w = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForWrite($ras)
  $bytes = $ms.ToArray()
  $w.Write($bytes, 0, $bytes.Length)
  $w.Flush()
  $ras.Seek(0)
  $dec = Await-Op ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($ras)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $sb = Await-Op ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $res = Await-Op ($engine.RecognizeAsync($sb)) ([Windows.Media.Ocr.OcrResult])
  $lines = @()
  foreach ($l in $res.Lines) { $lines += [string]$l.Text }
  return @{ lines = $lines; language = [string]$engine.RecognizerLanguage.LanguageTag }
}

# Pixels of one window (PrintWindow with full-content rendering, so a window that is behind others is still read). Never a mouse or key.
function Capture-Window($hwnd) {
  $h = [IntPtr][int64]$hwnd
  $r = New-Object Win+RECT
  if (-not [Win]::GetWindowRect($h, [ref]$r)) { Fail 'NO_WINDOW' 'the window is gone' }
  $w = $r.Right - $r.Left; $hh = $r.Bottom - $r.Top
  if ($w -le 0 -or $hh -le 0) { Fail 'NO_WINDOW' 'the window has no size' }
  $bmp = New-Object System.Drawing.Bitmap $w, $hh
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $hdc = $g.GetHdc()
  $ok = [Win]::PrintWindow($h, $hdc, 2)
  $g.ReleaseHdc($hdc)
  $g.Dispose()
  if (-not $ok) { $bmp.Dispose(); Fail 'CAPTURE' 'the window could not be captured' }
  return $bmp
}

# Copy a control's text through the clipboard, which is saved first and put back after. `keys` = false never sends a key.
function Copy-Control($e, $keys, $g) {
  $type = $e.Current.ControlType.ProgrammaticName -replace '^ControlType\.', ''
  $name = [string]$e.Current.Name
  $isCopyButton = (@('Button', 'MenuItem', 'SplitButton') -contains $type) -and ($name -match '(?i)^copy' ) -and ($name -notmatch '(?i)code|link|url|path|id\b')
  if (-not $isCopyButton) {
    if (-not $keys) { Fail 'REFUSED' ('only a Copy control can be used without sending keys (type=' + $type + ' name=' + $name + ')') }
    if (@('Edit', 'ComboBox') -contains $type) { Fail 'REFUSED' 'select-all is never sent to an input' }
  }
  $saved = Save-Clip
  $sentinel = '<<harness-copy-' + [guid]::NewGuid().ToString('N') + '>>'
  for ($try = 0; $try -lt 5; $try++) { try { [System.Windows.Forms.Clipboard]::SetText($sentinel); break } catch { Start-Sleep -Milliseconds 80 } }
  $text = $null
  try {
    if ($isCopyButton) {
      $ip = $null
      if (-not $e.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) { Fail 'REFUSED' 'the Copy control cannot be invoked' }
      $ip.Invoke()
    } else {
      Assert-Guard $g
      try { $e.SetFocus() } catch { }
      Send-Chord 'CTRL+A' $g
      Send-Chord 'CTRL+C' $g
    }
    for ($i = 0; $i -lt 20; $i++) {
      Start-Sleep -Milliseconds 100
      try {
        if ([System.Windows.Forms.Clipboard]::ContainsText()) {
          $t = [System.Windows.Forms.Clipboard]::GetText()
          if ($t -ne $sentinel) { $text = $t; break }
        }
      } catch { }
    }
  } finally {
    $restored = Restore-Clip $saved
  }
  return @{ text = $text; clipboardRestored = $restored; how = $(if ($isCopyButton) { 'button' } else { 'keys' }) }
}

# ---------- elements ----------
function Get-El($snap, $id) {
  if ([int]$snap -ne $script:snapSeq) { Fail 'STALE' 'the window was read again since; take a new snapshot first' }
  $e = $script:els[[string]$id]
  if ($null -eq $e) { Fail 'NO_ELEMENT' ('no element ' + $id) }
  return $e
}
function Assert-NotPassword($e) {
  $pw = $false
  try { $pw = [bool]$e.Current.IsPassword } catch { }
  if ($pw) { Fail 'PASSWORD' 'a password field is never read or written' }
}
function Read-Value($e) {
  $p = $null
  if ($e.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$p)) { return [string]$p.Current.Value }
  $t = $null
  if ($e.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$t)) { return [string]$t.DocumentRange.GetText(20000) }
  return $null
}

function Take-Snapshot($hwnd, $maxNodes, $maxDepth, $maxChars) {
  $root = $UIA::FromHandle([IntPtr][int64]$hwnd)
  $cr = New-Object System.Windows.Automation.CacheRequest
  foreach ($p in @($UIA::NameProperty, $UIA::ControlTypeProperty, $UIA::AutomationIdProperty, $UIA::ClassNameProperty, $UIA::BoundingRectangleProperty, $UIA::IsKeyboardFocusableProperty, $UIA::IsEnabledProperty, $UIA::IsPasswordProperty, $UIA::IsOffscreenProperty, [System.Windows.Automation.ValuePattern]::ValueProperty, [System.Windows.Automation.ValuePattern]::IsReadOnlyProperty, [System.Windows.Automation.SelectionItemPattern]::IsSelectedProperty, [System.Windows.Automation.TogglePattern]::ToggleStateProperty, [System.Windows.Automation.ExpandCollapsePattern]::ExpandCollapseStateProperty)) { $cr.Add($p) }
  $cr.TreeScope = [System.Windows.Automation.TreeScope]::Element
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $script:snapSeq++
  $script:els = @{}
  $script:snapHwnd = [int64]$hwnd
  $nodes = New-Object System.Collections.ArrayList
  $chars = 0
  $truncated = $false
  $walked = 0
  $hasPassword = $false
  $r = $root.GetUpdatedCache($cr)
  $stack = New-Object System.Collections.Stack
  $stack.Push(@($r, 0))
  while ($stack.Count -gt 0) {
    if ($nodes.Count -ge $maxNodes -or $chars -ge $maxChars) { $truncated = $true; break }
    $item = $stack.Pop()
    $e = $item[0]; $d = [int]$item[1]
    $walked++
    $c = $e.Cached
    if ($c.IsPassword) { if (-not $c.IsOffscreen) { $hasPassword = $true }; continue }
    $name = [string]$c.Name
    $val = $e.GetCachedPropertyValue([System.Windows.Automation.ValuePattern]::ValueProperty, $true)
    $value = $null
    if ($val -is [string]) { $value = $val }
    $ro = $e.GetCachedPropertyValue([System.Windows.Automation.ValuePattern]::IsReadOnlyProperty, $true)
    $sel = $e.GetCachedPropertyValue([System.Windows.Automation.SelectionItemPattern]::IsSelectedProperty, $true)
    $tog = $e.GetCachedPropertyValue([System.Windows.Automation.TogglePattern]::ToggleStateProperty, $true)
    $exp = $e.GetCachedPropertyValue([System.Windows.Automation.ExpandCollapsePattern]::ExpandCollapseStateProperty, $true)
    $focusable = [bool]$c.IsKeyboardFocusable
    $type = Short-Type $e
    $isWin32Edit = [string]$c.ClassName -match '(?i)^(?:Rich)?Edit(?:\d+.*)?$|WindowsForms\d*\.EDIT'
    if ($isWin32Edit -and $type -ne 'Edit') { $type = 'Edit'; $focusable = $true }
    if ($name -ne '' -or ($null -ne $value -and $value -ne '') -or $focusable -or $type -eq 'Edit') {
      if ($name.Length -gt 20000) { $name = $name.Substring(0, 20000); $truncated = $true }
      if ($null -ne $value -and $value.Length -gt 20000) { $value = $value.Substring(0, 20000); $truncated = $true }
      $id = 'n' + $nodes.Count
      $script:els[$id] = $e
      $chars += $name.Length
      if ($null -ne $value) { $chars += $value.Length }
      $n = [ordered]@{ id = $id; type = $type; name = $name; automationId = [string]$c.AutomationId; className = [string]$c.ClassName; rect = (Rect-Of $c.BoundingRectangle); focusable = $focusable; enabled = [bool]$c.IsEnabled; offscreen = [bool]$c.IsOffscreen; depth = $d }
      if ($null -ne $value) { $n.value = $value }
      if ($ro -is [bool]) { $n.readOnly = $ro }
      if ($sel -is [bool]) { $n.selected = $sel }
      if ($tog -is [System.Windows.Automation.ToggleState]) { $n.toggled = ($tog -eq [System.Windows.Automation.ToggleState]::On) }
      if ($exp -is [System.Windows.Automation.ExpandCollapseState] -and $exp -ne [System.Windows.Automation.ExpandCollapseState]::LeafNode) { $n.expanded = ($exp -ne [System.Windows.Automation.ExpandCollapseState]::Collapsed) }
      [void]$nodes.Add($n)
    }
    if ($d -lt $maxDepth) {
      $kids = New-Object System.Collections.ArrayList
      $k = $walker.GetFirstChild($e, $cr)
      while ($null -ne $k) { [void]$kids.Add($k); $k = $walker.GetNextSibling($k, $cr) }
      for ($i = $kids.Count - 1; $i -ge 0; $i--) { $stack.Push(@($kids[$i], ($d + 1))) }
    } elseif ($null -ne $walker.GetFirstChild($e, $cr)) { $truncated = $true }
  }
  return @{ seq = $script:snapSeq; hwnd = [int64]$hwnd; title = [string]$r.Cached.Name; rect = (Rect-Of $r.Cached.BoundingRectangle); nodes = @($nodes); truncated = $truncated; walked = $walked; passwordField = $hasPassword }
}

function Pids-Of($req) {
  $set = New-Object 'System.Collections.Generic.HashSet[int]'
  foreach ($p in @($req.pids)) { if ($null -ne $p) { [void]$set.Add([int]$p) } }
  if ($req.exe) {
    $n = [System.IO.Path]::GetFileNameWithoutExtension([string]$req.exe)
    foreach ($p in [System.Diagnostics.Process]::GetProcessesByName($n)) { [void]$set.Add($p.Id) }
  }
  return ,$set
}

$versions = @{}
function Version-Of($procId) {
  if ($versions.ContainsKey($procId)) { return $versions[$procId] }
  $v = @{ exePath = ''; version = '' }
  try {
    $m = [System.Diagnostics.Process]::GetProcessById($procId).MainModule
    $v.exePath = [string]$m.FileName
    $v.version = [string]$m.FileVersionInfo.ProductVersion
  } catch { }
  $versions[$procId] = $v
  return $v
}

# Some editors report their grey hint ("Ask ...") as the box's value. A hint cannot be selected or copied, typed text can: the box
# is selected and copied (nothing in it changes), and only an unchanged marker on the clipboard means there is no typed text.
function Test-OnlyHint($e, $text, $guard) {
  if ($text.Length -gt 80) { return $false }
  $saved = Save-Clip
  try {
    $mark = 'thevel-empty-check-' + [guid]::NewGuid().ToString('N')
    for ($try = 0; $try -lt 5; $try++) { try { [System.Windows.Forms.Clipboard]::SetText($mark); break } catch { Start-Sleep -Milliseconds 100 } }
    Assert-Guard $guard
    $e.SetFocus()
    Start-Sleep -Milliseconds 150
    Send-Chord 'CTRL+A' $guard
    Send-Chord 'CTRL+C' $guard
    Start-Sleep -Milliseconds 300
    $got = [string][System.Windows.Forms.Clipboard]::GetText()
    return ($got -eq $mark -or $got.Trim() -eq '')
  } catch {
    return $false
  } finally {
    [void](Restore-Clip $saved)
  }
}

# Answers a program's own "choose a folder" box (a Windows dialog, on the desktop or nested in the program's window) with the given
# folder. Only a box whose title speaks of a folder, directory, project or workspace is touched, and only its path box and OK button.
function Choose-Folder($req) {
  $set = Pids-Of $req
  $isDialog = New-Object System.Windows.Automation.PropertyCondition($UIA::ClassNameProperty, '#32770')
  $owners = @($UIA::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition) | Where-Object { $set.Contains([int]$_.Current.ProcessId) })
  foreach ($owner in $owners) {
    $dialogs = @($owner)
    if ($owner.Current.ClassName -ne '#32770') { $dialogs = @($owner.FindAll([System.Windows.Automation.TreeScope]::Children, $isDialog)) }
    foreach ($d in $dialogs) {
      if ([string]$d.Current.Name -notmatch '(?i)folder|directory|project|workspace') { continue }
      $box = $null
      $ok = $null
      foreach ($c in $d.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)) {
        if ($c.Current.ClassName -eq 'Edit' -and $c.Current.AutomationId -eq '1152') { $box = $c }
        if ($c.Current.ClassName -eq 'Button' -and $c.Current.AutomationId -eq '1') { $ok = $c }
      }
      if ($null -eq $box -or $null -eq $ok) { continue }
      # The box is filled and answered by messages to its controls: no window has to come forward.
      [void][Win]::SendText([IntPtr][int64]$box.Current.NativeWindowHandle, 0x000C, [IntPtr]::Zero, [string]$req.folder)
      Start-Sleep -Milliseconds 400
      [void][Win]::PostMessage([IntPtr][int64]$ok.Current.NativeWindowHandle, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)
      Start-Sleep -Milliseconds 1500
      return @{ chosen = $true; title = [string]$d.Current.Name }
    }
  }
  return @{ chosen = $false }
}

function Handle($req) {
  switch ($req.op) {
    'ping' { return @{ pong = $true; pid = $PID; ps = $PSVersionTable.PSVersion.ToString() } }
    'chooseFolder' { return (Choose-Folder $req) }
    'listWindows' {
      $set = Pids-Of $req
      $out = New-Object System.Collections.ArrayList
      if ($set.Count -eq 0) { return @{ windows = @() } }
      $kids = $UIA::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
      foreach ($k in $kids) {
        $cur = $k.Current
        if (-not $set.Contains([int]$cur.ProcessId)) { continue }
        $h = [int64]$cur.NativeWindowHandle
        if ($h -eq 0) { continue }
        $ver = Version-Of ([int]$cur.ProcessId)
        [void]$out.Add([ordered]@{ hwnd = $h; pid = [int]$cur.ProcessId; title = [string]$cur.Name; className = [string]$cur.ClassName; rect = (Rect-Of $cur.BoundingRectangle); visible = (-not $cur.IsOffscreen); exePath = $ver.exePath; version = $ver.version })
      }
      return @{ windows = @($out) }
    }
    'ancestors' {
      $all = @{}
      foreach ($p in (Get-CimInstance -ClassName Win32_Process -Property ProcessId, ParentProcessId, Name)) { $all[[int]$p.ProcessId] = $p }
      $chain = New-Object System.Collections.ArrayList
      $id = [int]$req.pid
      $seen = @{}
      while ($id -gt 0 -and $all.ContainsKey($id) -and -not $seen.ContainsKey($id)) {
        $seen[$id] = $true
        [void]$chain.Add(@{ pid = $id; exe = [string]$all[$id].Name })
        $id = [int]$all[$id].ParentProcessId
      }
      return @{ chain = @($chain) }
    }
    'foregroundInfo' { return (Foreground-Info) }
    'hide' {
      # Windows of programs THE-VEL itself started (and their child processes) are hidden, not moved or closed.
      $ids = New-Object 'System.Collections.Generic.HashSet[int]'
      foreach ($p in @($req.pids)) { if ($null -ne $p) { [void]$ids.Add([int]$p) } }
      $procs = @(Get-CimInstance -ClassName Win32_Process -Property ProcessId, ParentProcessId)
      do { $added = $false; foreach ($p in $procs) { if ($ids.Contains([int]$p.ParentProcessId) -and $ids.Add([int]$p.ProcessId)) { $added = $true } } } while ($added)
      $front = [Win]::GetForegroundWindow()
      [uint32]$frontPid = 0
      [void][Win]::GetWindowThreadProcessId($front, [ref]$frontPid)
      $hidden = 0
      $kids = $UIA::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
      foreach ($k in $kids) {
        $cur = $k.Current
        if (-not $ids.Contains([int]$cur.ProcessId)) { continue }
        $h = [IntPtr][int64]$cur.NativeWindowHandle
        if ($h -eq [IntPtr]::Zero) { continue }
        # behind: below every other window, without taking the focus; otherwise hidden.
        if ($req.behind) { [void][Win]::SetWindowPos($h, [IntPtr]1, 0, 0, 0, 0, 0x0013) } else { [void][Win]::ShowWindow($h, 0) }
        $hidden++
      }
      # The program took the focus when it started: give it back to the window the user was in.
      if ($req.restore -and $ids.Contains([int]$frontPid)) { [void](Set-Foreground $req.restore) }
      return @{ hidden = $hidden }
    }
    'foreground' {
      $ok = Set-Foreground $req.hwnd $true
      return @{ ok = $ok; foreground = (Foreground-Info) }
    }
    'snapshot' {
      $mn = 1500; if ($req.maxNodes) { $mn = [int]$req.maxNodes }
      $md = 50; if ($req.maxDepth) { $md = [int]$req.maxDepth }
      $mc = 80000; if ($req.maxChars) { $mc = [int]$req.maxChars }
      return (Take-Snapshot $req.hwnd $mn $md $mc)
    }
    'value' {
      $e = Get-El $req.snap $req.node
      Assert-NotPassword $e
      return @{ value = (Read-Value $e) }
    }
    'insert' {
      $e = Get-El $req.snap $req.node
      Assert-NotPassword $e
      $text = [string]$req.text
      $cur = Read-Value $e
      # A placeholder ("Message ChatGPT") that an editor reports as its value is not the user's text.
      $curNorm = (([string]$cur -replace '\s+', ' ')).Trim()
      $nameNorm = (([string]$e.Current.Name -replace '\s+', ' ')).Trim()
      # Editors mark an empty box in their own class names ("ql-blank"): what they report then is the grey hint, and no key is needed to know it.
      $saysEmpty = [string]$e.Current.ClassName -match '(?i)(^|\s)(ql-blank|is-empty|is-editor-empty)(\s|$)'
      if ($null -ne $cur -and $curNorm -ne '' -and $curNorm -ne $nameNorm -and -not $saysEmpty -and -not (Test-OnlyHint $e $curNorm $req.guard)) { Fail 'NOT_EMPTY' 'the message box already holds text; it is not overwritten' }
      $norm = { param($s) (([string]$s -replace "`r`n", "`n") -replace "`r", "`n").Trim() }
      if ($req.mode -ne 'paste') {
        $vp = $null
        if ($e.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp) -and -not $vp.Current.IsReadOnly) {
          $vp.SetValue($text)
          # An app behind other windows can take a moment to report what it now holds.
          foreach ($look in 1..6) {
            Start-Sleep -Milliseconds 250
            $back = Read-Value $e
            if ($null -ne $back -and (& $norm $back) -eq (& $norm $text)) { return @{ method = 'value'; clipboardRestored = $true } }
          }
          try { $vp.SetValue('') } catch { }
          Start-Sleep -Milliseconds 150
          $left = (([string](Read-Value $e) -replace '\s+', ' ')).Trim()
          if ($left -ne '' -and $left -ne $nameNorm) {
            # The box was empty before this attempt, so what is left in it is this text: removed before another way is tried.
            Assert-Guard $req.guard
            $e.SetFocus()
            Start-Sleep -Milliseconds 150
            Send-Chord 'CTRL+A' $req.guard
            Send-Chord 'DELETE' $req.guard
            Start-Sleep -Milliseconds 200
          }
          if ($req.mode -eq 'value') { Fail 'INSERT' 'the app did not take the text through its value pattern' }
        } elseif ($req.mode -eq 'value') { Fail 'INSERT' 'the message box has no writable value pattern' }
      }
      $saved = Save-Clip
      $restored = $false
      try {
        for ($try = 0; $try -lt 5; $try++) { try { [System.Windows.Forms.Clipboard]::SetText($text); break } catch { Start-Sleep -Milliseconds 100 } }
        Assert-Guard $req.guard
        $e.SetFocus()
        Start-Sleep -Milliseconds 150
        Assert-Guard $req.guard
        Send-Chord 'CTRL+V' $req.guard
        Start-Sleep -Milliseconds 400
      } finally {
        $restored = Restore-Clip $saved
      }
      $back = Read-Value $e
      if ($null -ne $back -and ((& $norm $back).Length -lt [Math]::Min(20, (& $norm $text).Length))) { Fail 'INSERT' 'the paste did not reach the message box' }
      return @{ method = 'paste'; clipboardRestored = $restored }
    }
    'clear' {
      $e = Get-El $req.snap $req.node
      Assert-NotPassword $e
      $vp = $null
      if ($e.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp) -and -not $vp.Current.IsReadOnly) { $vp.SetValue(''); return @{ cleared = $true } }
      return @{ cleared = $false }
    }
    'press' {
      if ($req.node) {
        $e = Get-El $req.snap $req.node
        Assert-NotPassword $e
        Assert-Guard $req.guard
        $e.SetFocus()
        Start-Sleep -Milliseconds 120
      }
      Send-Chord ([string]$req.keys) $req.guard
      return @{ sent = $true }
    }
    'invoke' {
      $e = Get-El $req.snap $req.node
      Assert-NotPassword $e
      $type = $e.Current.ControlType.ProgrammaticName -replace '^ControlType\.', ''
      if (@('Button', 'MenuItem', 'Hyperlink', 'TabItem', 'ListItem', 'SplitButton', 'RadioButton', 'CheckBox') -notcontains $type) { Fail 'REFUSED' ('a ' + $type + ' is never clicked') }
      $name = [string]$e.Current.Name
      if ($name -match '(?i)regenerat|retry|try again|redo|delete|remove|clear chat|log ?out|sign ?out|purchase|buy|pay|upgrade|subscribe|get (plus|pro)') { Fail 'REFUSED' ('"' + $name + '" is never clicked') }
      if (-not $e.Current.IsEnabled) { Fail 'REFUSED' 'the control is disabled' }
      # background: the pattern acts on the control itself (no key, no mouse), so the foreground window does not matter.
      if (-not $req.background) { Assert-Guard $req.guard }
      $ip = $null
      if ($e.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) { $ip.Invoke(); return @{ invoked = $name } }
      $sp = $null
      if ($e.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$sp)) { $sp.Select(); return @{ invoked = $name } }
      $tp = $null
      if ($e.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tp)) { $tp.Toggle(); return @{ invoked = $name } }
      Fail 'REFUSED' 'the control cannot be invoked'
    }
    'expand' {
      $e = Get-El $req.snap $req.node
      Assert-NotPassword $e
      $name = [string]$e.Current.Name
      if ($name -match '(?i)regenerat|retry|delete|remove|log ?out|sign ?out|purchase|buy|pay|upgrade|subscribe') { Fail 'REFUSED' ('"' + $name + '" is never opened') }
      Assert-Guard $req.guard
      $xp = $null
      if ($e.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$xp)) { $xp.Expand(); return @{ opened = $name; how = 'expand' } }
      $ip = $null
      if ($e.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) { $ip.Invoke(); return @{ opened = $name; how = 'invoke' } }
      Fail 'REFUSED' 'the control cannot be opened'
    }
    'wake' {
      return @{ asked = (Wake-Accessibility $req.hwnd) }
    }
    'copy' {
      $e = Get-El $req.snap $req.node
      Assert-NotPassword $e
      return (Copy-Control $e ([bool]$req.keys) $req.guard)
    }
    'ocr' {
      $bmp = Capture-Window $req.hwnd
      try { return (Ocr-Bitmap $bmp) } finally { $bmp.Dispose() }
    }
    'quit' { return @{ bye = $true; quit = $true } }
    default { Fail 'BAD_REQUEST' ('unknown op ' + $req.op) }
  }
}

Send-Line @{ ready = $true; pid = $PID }
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim() -eq '') { continue }
  $id = $null
  try {
    $req = $line | ConvertFrom-Json
    $id = $req.id
    $res = Handle $req
    $quit = $false
    if ($res -is [hashtable] -and $res.ContainsKey('quit')) { $quit = $true }
    Send-Line @{ id = $id; ok = $true; result = $res }
    if ($quit) { break }
  } catch {
    $msg = [string]$_.Exception.Message
    $code = 'ERROR'
    if ($msg -match '^([A-Z_]+): (.*)$') { $code = $Matches[1]; $msg = $Matches[2] }
    Send-Line @{ id = $id; ok = $false; code = $code; error = $msg }
  }
}
