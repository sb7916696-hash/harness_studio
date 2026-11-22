# Keeps Windows from idle-sleeping while the process whose command line matches -Pattern is running, then exits.
# It calls SetThreadExecutionState (the standard keep-awake request); it changes no power settings and ends with this process.
param([Parameter(Mandatory = $true)][string]$Pattern)
Add-Type -Namespace Win32 -Name Power -MemberDefinition '[System.Runtime.InteropServices.DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'
$ES_CONTINUOUS = 0x80000000; $ES_SYSTEM_REQUIRED = 0x00000001
while ($true) {
  $alive = Get-CimInstance Win32_Process -Filter "Name like 'python%'" | Where-Object { $_.CommandLine -match $Pattern }
  if (-not $alive) { break }
  [void][Win32.Power]::SetThreadExecutionState($ES_CONTINUOUS -bor $ES_SYSTEM_REQUIRED)
  Start-Sleep -Seconds 30
}
[void][Win32.Power]::SetThreadExecutionState($ES_CONTINUOUS)
