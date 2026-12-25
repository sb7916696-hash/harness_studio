# Tests the built Windows package as a new user meets it: install, first start, stop, start again, update, uninstall.
#   pwsh/powershell: .\scripts\release\test-windows.ps1        (after build-windows.mjs)
# It works in a throwaway folder and profile, so an installation and data of your own are not touched. With -System it also tests the
# user PATH, the Start menu entry and Windows' list of apps (used on the build machine of a release).
param([switch]$System, [int]$Port = 4791)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$box = Join-Path ([IO.Path]::GetTempPath()) ('harness studio test ' + [Guid]::NewGuid().ToString('N').Substring(0, 6))
$saved = @{}
$set = @{
  USERPROFILE = "$box\home"; APPDATA = "$box\home\AppData\Roaming"; HARNESS_YES = '1'; HARNESS_NO_BROWSER = '1'; HARNESS_NO_OPEN = '1'; HARNESS_PORT = "$Port"
  HARNESS_INSTALL_DIR = "$box\Programs\Harness-Studio"; HARNESS_PACKAGE = "$root\release\harness-studio-win-x64.zip"
}
if (-not $System) { $set.HARNESS_NO_PATH = '1' }
foreach ($name in $set.Keys) { $saved[$name] = [Environment]::GetEnvironmentVariable($name); [Environment]::SetEnvironmentVariable($name, $set[$name]) }
$here = Get-Location
$tally = @{ passed = 0 }
function Check([bool]$ok, [string]$what) { if (-not $ok) { throw "FAILED: $what" }; $tally.passed++; Write-Host "  ok  $what" -ForegroundColor Green }
function Get-UserPath { [string][Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment').GetValue('Path', '', 'DoNotExpandEnvironmentNames') }
try {
  New-Item -ItemType Directory -Force -Path "$box\home\my project", "$box\home\AppData\Roaming\Microsoft\Windows\Start Menu\Programs" | Out-Null
  $pathBefore = Get-UserPath
  & ([scriptblock]::Create((Get-Content -Raw -LiteralPath "$root\install.ps1")))
  $app = $set.HARNESS_INSTALL_DIR
  $hs = "$app\bin\harness-studio.cmd"
  $version = (Get-Content -Raw "$root\publish\harness-studio\package.json" | ConvertFrom-Json).version
  Check ((& $hs --version) -eq $version) "installed version $version"
  if ($System) {
    Check (((Get-UserPath) -split ';') -contains "$app\bin") 'the command is on the user PATH'
    Check (Test-Path "$box\home\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Harness-Studio.lnk") 'the Start menu entry is there'
  }

  Set-Location "$box\home\my project"
  & $hs --port $Port | Out-Host
  Check ($LASTEXITCODE -eq 0) 'it starts'
  $base = "http://127.0.0.1:$Port"
  $token = @{ Authorization = 'Bearer ' + (Get-Content -Raw "$box\home\.harness\data\api-token").Trim() }
  $setup = Invoke-RestMethod "$base/api/setup" -Headers $token
  Check ($setup.pending -and -not ($setup.choices.findApps -or $setup.choices.connectApps -or $setup.choices.desktopApps -or $setup.choices.agentsEdit -or $setup.choices.screenControl)) 'a new user is asked first, and nothing is allowed yet'
  Check ((Invoke-RestMethod "$base/api/workspace" -Headers $token).path -eq "$box\home\my project") 'it works in the folder it was started in'
  Check (@((Invoke-RestMethod "$base/api/mcp" -Headers $token).servers).Count -eq 0) 'no MCP servers of anyone else'
  Check (@(Get-ChildItem "$box\home\.harness\skills" -Force).Count -eq 0) 'no skills of anyone else'
  $router = Invoke-RestMethod "$base/api/router" -Headers $token
  Check ($router.brainLocked) 'the router is locked until there is a key'
  $page = Invoke-WebRequest -UseBasicParsing "$base/"
  Check ($page.StatusCode -eq 200 -and $page.Content -match 'Harness-Studio') 'the page loads'
  $refused = $false
  try { Invoke-RestMethod "$base/api/setup" | Out-Null } catch { $refused = $_.Exception.Response.StatusCode.value__ -eq 401 }
  Check $refused 'the API refuses a caller without its token'
  $listening = @(Get-NetTCPConnection -LocalPort $Port -State Listen | Select-Object -ExpandProperty LocalAddress)
  Check ($listening.Count -eq 1 -and $listening[0] -eq '127.0.0.1') 'it listens on this computer only'
  $answer = @{ findApps = $false; connectApps = $false; desktopApps = $false; agentsEdit = $false; screenControl = $false } | ConvertTo-Json
  Check (-not (Invoke-RestMethod "$base/api/setup" -Method Put -Headers $token -ContentType 'application/json' -Body $answer).pending) 'the answers are kept'
  & $hs | Out-Host
  Check ($LASTEXITCODE -eq 0) 'typing it again just opens the running one'

  $clock = [Diagnostics.Stopwatch]::StartNew()
  & "$app\bin\harness.cmd" studio stop | Out-Host
  Check ($LASTEXITCODE -eq 0 -and $clock.Elapsed.TotalSeconds -lt 11) '"harness studio stop" ends it cleanly'
  & $hs status | Out-Host
  Check ($LASTEXITCODE -eq 1) 'and it is off'

  & $hs --port $Port | Out-Host
  $said = & $hs update; $said | Out-Host
  Check (($said -join ' ') -notmatch 'whole package|everything') 'an update takes only the small download'
  Check ((& $hs --version) -eq $version -and -not (Test-Path "$app.old") -and -not (Test-Path "$app.new")) 'an update replaces the program'
  & $hs status | Out-Host
  Check ($LASTEXITCODE -eq 0) 'and opens the new version by itself'
  $token = @{ Authorization = 'Bearer ' + (Get-Content -Raw "$box\home\.harness\data\api-token").Trim() }
  Check (-not (Invoke-RestMethod "$base/api/setup" -Headers $token).pending) 'and keeps the settings'

  # A damaged download is refused, and the installation stays.
  $bad = "$box\bad.zip"
  [IO.File]::WriteAllBytes($bad, [byte[]](1..200))
  Copy-Item "$($set.HARNESS_PACKAGE).sha256" "$bad.sha256"
  $env:HARNESS_PACKAGE = $bad
  $said = (& $hs update) -join ' '
  Check ($said -match 'checksum' -and (& $hs --version) -eq $version) 'a damaged download is refused'
  # Without the small download, or with a damaged library, the whole package is taken.
  $whole = "$box\whole.zip"
  Copy-Item $set.HARNESS_PACKAGE $whole
  Copy-Item "$($set.HARNESS_PACKAGE).sha256" "$whole.sha256"
  Remove-Item "$app\app\node_modules\zod\package.json"
  $env:HARNESS_PACKAGE = $set.HARNESS_PACKAGE
  $said = (& $hs update) -join ' '
  Check ($said -match 'whole package' -and $said -match 'up to date' -and (Test-Path "$app\app\node_modules\zod\package.json")) 'a damaged installation is repaired by the whole package'
  $env:HARNESS_PACKAGE = $whole
  $said = (& $hs update) -join ' '
  Check ($said -match 'whole package' -and $said -match 'up to date') 'the whole package is taken when there is no small one'
  $env:HARNESS_PACKAGE = $set.HARNESS_PACKAGE

  $ErrorActionPreference = 'Continue' # Windows PowerShell makes an error of every line a program writes to its error output
  $said = (& $hs uninstall 2>&1 | ForEach-Object { "$_" }) -join "`n"
  $ErrorActionPreference = 'Stop'
  Write-Host $said
  Check (-not (Test-Path $app)) 'uninstall removes the program'
  Check ($said -notmatch 'cannot find') 'without complaints'
  Check (Test-Path "$box\home\.harness\settings.json") 'and keeps the user''s data'
  Check ((Get-UserPath).Trim(';') -eq $pathBefore.Trim(';')) 'the user PATH is as it was before'
  if ($System) { Check (-not (Test-Path "$box\home\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Harness-Studio.lnk")) 'the Start menu entry is gone' }
  Write-Host "PASS: $($tally.passed) checks" -ForegroundColor Green
} catch {
  # On the build machine the reason is also put on the run's page, which can be read without signing in.
  if ($env:GITHUB_ACTIONS) {
    $why = "$($_.Exception.Message) | $($_.InvocationInfo.PositionMessage)"
    $log = "$box\home\.harness\data\logs\launcher.log"
    if (Test-Path $log) { $why += "`nlog:`n" + ((Get-Content $log -Tail 25) -join "`n") }
    Write-Host ('::error::' + $why.Replace('%', '%25').Replace("`r", '').Replace("`n", '%0A'))
  }
  if (Test-Path "$box\home\.harness\data\logs\launcher.log") { Get-Content "$box\home\.harness\data\logs\launcher.log" -Tail 40 | Out-Host }
  throw
} finally {
  if (Test-Path "$($set.HARNESS_INSTALL_DIR)\bin\harness-studio.cmd") { & "$($set.HARNESS_INSTALL_DIR)\bin\harness-studio.cmd" stop | Out-Null }
  Set-Location $here
  foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
  Remove-Item -Recurse -Force -LiteralPath $box -ErrorAction SilentlyContinue
}
