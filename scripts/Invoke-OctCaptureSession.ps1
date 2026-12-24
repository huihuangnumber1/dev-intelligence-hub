[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$Key,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$Digest,
    [Parameter(Mandatory)][Guid]$Attempt,
    [Parameter(Mandatory)][ValidateRange(1,8)][int]$Slot
)
$ErrorActionPreference = 'Stop'
$oct = & "$PSScriptRoot\Read-OctHost.ps1"
$runner = Join-Path $oct.workspaceRoot 'Config\RepoPool\RepoPool.ps1'
$config = Join-Path $oct.workspaceRoot "Config\MyDashboard\QtUi\$Key.session.json"
$script = Join-Path $oct.workspaceRoot 'Artifacts\vangogh-quick-tests\dashboard_capture.py'
$dir = Join-Path $oct.workspaceRoot "Evidence\MyDashboard\QtUi\$Attempt"
$repo = Join-Path $oct.repoPoolRoot "repo$Slot"
$registration = Join-Path $oct.workspaceRoot "Config\RepoPool\slot$Slot.json"
$env:GIT_OPTIONAL_LOCKS = '0'
$env:GIT_NO_LAZY_FETCH = '1'
$env:GIT_TERMINAL_PROMPT = '0'
$env:OCT_UI_SCRIPTS = $PSScriptRoot
if ((Get-FileHash $runner).Hash -ne 'A7B7DC9F178E8A5B03F6207564B4B30542C8E214D0BF0403CAE86BC1F4DFF119' -or
    (Get-FileHash $config).Hash -ne $Digest) { throw 'Changed session inputs' }
$plan = Get-Content -LiteralPath $config -Raw -Encoding UTF8 | ConvertFrom-Json
if ($plan.repository -cne $oct.repository -or $Slot -notin $plan.pool -or
    (Get-FileHash $script).Hash -ne $plan.runnerSha256) { throw 'Wrong session binding' }
$python = (Get-ItemProperty 'HKCU:\Software\Python\PythonCore\3.13\InstallPath' -ErrorAction SilentlyContinue).ExecutablePath
if (!$python) { $python = (Get-ItemProperty 'HKLM:\Software\Python\PythonCore\3.13\InstallPath').ExecutablePath }
if (!(Test-Path $python -PathType Leaf)) { throw 'Missing local Python' }
$parent = "dashboard-ui-$Key"
$session = "MyDashboard-$Attempt"
$label = "Capture $($plan.headOid)"
$before = & $runner -Action inspect -Slot $Slot | ConvertFrom-Json
if ($before.registry.state -ne 'released' -or $before.filesystem -ne 'repository' -or
    $before.snapshot.origin -notmatch $oct.originPattern -or $before.matching_processes.Count -or
    $before.snapshot.status.Count -or (Test-Path $dir)) { throw 'Unavailable capture checkout' }
[void](New-Item -ItemType Directory -Path $dir)
$before.snapshot | ConvertTo-Json | Set-Content "$dir\original.json" -Encoding UTF8
$entry = $script
if ($plan.live) {
    $env:OCT_CAPTURE_ROOT = $oct.workspaceRoot
    $env:OCT_CAPTURE_RUNNER_HASH = $plan.runnerSha256
    $entry = Join-Path $PSScriptRoot 'qt_test_desktop.py'
}
$arguments = @('-I','-B','-X','utf8',$entry,$Key,$Digest,"$Attempt","$Slot")
try {
    & $runner -Action run -Slot $Slot -Role main -ParentTask $parent -Purpose 'Capture session tests' -Session $session -Configuration $label -ProcessesReviewed -IgnoredReviewed -Program $python -ProgramArgs $arguments *> "$dir\worker.log"
    $code = $LASTEXITCODE
} finally {
    $lease = Get-Content $registration -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($lease.state -eq 'occupied' -and $lease.parent_task -eq $parent -and $lease.session -eq $session) {
        $after = & $runner -Action inspect -Slot $Slot | ConvertFrom-Json
        if ($after.snapshot.head -cne $lease.snapshot.head -or $after.snapshot.branch -cne $lease.snapshot.branch -or
            $after.snapshot.status.Count -or $after.matching_processes.Count -or (Test-Path "$dir\restore-pending")) {
            throw 'Retain lease until original checkout and build are restored'
        }
        & $runner -Action release -Slot $Slot -ParentTask $parent -Configuration $label -ProcessesReviewed -IgnoredReviewed -SavedEvidence $dir | Out-Null
        $released = Get-Content $registration -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($released.session -eq $session -and $released.state -ne 'released') { throw 'Release not confirmed' }
        [IO.File]::WriteAllText("$dir\released.txt", "$Slot")
    }
}
if ($code -or !(Test-Path "$dir\released.txt")) { throw 'Capture session failed' }
Get-Content -LiteralPath "$dir\session-result.json" -Raw -Encoding UTF8
