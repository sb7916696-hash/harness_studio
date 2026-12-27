# Harness-Studio desktop driver (Windows UI Automation). One persistent process, line-delimited JSON on stdin/stdout.
# Request:  {"id":1,"op":"snapshot",...}   Reply: {"id":1,"ok":true,"result":{...}} or {"id":1,"ok":false,"error":"...","code":"GUARD"}
# All non-ASCII characters are written as \uXXXX in both directions, so the console code page never matters.
# Rules kept here, whatever the caller asks:
#  - before every key and every paste the foreground window must be the target (hwnd, or a window of the same process);
#  - password fields are never read, written or listed;
#  - only InvokePattern on a Button is used to "click", and never on Regenerate/Retry/Redo-like buttons;
#  - no mouse input at all.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase, System.Windows.Forms, System.Drawing

# The compiled part (desktop-driver.cs). Compiling takes seconds, so the result is kept, named after the source it was made from.
$source = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot 'desktop-driver.cs'))
$refs = @('UIAutomationClient', 'UIAutomationTypes', 'WindowsBase', 'System')
$cacheDir = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.harness\cache'
$sha = [System.Security.Cryptography.SHA256]::Create()
$hash = ([BitConverter]::ToString($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($source))) -replace '-', '').Substring(0, 16).ToLower()
$dll = Join-Path $cacheDir ('desktop-driver-' + $hash + '.dll')
$loaded = $false
if (Test-Path -LiteralPath $dll) { try { Add-Type -LiteralPath $dll; $loaded = $true } catch { } }
if (-not $loaded) {
  try {
    [void][System.IO.Directory]::CreateDirectory($cacheDir)
    # Compiled under a name of its own first: another driver may be starting at the same moment.
    $mine = Join-Path $cacheDir ('desktop-driver-' + $hash + '-' + $PID + '.tmp.dll')
    Add-Type -TypeDefinition $source -ReferencedAssemblies $refs -OutputAssembly $mine -OutputType Library
    try { [System.IO.File]::Move($mine, $dll) } catch { }
    if (Test-Path -LiteralPath $dll) { Add-Type -LiteralPath $dll } else { Add-Type -LiteralPath $mine }
  } catch {
    Add-Type -TypeDefinition $source -ReferencedAssemblies $refs
  }
}

$UIA = [System.Windows.Automation.AutomationElement]

function ConvertTo-AsciiJson($o) {
  $s = ConvertTo-Json -InputObject $o -Depth 8 -Compress
  return [regex]::Replace($s, '[^\x00-\x7F]', { param($m) ('\u{0:x4}' -f [int][char]$m.Value) })
}
function Send-Line($o) {
  [Console]::Out.WriteLine((ConvertTo-AsciiJson $o))
  [Console]::Out.Flush()
}
function Fail($code, $msg) { throw ($code + ': ' + $msg) }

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
# A window the harness itself started and keeps out of sight: keys only reach the window in front, so it is there, unseen, until this
# operation is over (Give-Back), and never while the user is in the middle of typing.
$script:fronted = $null
function Bring-Own($g) {
  if ($null -eq $g -or -not $g.hwnd -or -not [Veil]::IsOwn([int64]$g.hwnd)) { return $false }
  $wait = [Diagnostics.Stopwatch]::StartNew()
  while ([Win]::IdleMs() -lt 350 -and $wait.ElapsedMilliseconds -lt 4000) { Start-Sleep -Milliseconds 40 }
  $user = [int64][Win]::GetForegroundWindow()
  [void][Veil]::Hold([int64]$g.hwnd)
  if ($null -eq $script:fronted) { $script:fronted = @{ hwnd = [int64]$g.hwnd; user = $user } }
  return (Set-Foreground $g.hwnd)
}
function Give-Back() {
  if ($null -eq $script:fronted) { return }
  $f = $script:fronted
  $script:fronted = $null
  [void][Veil]::Let($f.hwnd, $f.user)
}

