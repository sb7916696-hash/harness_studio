# Model-parameterised launcher for the local brain's llama-server (127.0.0.1, loopback only, idempotent, hidden).
# Model = an entry of openclaw-config/brain-models.json: -Model <name>, else $env:BRAIN_MODEL, else the registry's "default".
# OpenClaw's `llama-cpp` provider ("existing llama-server" mode) and the vci-router worker (backend llama-server) both talk to this server.
# Contract kept for scripts/stack.mjs: parameter -Port, a pid file `llama-server.pid` in $env:BOTPSY_LOG_DIR (default D:\models\botpsy-0.8b\logs),
# exit code 0 once /health is ok (or already healthy), non-zero otherwise. Override the binary with LLAMA_SERVER_EXE and the file with BRAIN_GGUF (or BOTPSY_GGUF).
param([string]$Model = "", [int]$Port = 8089, [int]$Ctx = 0, [int]$Threads = 6, [int]$WaitSeconds = 180)
$registry = Get-Content -Raw (Join-Path $PSScriptRoot "brain-models.json") | ConvertFrom-Json
if (-not $Model) { $Model = if ($env:BRAIN_MODEL) { $env:BRAIN_MODEL } else { $registry.default } }
$m = $registry.models.$Model
if ($null -eq $m) { throw "unknown model '$Model'; known: $(($registry.models.PSObject.Properties.Name) -join ', ')" }
$gguf = if ($env:BRAIN_GGUF) { $env:BRAIN_GGUF } elseif ($env:BOTPSY_GGUF -and $Model -eq "botpsy-0.8b") { $env:BOTPSY_GGUF } else { $m.gguf }
if ($Ctx -le 0) { $Ctx = [int]$m.ctx }
$exe = $env:LLAMA_SERVER_EXE
if (-not $exe) { $exe = (Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\ggml.llamacpp_*\llama-server.exe" | Select-Object -First 1).FullName }
if (-not (Test-Path $gguf)) { throw "model file missing: $gguf" }
try { $h = Invoke-RestMethod "http://127.0.0.1:$Port/health" -TimeoutSec 2; if ($h.status -eq "ok") { "llama-server already healthy on $Port"; exit 0 } } catch {}
$logs = if ($env:BOTPSY_LOG_DIR) { $env:BOTPSY_LOG_DIR } else { "D:\models\botpsy-0.8b\logs" }
New-Item -ItemType Directory -Force $logs | Out-Null
# --reasoning off: thinking costs 4x latency for no routing benefit. --jinja: the GGUF's own chat template and native tool-call parser. -ngl 0: CPU only.
$args = @("--model", $gguf, "--alias", $m.alias, "--host", "127.0.0.1", "--port", $Port, "--ctx-size", $Ctx, "--jinja", "--reasoning", "off", "--threads", $Threads, "-ngl", "0") + @($m.sampler)
$p = Start-Process -FilePath $exe -ArgumentList $args -WindowStyle Hidden -PassThru -RedirectStandardOutput "$logs\llama-server.out.log" -RedirectStandardError "$logs\llama-server.err.log"
$p.Id | Out-File -Encoding ascii "$logs\llama-server.pid"
try { $p.PriorityClass = "BelowNormal" } catch {}
for ($i = 0; $i -lt $WaitSeconds; $i++) { Start-Sleep 1; if ($p.HasExited) { throw "llama-server exited early (code $($p.ExitCode)); see $logs" }; try { if ((Invoke-RestMethod "http://127.0.0.1:$Port/health" -TimeoutSec 2).status -eq "ok") { "llama-server ($Model) ready on $Port (pid $($p.Id))"; exit 0 } } catch {} }
throw "llama-server did not become healthy within $WaitSeconds s; see $logs"
