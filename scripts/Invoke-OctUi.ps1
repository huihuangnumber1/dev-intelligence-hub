param(
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$Key,
    [Parameter(Mandatory)][Guid]$RequestId,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$ProfileHash,
    [Parameter(Mandatory)][Guid]$Attempt,
    [switch]$Automatic
)
$ErrorActionPreference = 'Stop'
$oct = & "$PSScriptRoot\Read-OctHost.ps1"
$pool = Join-Path $oct.workspaceRoot 'Config\RepoPool'
$runner = Join-Path $pool 'RepoPool.ps1'
$plan = Join-Path $oct.workspaceRoot "Config\MyDashboard\QtUi\$Key.json"
$dir = Join-Path $oct.workspaceRoot "Evidence\MyDashboard\QtUi\$Attempt"
if ($Automatic) { $plan = "$dir\recipe.json" }
$driver = Join-Path $PSScriptRoot 'run-oct-ui.py'
$env:GIT_OPTIONAL_LOCKS = '0'
$env:GIT_NO_LAZY_FETCH = '1'
$env:GIT_TERMINAL_PROMPT = '0'
if ((Get-FileHash $runner).Hash -ne 'A7B7DC9F178E8A5B03F6207564B4B30542C8E214D0BF0403CAE86BC1F4DFF119' -or
    (Get-FileHash $plan).Hash -ne $ProfileHash) { throw 'Changed UI inputs' }
$profile = Get-Content -LiteralPath $plan -Raw -Encoding UTF8 | ConvertFrom-Json
$slot = [int]$profile.slot
if ($slot -lt 1 -or $slot -gt 8) { throw 'Invalid slot' }
$repo = Join-Path $oct.repoPoolRoot "repo$slot"
$parent = "dashboard-ui-$Key"
$python = (Get-ItemProperty 'HKCU:\Software\Python\PythonCore\3.13\InstallPath' -ErrorAction SilentlyContinue).ExecutablePath
if (!$python) { $python = (Get-ItemProperty 'HKLM:\Software\Python\PythonCore\3.13\InstallPath').ExecutablePath }
if (!(Test-Path -LiteralPath $python -PathType Leaf)) { throw 'Missing UI runtime' }
if (!$Automatic) { [void](New-Item -ItemType Directory -Path $dir) }

function Test-DesktopBusy {
    $active = @(Get-Process -Name VanGogh,GuiTest,FBuild,msfastbuild,MSBuild,nmake,qmake,cl,link -ErrorAction SilentlyContinue)
    return $active.Count -gt 0
}
function Save-UiWait([string]$State) {
    @{requestId="$RequestId"; attempt="$Attempt"; profileHash=$ProfileHash; state=$State} |
        ConvertTo-Json | Set-Content -LiteralPath "$dir\receipt.json" -Encoding UTF8
}
$registered = Get-Content -LiteralPath "$pool\slot$slot.json" -Raw -Encoding UTF8 | ConvertFrom-Json
if ((Test-DesktopBusy) -or ($registered.state -ne 'released' -and ($Automatic -or $registered.parent_task -ne $parent))) {
    Save-UiWait 'busy'
    exit 0
}
if (!$Automatic -and $registered.snapshot.head -ne $profile.headOid) {
    Save-UiWait 'needs_build'
    exit 0
}
$configuration = "VanGogh Mock x64 Release $($profile.headOid)"
$program = $python
$arguments = @('-I','-B','-X','utf8',$driver,$Key,"$RequestId",$ProfileHash,"$Attempt")
if ($Automatic) {
    $program = "$PSHOME\powershell.exe"
    $arguments = @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',"$PSScriptRoot\Invoke-OctCandidate.ps1",
        '-Key',$Key,'-RequestId',"$RequestId",'-RecipeHash',$ProfileHash,'-Attempt',"$Attempt")
}
$session = "MyDashboard-$Attempt"
try {
    & $runner -Action run -Slot $slot -Role main -ParentTask $parent -Purpose 'Native Qt test' -Session $session -Configuration $configuration -ProcessesReviewed -IgnoredReviewed -Program $program -ProgramArgs $arguments *> "$dir\worker.log"
    $code = $LASTEXITCODE
} finally {
    $lease = Get-Content -LiteralPath "$pool\slot$slot.json" -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($lease.state -eq 'occupied' -and $lease.parent_task -eq $parent -and $lease.session -eq $session) {
        if ($Automatic -and !(Test-Path -LiteralPath "$dir\restored.json")) { throw 'Verify original checkout before release' }
        if ($Automatic -or !(Test-DesktopBusy)) {
            & $runner -Action release -Slot $slot -ParentTask $parent -Configuration $configuration -ProcessesReviewed -IgnoredReviewed -SavedEvidence $dir
            if ($LASTEXITCODE) { throw 'Could not release slot' }
        }
    }
}
if ($code -or !(Test-Path -LiteralPath "$dir\receipt.json")) { throw 'Incomplete Qt run' }