function Assert-Guard($g) {
  if ((Test-Guard $g) -or ((Bring-Own $g) -and (Test-Guard $g))) { return }
  $f = Foreground-Info
  Fail 'GUARD' ('the foreground window is not the target (it belongs to ' + $f.exe + ' pid ' + $f.pid + '); nothing was sent')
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
  for ($i = 0; $i -lt 20 -and [int64][Win]::GetForegroundWindow() -ne [int64]$h; $i++) { Start-Sleep -Milliseconds 10 }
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
  # Words keep their boxes: the box is what lets a control that the accessibility tree does not
  # expose still be found by its on-screen text and clicked at its centre. OcrResult.Lines[].Words[]
  # is in reading order, so flattening it line by line keeps that order.
  $words = @()
  foreach ($l in $res.Lines) {
    $lines += [string]$l.Text
    foreach ($wd in $l.Words) {
      $r = $wd.BoundingRect
      $words += @{ text = [string]$wd.Text; rect = @([int]$r.X, [int]$r.Y, [int]($r.X + $r.Width), [int]($r.Y + $r.Height)) }
    }
  }
  return @{ lines = $lines; words = $words; language = [string]$engine.RecognizerLanguage.LanguageTag }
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
  if ([int]$snap -ne [Snap]::Seq) { Fail 'STALE' 'the window was read again since; take a new snapshot first' }
  $e = [Snap]::Els[[string]$id]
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

# A minimised window draws nothing that could be read: it is opened out of sight first (Veil in desktop-driver.cs).
function Take-Snapshot($hwnd, $maxNodes, $maxDepth, $maxChars) {
  if ([Veil]::Borrow([int64]$hwnd)) { Start-Sleep -Milliseconds 350 }
  $script:lookedAt = [int64]$hwnd
  return @{ raw = [Snap]::Take([int64]$hwnd, $maxNodes, $maxDepth, $maxChars) }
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
$script:hints = @{}
# Words only an app writes in its own empty box: "Ask Freebuff... Use / for commands, @ for files", "Type a message...". No key is needed to
# know these, so it also works while the app is behind other windows. A sentence of the user's that merely starts like one does not match.
function Test-HintWords([string]$text) {
  if ($text.Length -gt 120) { return $false }
  if ($text -notmatch '^(?i)(ask|message|type|describe|write|enter|reply|send|chat|talk|how can i|what can i|what would you|plan|build)\b') { return $false }
  if ($text -match '(?i)(/|@|#)\s?(for|to)\s+(use |add |mention |attach |reference |see |open |run |insert |search )?(\w+ )?(commands?|files?|skills?|context|agents?|mentions?|tools?)\b') { return $true }
  return ($text -match '^(?i)(ask|message|type|describe|write|enter|reply|send|chat|talk)( \S+){0,5}\s?(\u2026|\.{3})$' -and $text -match '(?i)\b(message|anything|question|task|prompt|reply|here|something|follow-?up)\b')
}

function Test-OnlyHint($e, $text, $guard) {
  if (Test-HintWords $text) { return $true }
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
  [Win]::RealPixels()
  switch ($req.op) {
    'ping' { return @{ pong = $true; pid = $PID; ps = $PSVersionTable.PSVersion.ToString() } }
    'chooseFolder' { return (Choose-Folder $req) }
    'listWindows' {
      if ($req.all) { $set = @([Veil]::Processes().Keys) } else { $set = Pids-Of $req }
      $out = New-Object System.Collections.ArrayList
      if ($set.Count -eq 0) { return @{ windows = @() } }
      foreach ($w in [Veil]::Windows([int[]]@($set))) {
        $ver = Version-Of $w.Pid
        [void]$out.Add([ordered]@{ hwnd = $w.Hwnd; pid = $w.Pid; title = $w.Title; className = $w.ClassName; rect = $w.Rect; visible = $true; minimized = $w.Minimized; exePath = $ver.exePath; version = $ver.version })
      }
      return @{ windows = @($out) }
    }
    'ancestors' {
      $all = [Veil]::Processes()
      $chain = New-Object System.Collections.ArrayList
      $id = [int]$req.pid
      $seen = @{}
      while ($id -gt 0 -and $all.ContainsKey($id) -and -not $seen.ContainsKey($id)) {
        $seen[$id] = $true
        [void]$chain.Add(@{ pid = $id; exe = $all[$id].Value })
        $id = $all[$id].Key
      }
      return @{ chain = @($chain) }
    }
    'foregroundInfo' { return (Foreground-Info) }
    'hide' {
      # Windows of programs Harness-Studio itself started (and their child processes) are hidden, not moved or closed.
      $ids = New-Object 'System.Collections.Generic.HashSet[int]'
      foreach ($p in @($req.pids)) { if ($null -ne $p) { [void]$ids.Add([int]$p) } }
      $ids = [Veil]::Family($ids)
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
    # Every window these programs show in the next while is out of sight from its first moment, and never keeps the focus.
    'veil' {
      $restore = 0; if ($req.restore) { $restore = [int64]$req.restore }
      $n = [Veil]::Start([int[]]@($req.pids), [int]$req.ms, $restore)
      return @{ hidden = $n }
    }
    'started' {
      $taken = $false
      $left = [Veil]::Started([int]$req.pid, [ref]$taken)
      return @{ taken = $taken; programs = @($left | ForEach-Object { $i = $_.IndexOf(' '); @{ pid = [int]$_.Substring(0, $i); name = $_.Substring($i + 1) } }) }
    }
    'hold' { return @{ ok = [Veil]::Hold([int64]$req.hwnd) } }
    'let' {
      $restore = 0; if ($req.restore) { $restore = [int64]$req.restore }
      return @{ ok = [Veil]::Let([int64]$req.hwnd, $restore) }
    }
    'stayBehind' { [Behind]::Watch([int]$req.pid, [int64]$req.restore, [int]$req.ms); return @{ returned = [Behind]::Returned() } }
    'lift' { return @{ ok = [Behind]::Lift([int]$req.pid, [int64]$req.hwnd, [int64]$req.restore) } }
    'lower' { return @{ ok = [Behind]::Lower([int64]$req.hwnd, 5000) } }
    'unveil' { return @{ released = [Veil]::Release([bool]$req.all) } }
    'foreground' {
      $ok = Set-Foreground $req.hwnd $true
      return @{ ok = $ok; foreground = (Foreground-Info) }
    }
    'snapshot' {
      $mn = 40000; if ($req.maxNodes) { $mn = [int]$req.maxNodes }
      $md = 150; if ($req.maxDepth) { $md = [int]$req.maxDepth }
      $mc = 1500000; if ($req.maxChars) { $mc = [int]$req.maxChars }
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
      if ($null -ne $cur -and $curNorm -ne '' -and $curNorm -ne $nameNorm -and -not $saysEmpty -and -not $script:hints.ContainsKey($nameNorm + '|' + $curNorm)) {
        if (-not (Test-OnlyHint $e $curNorm $req.guard)) { Fail 'NOT_EMPTY' 'the message box already holds text; it is not overwritten' }
        # Found out once: the same words in the same box are its hint from now on.
        $script:hints[$nameNorm + '|' + $curNorm] = $true
      }
      $norm = { param($s) (([string]$s -replace "`r`n", "`n") -replace "`r", "`n").Trim() }
      # What an editor reports has the same words on the same lines; blank lines and the spaces around a line are its own (Claude Desktop drops one).
      $words = { param($s) ((& $norm $s) -replace '[^\S\n]+', ' ') -replace ' ?\n[\s]*', "`n" }
      if ($req.mode -ne 'paste') {
        $vp = $null
        if ($e.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp) -and -not $vp.Current.IsReadOnly) {
          $lift = [Behind]::IsLifted([int64]$req.guard.hwnd)
          if ($lift) {
            $calm = [Diagnostics.Stopwatch]::StartNew()
            while ([Behind]::KeyIdle() -lt 500 -and $calm.ElapsedMilliseconds -lt 6000) { Start-Sleep -Milliseconds 40 }
            [void][Behind]::Leave(1500)
          }
          $vp.SetValue($text)
          # An app behind other windows can take a moment to report what it now holds; one that is covered whole draws its page rarely.
          $looks = 6; if ([int64][Win]::GetForegroundWindow() -ne [int64]$req.guard.hwnd) { $looks = 16 }
          foreach ($look in 1..$looks) {
            Start-Sleep -Milliseconds 250
            $back = Read-Value $e
            if ($null -ne $back -and (& $words $back) -eq (& $words $text)) { if ($lift) { [Behind]::Resume() }; return @{ method = 'value'; clipboardRestored = $true } }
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
    'nudge' {
      $e = Get-El $req.snap $req.node
      Assert-NotPassword $e
      # The keys go to whatever has the page's focus: only sent when that is this very box, never to a button.
      if (-not $e.Current.HasKeyboardFocus) { return @{ nudged = $false } }
      return @{ nudged = [Win]::NudgePage([IntPtr][int64]$req.hwnd) }
    }
    'clear' {
      $e = Get-El $req.snap $req.node
      Assert-NotPassword $e
      $vp = $null
      if ($e.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp) -and -not $vp.Current.IsReadOnly) {
        $vp.SetValue('')
        # A page that did not notice this would bring the old text back later.
        if ($script:lookedAt -and $e.Current.HasKeyboardFocus) { Start-Sleep -Milliseconds 60; [void][Win]::NudgePage([IntPtr]$script:lookedAt) }
        return @{ cleared = $true }
      }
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
      # A button that only opens a menu.
      $xp = $null
      if ($e.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$xp)) {
        if ($xp.Current.ExpandCollapseState -eq [System.Windows.Automation.ExpandCollapseState]::Expanded) { $xp.Collapse() } else { $xp.Expand() }
        return @{ invoked = $name }
      }
      Fail 'REFUSED' 'the control cannot be invoked'
    }
    'expand' {
      $e = Get-El $req.snap $req.node
      Assert-NotPassword $e
      $name = [string]$e.Current.Name
      if ($name -match '(?i)regenerat|retry|delete|remove|log ?out|sign ?out|purchase|buy|pay|upgrade|subscribe') { Fail 'REFUSED' ('"' + $name + '" is never opened') }
      # Opening acts on the control itself (no key, no mouse): asked for in the background, or in a window of the harness's own, the
      # foreground window does not matter.
      if (-not $req.background -and -not [Veil]::IsOwn([int64]$req.guard.hwnd)) { Assert-Guard $req.guard }
      $xp = $null
      if ($e.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$xp)) { $xp.Expand(); return @{ opened = $name; how = 'expand' } }
      $ip = $null
      if ($e.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) { $ip.Invoke(); return @{ opened = $name; how = 'invoke' } }
      Fail 'REFUSED' 'the control cannot be opened'
    }
    # One page up or down, through the control's own scroll pattern.
    'scroll' {
      $P = [System.Windows.Automation.ScrollPattern]::Pattern
      $sp = $null
      if ($req.node) {
        $e = Get-El $req.snap $req.node
        while ($null -ne $e -and -not ($e.TryGetCurrentPattern($P, [ref]$sp) -and $sp.Current.VerticallyScrollable)) { $sp = $null; $e = [System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($e) }
      } else {
        $root = $UIA::FromHandle([IntPtr][int64]$req.hwnd)
        $can = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.ScrollPattern]::VerticallyScrollableProperty, $true)
        $size = -1
        foreach ($c in $root.FindAll([System.Windows.Automation.TreeScope]::Subtree, $can)) {
          $b = $c.Current.BoundingRectangle
          if (-not $b.IsEmpty -and $b.Width * $b.Height -gt $size) { $size = $b.Width * $b.Height; [void]$c.TryGetCurrentPattern($P, [ref]$sp) }
        }
      }
      if ($null -eq $sp) { return @{ moved = $false } }
      $was = $sp.Current.VerticalScrollPercent
      $by = [System.Windows.Automation.ScrollAmount]::LargeIncrement
      if ($req.direction -eq 'up') { $by = [System.Windows.Automation.ScrollAmount]::LargeDecrement }
      $sp.ScrollVertical($by)
      Start-Sleep -Milliseconds 120
      return @{ moved = ($sp.Current.VerticalScrollPercent -ne $was) }
    }
    # Closes what 'expand' opened, without a key.
    'collapse' {
      $e = Get-El $req.snap $req.node
      $xp = $null
      if (-not $e.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$xp)) { return @{ closed = $false } }
      if ($xp.Current.ExpandCollapseState -ne [System.Windows.Automation.ExpandCollapseState]::Expanded) { return @{ closed = $false } }
      $xp.Collapse()
      return @{ closed = $true }
    }
    # A real click at the middle of a control that offers no invoke/select/toggle pattern. Only ever a
    # point derived from a control the caller saw, and under the same name refusals as invoke.
    'click' {
      $e = Get-El $req.snap $req.node
      Assert-NotPassword $e
      if (-not $e.Current.IsEnabled) { Fail 'REFUSED' 'the control is disabled' }
      $name = [string]$e.Current.Name
      if ($name -match '(?i)regenerat|retry|try again|redo|delete|remove|clear chat|log ?out|sign ?out|purchase|buy|pay|upgrade|subscribe|get (plus|pro)') { Fail 'REFUSED' ('"' + $name + '" is never clicked') }
      $r = $e.Current.BoundingRectangle
      if ($r.IsEmpty -or $r.Width -lt 2 -or $r.Height -lt 2) { Fail 'REFUSED' 'the control has no clickable area' }
      Assert-Guard $req.guard
      [Win]::Click([int]($r.Left + $r.Width / 2), [int]($r.Top + $r.Height / 2))
      return @{ clicked = $name; how = 'point' }
    }
    # A point derived from OCR text the caller saw, never free-form: only the rectangle of a word
    # that was matched. Same guard as every other input.
    'clickat' {
      Assert-Guard $req.guard
      $x = [int]$req.x; $y = [int]$req.y
      $r = New-Object Win+RECT
      if (-not [Win]::GetWindowRect([IntPtr][int64]$req.hwnd, [ref]$r)) { Fail 'NO_WINDOW' 'the window is gone' }
      $cx = $r.Right - $r.Left; $cy = $r.Bottom - $r.Top
      if ($x -lt 0 -or $y -lt 0 -or $x -ge $cx -or $y -ge $cy) { Fail 'REFUSED' 'the point is outside the window' }
      [Win]::Click([int]($r.Left + $x), [int]($r.Top + $y))
      return @{ clicked = $true }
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
    'capture' {
      # Pixels of one window, written where a vision model can read them. Same capture as OCR, so a window
      # that is behind others is still seen. The caller deletes the file.
      $bmp = Capture-Window $req.hwnd
      try {
        $path = Join-Path ([System.IO.Path]::GetTempPath()) ('harness-eye-' + [guid]::NewGuid().ToString('N') + '.png')
        $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
        return @{ path = $path; width = $bmp.Width; height = $bmp.Height }
      } finally { $bmp.Dispose() }
    }
    'quit' { [void][Veil]::Release($true); return @{ bye = $true; quit = $true } }
    default { Fail 'BAD_REQUEST' ('unknown op ' + $req.op) }
  }
}

# A driver that was stopped by force may have left windows out of sight: they are the user's to see again.
[Veil]::Keep((Join-Path $cacheDir 'veiled-windows.txt'))
Send-Line @{ ready = $true; pid = $PID }
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim() -eq '') { continue }
  $id = $null
  try {
    $req = $line | ConvertFrom-Json
    $id = $req.id
    try { $res = Handle $req } finally { Give-Back }
    $quit = $false
    if ($res -is [hashtable] -and $res.ContainsKey('quit')) { $quit = $true }
    if ($res -is [hashtable] -and $res.ContainsKey('raw')) {
      [Console]::Out.WriteLine('{"id":' + [int]$id + ',"ok":true,"result":' + $res.raw + '}')
      [Console]::Out.Flush()
    } else { Send-Line @{ id = $id; ok = $true; result = $res } }
    if ($quit) { break }
  } catch {
    $msg = [string]$_.Exception.Message
    $code = 'ERROR'
    if ($msg -match '^([A-Z_]+): (.*)$') { $code = $Matches[1]; $msg = $Matches[2] }
    Send-Line @{ id = $id; ok = $false; code = $code; error = $msg }
  }
}
# The caller is done: windows opened out of sight are minimised, and look as usual when the user opens them.
[void][Veil]::Release($true)
