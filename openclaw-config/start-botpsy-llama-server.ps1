# Kept under its old name because scripts/stack.mjs calls this file (contract: -Port, pid file in $env:BOTPSY_LOG_DIR, exit 0 when /health is ok).
# It now delegates to the model-parameterised launcher start-llama-server.ps1, which serves the registry default (openclaw-config/brain-models.json,
# "default") unless BRAIN_MODEL names another entry. BotPsy-0.8B stays available as the documented fallback: BRAIN_MODEL=botpsy-0.8b.
param([int]$Port = 8089, [int]$Ctx = 0, [int]$Threads = 0)
# Half the logical processors (at least 2): the machine stays usable and cool while the brain thinks.
if ($Threads -le 0) { $Threads = if ($env:BRAIN_THREADS) { [int]$env:BRAIN_THREADS } else { [Math]::Max(2, [Math]::Min(4, [int]($env:NUMBER_OF_PROCESSORS) / 2)) } }
& (Join-Path $PSScriptRoot "start-llama-server.ps1") -Port $Port -Ctx $Ctx -Threads $Threads
exit $LASTEXITCODE
