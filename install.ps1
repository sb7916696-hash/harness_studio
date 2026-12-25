# Harness-Studio installer for Windows. The README says how to run it.
#
# What it does, for the current user only and without administrator rights:
#   1. downloads the newest release from GitHub and checks it against its published SHA-256 checksum
#   2. puts the program in %LOCALAPPDATA%\Programs\Harness-Studio (it brings its own Node.js)
#   3. adds its bin folder to your user PATH, and a Start menu entry
#   4. offers to download the browser the agent tests web pages in
# It changes no firewall, antivirus or other Windows security setting. "harness-studio uninstall" takes everything out again.
#
# For scripts: HARNESS_YES=1 answers every question with yes; HARNESS_PACKAGE=<zip> installs a file you already have;
# HARNESS_INSTALL_DIR=<folder> installs somewhere else; HARNESS_NO_PATH=1 leaves PATH and Start menu alone;
# HARNESS_NO_BROWSER=1 leaves the browser out.

& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  $repo = 'https://github.com/sb7916696-hash/harness_studio'
  $file = 'harness-studio-win-x64.zip'
  $target = if ($env:HARNESS_INSTALL_DIR) { [IO.Path]::GetFullPath($env:HARNESS_INSTALL_DIR) } else { Join-Path $env:LOCALAPPDATA 'Programs\Harness-Studio' }
  $yes = $env:HARNESS_YES -eq '1'

  function Say([string]$text) { Write-Host "  $text" }
  function Step([string]$text) { Write-Host ''; Write-Host $text -ForegroundColor Cyan }
  function Confirm-Yes([string]$question) {
    if ($yes) { return $true }
    $answer = Read-Host "  $question [Y/n]"
    return ($answer -eq '' -or $answer -match '^\s*(y|yes)\s*$')
  }
  # A folder is only ever replaced when it is an earlier Harness-Studio.
  function Test-Ours([string]$folder) {
    $mark = Join-Path $folder 'harness-studio.install.json'
    if (-not (Test-Path -LiteralPath $mark)) { return $false }
    try { return ((Get-Content -Raw -LiteralPath $mark | ConvertFrom-Json).app -eq 'harness-studio') } catch { return $false }
  }
  # Reads and writes the user's own PATH as it is stored, so that entries such as %USERPROFILE%\bin stay as they are.
  function Add-UserPath([string]$folder) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
    try {
      $now = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
      $kind = if ($now -ne '') { $key.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
      if (($now -split ';' | ForEach-Object { $_.TrimEnd('\') }) -notcontains $folder.TrimEnd('\')) {
        $key.SetValue('Path', ((@($now.TrimEnd(';'), $folder) | Where-Object { $_ }) -join ';'), $kind)
        # Clearing a variable that is not there changes nothing, and tells running programs to read the settings again.
        [Environment]::SetEnvironmentVariable('HARNESS_STUDIO_REFRESH', $null, 'User')
      }
    } finally { $key.Close() }
    if (($env:Path -split ';') -notcontains $folder) { $env:Path = "$env:Path;$folder" }
  }

  $work = Join-Path ([IO.Path]::GetTempPath()) ('harness-studio-' + [Guid]::NewGuid().ToString('N'))
  try {
    Write-Host ''
    Write-Host 'Harness-Studio' -ForegroundColor White
    if (-not [Environment]::Is64BitOperatingSystem -or [Environment]::OSVersion.Version.Major -lt 10) { throw 'It needs 64-bit Windows 10 or newer.' }
    $update = Test-Ours $target
    if ((Test-Path -LiteralPath $target) -and -not $update -and (Get-ChildItem -LiteralPath $target -Force | Select-Object -First 1)) { throw "The folder $target already holds something else. Nothing was changed." }
    Say $(if ($update) { "This updates the program in $target" } else { "This installs the program in $target" })
    Say 'and adds the command "harness-studio" for your user account. No administrator rights are needed.'
    if (-not (Confirm-Yes 'Continue?')) { Say 'Nothing was changed.'; return }

    Step 'Downloading'
    New-Item -ItemType Directory -Force -Path $work | Out-Null
    $zip = Join-Path $work $file
    if ($env:HARNESS_PACKAGE) {
      Copy-Item -LiteralPath $env:HARNESS_PACKAGE -Destination $zip
      Copy-Item -LiteralPath ($env:HARNESS_PACKAGE + '.sha256') -Destination ($zip + '.sha256')
    } else {
      [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
      $from = "$repo/releases/latest/download/$file"
      Say $from
      $curl = Join-Path $env:SystemRoot 'System32\curl.exe'
      if (Test-Path -LiteralPath $curl) {
        & $curl --fail --location --connect-timeout 15 --speed-limit 1000 --speed-time 30 --retry 5 --retry-delay 3 --retry-connrefused --progress-bar --output $zip $from
        if ($LASTEXITCODE -ne 0) { throw "The download failed (curl error $LASTEXITCODE). Check your internet connection and run the same command again." }
        & $curl --fail --location --connect-timeout 15 --retry 5 --retry-delay 3 --retry-connrefused --silent --show-error --output ($zip + '.sha256') "$from.sha256"
        if ($LASTEXITCODE -ne 0) { throw "The download failed (curl error $LASTEXITCODE). Check your internet connection and run the same command again." }
      } else {
        Invoke-WebRequest -UseBasicParsing -Uri $from -OutFile $zip
        Invoke-WebRequest -UseBasicParsing -Uri "$from.sha256" -OutFile ($zip + '.sha256')
      }
    }
    $expected = ((Get-Content -Raw -LiteralPath ($zip + '.sha256')).Trim() -split '\s+')[0]
    $actual = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash
    if ($expected -notmatch '^[0-9a-fA-F]{64}$' -or $actual -ne $expected) { throw 'The download does not match its published checksum, so it was not installed. Run the same command again.' }
    Say 'Checksum matches.'

    Step 'Installing'
    $new = Join-Path $work 'new'
    New-Item -ItemType Directory -Force -Path $new | Out-Null
    $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
    if (Test-Path -LiteralPath $tar) { & $tar -xf $zip -C $new; if ($LASTEXITCODE -ne 0) { throw 'The download could not be unpacked.' } }
    else { Expand-Archive -LiteralPath $zip -DestinationPath $new }
    $new = Join-Path $new 'Harness-Studio'
    if (-not (Test-Ours $new)) { throw 'The download is not a Harness-Studio package.' }
    if ($update) {
      $node = Join-Path $target 'runtime\node.exe'
      if (Test-Path -LiteralPath $node) { & $node (Join-Path $target 'app\bin\harness-studio.mjs') stop | ForEach-Object { Say $_ } }
      $old = "$target.old"
      if (Test-Path -LiteralPath $old) {
        if (-not (Test-Ours $old)) { throw "$old is in the way. Nothing was changed." }
        Remove-Item -Recurse -Force -LiteralPath $old
      }
      # Windows can hold the folder for a moment after the program stopped.
      for ($i = 0; $i -lt 20; $i++) { try { Move-Item -LiteralPath $target -Destination $old -ErrorAction Stop; break } catch { Start-Sleep 1 } }
      if (Test-Path -LiteralPath $target) { throw "Some program still uses $target. Close the AI apps that Harness-Studio is connected to and run this again. Nothing was changed." }
    } elseif (Test-Path -LiteralPath $target) { Remove-Item -Force -LiteralPath $target }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) | Out-Null
    try { Copy-Item -Recurse -LiteralPath $new -Destination $target }
    catch {
      # Put the earlier version back rather than leave half a new one.
      if (Test-Path -LiteralPath $target) { Remove-Item -Recurse -Force -LiteralPath $target }
      if ($update) { Move-Item -LiteralPath $old -Destination $target }
      throw
    }
    if ($update) { Remove-Item -Recurse -Force -LiteralPath $old -ErrorAction SilentlyContinue }
    $bin = Join-Path $target 'bin'
    $command = Join-Path $bin 'harness-studio.cmd'
    $version = (Get-Content -Raw -LiteralPath (Join-Path $target 'harness-studio.install.json') | ConvertFrom-Json).version
    if ($env:HARNESS_NO_PATH -ne '1') {
      Add-UserPath $bin
      # The Start menu entry is a convenience: without it the program works just the same.
      try {
        $shell = New-Object -ComObject WScript.Shell
        $link = $shell.CreateShortcut((Join-Path ([Environment]::GetFolderPath('Programs')) 'Harness-Studio.lnk'))
        $link.TargetPath = $command
        $link.WorkingDirectory = $env:USERPROFILE
        $link.WindowStyle = 7
        $link.Description = 'A coding agent on your own computer'
        $link.Save()
      } catch { Say 'No Start menu entry could be made; the command works.' }
      $apps = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Harness-Studio'
      New-Item -Force -Path $apps | Out-Null
      $entries = @{ DisplayName = 'Harness-Studio'; DisplayVersion = $version; Publisher = 'Harness-Studio'; InstallLocation = $target; UninstallString = "cmd.exe /c `"`"$command`" uninstall`"" }
      foreach ($entry in $entries.GetEnumerator()) { Set-ItemProperty -Path $apps -Name $entry.Key -Value $entry.Value }
      foreach ($name in 'NoModify', 'NoRepair') { Set-ItemProperty -Path $apps -Name $name -Value 1 -Type DWord }
    }
    Say "Harness-Studio $version is installed."

    if ($env:HARNESS_NO_BROWSER -ne '1') {
      Step 'Built-in browser'
      Say 'The agent opens and tests web pages in a browser of its own (about 100 MB). Without it everything else works.'
      if (Confirm-Yes 'Download it now?') {
        & (Join-Path $target 'runtime\node.exe') (Join-Path $target 'app\node_modules\playwright\cli.js') install --only-shell chromium
        if ($LASTEXITCODE -ne 0) { Say 'That did not work this time. The rest is ready; run the installer again later to retry.' }
      }
    }

    Step 'Ready'
    Say 'Type  harness-studio  in PowerShell or the command prompt. It opens in your browser.'
    Say 'On the first start it asks what it may do on this computer, and for an API key now or later.'
    if (-not $yes -and (Confirm-Yes 'Start it now?')) { & $command }
  } catch {
    Write-Host ''
    Write-Host "  Harness-Studio was not installed: $($_.Exception.Message)" -ForegroundColor Red
    if ($yes) { throw }
  } finally {
    if (Test-Path -LiteralPath $work) { Remove-Item -Recurse -Force -LiteralPath $work -ErrorAction SilentlyContinue }
  }
}
