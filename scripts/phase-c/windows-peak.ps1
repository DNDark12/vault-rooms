# Peak working set of each recorded PID. Run it before the process exits.
# Usage, one call per PID (-File cannot pass an array): powershell -File scripts/phase-c/windows-peak.ps1 -Id 1234
# Not yet run on Windows.
param([Parameter(Mandatory = $true)][int[]]$Id)

Get-Process -Id $Id | Select-Object Id, PeakWorkingSet64
