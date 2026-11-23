# Starts the local llama-server that serves qvac/BotPsy-0.8B (Q8_0) on 127.0.0.1:8089 (idempotent, hidden, loopback only).
# OpenClaw's `llama-cpp` provider ("existing llama-server" mode) and the vci-router worker (backend llama-server) both talk to it.
# Model: D:\models\botpsy-0.8b\botpsy-0.8b-q8_0.gguf (revision 17bb36aa..., sha256 3ad45ab7...). Override with BOTPSY_GGUF / LLAMA_SERVER_EXE.
param([int]$Port = 8089, [int]$Ctx = 16384, [int]$Threads = 6)
$gguf = if ($env:BOTPSY_GGUF) { $env:BOTPSY_GGUF } else { "D:\models\botpsy-0.8b\botpsy-0.8b-q8_0.gguf" }
$exe = $env:LLAMA_SERVER_EXE
if (-not $exe) { $exe = (Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\ggml.llamacpp_*\llama-server.exe" | Select-Object -First 1).FullName }
if (-not (Test-Path $gguf)) { throw "model file missing: $gguf" }
try { $h = Invoke-RestMethod "http://127.0.0.1:$Port/health" -TimeoutSec 2; if ($h.status -eq "ok") { "llama-server already healthy on $Port"; exit 0 } } catch {}
$logs = if ($env:BOTPSY_LOG_DIR) { $env:BOTPSY_LOG_DIR } else { "D:\models\botpsy-0.8b\logs" }
New-Item -ItemType Directory -Force $logs | Out-Null
# --reasoning off: the template thinks by default (reasoning_content), which cost 4x latency for no routing benefit. --jinja: use the GGUF's own Qwen3.5 chat template and its native tool-call parser. -ngl 0: CPU only (faster decode than the iGPU here).
$args = @("--model", $gguf, "--alias", "botpsy-0.8b", "--host", "127.0.0.1", "--port", $Port, "--ctx-size", $Ctx, "--jinja", "--reasoning", "off", "--threads", $Threads, "-ngl", "0",
          "--temp", "0.3", "--top-p", "0.95", "--top-k", "20", "--presence-penalty", "1.5")
$p = Start-Process -FilePath $exe -ArgumentList $args -WindowStyle Hidden -PassThru -RedirectStandardOutput "$logs\llama-server.out.log" -RedirectStandardError "$logs\llama-server.err.log"
$p.Id | Out-File -Encoding ascii "$logs\llama-server.pid"
for ($i = 0; $i -lt 60; $i++) { Start-Sleep 1; try { if ((Invoke-RestMethod "http://127.0.0.1:$Port/health" -TimeoutSec 2).status -eq "ok") { "llama-server ready on $Port (pid $($p.Id))"; exit 0 } } catch {} }
throw "llama-server did not become healthy within 60 s; see $logs"
