param(
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$Key,
    [Parameter(Mandatory)][Guid]$RequestId,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$RecipeHash,
    [Parameter(Mandatory)][Guid]$Attempt
)
# Only invoked inside RepoPool.run. Never use a command or path supplied by a PR.
$ErrorActionPreference = 'Stop'
$oct = & "$PSScriptRoot\Read-OctHost.ps1"
$dir = Join-Path $oct.workspaceRoot "Evidence\MyDashboard\QtUi\$Attempt"
$recipe = "$dir\recipe.json"
$binding = Join-Path $oct.workspaceRoot 'Config\MyDashboard\QtUi\host.json'
$git = $oct.git
$env:GIT_OPTIONAL_LOCKS = '0'
$env:GIT_NO_LAZY_FETCH = '1'
$env:GIT_TERMINAL_PROMPT = '0'
$env:GIT_LFS_SKIP_SMUDGE = '1'
$python = (Get-ItemProperty 'HKCU:\Software\Python\PythonCore\3.13\InstallPath' -ErrorAction SilentlyContinue).ExecutablePath
if (!$python) { $python = (Get-ItemProperty 'HKLM:\Software\Python\PythonCore\3.13\InstallPath').ExecutablePath }
. "$PSScriptRoot\Build-OctUiRelease.ps1"

function Set-QtStage([string]$Value) {
    [IO.File]::WriteAllText("$dir\stage.txt", $Value)
}
function Invoke-QtGit {
    $output = & $git -c core.hooksPath=NUL -c submodule.recurse=false @args
    if ($LASTEXITCODE -ne 0) { throw 'Git operation failed' }
    return $output
}
function Assert-QtIdle {
    if (Get-Process VanGogh,GuiTest,FBuild,msfastbuild,MSBuild,nmake,qmake,cl,link -ErrorAction SilentlyContinue) {
        throw 'Build tools or desktop still active'
    }
}
function Assert-QtFiles {
    foreach ($file in $approved.files) {
        if ($file.path -notmatch '^(Scripts/FastBuild\.bat|\.fastbuild/(VanGogh-release-x64/usa/)?(FastBuild\.bat|driver/[A-Za-z0-9.-]+\.(ps1|bat)))$' -or
            (Get-FileHash -LiteralPath "$repo\$($file.path)").Hash -ne $file.hash) { throw 'Unexpected build tool' }
    }
    if ((Get-FileHash -LiteralPath "$runtime\configs\DatabaseParameters.cfg").Hash -ne $approved.databaseSha256) { throw 'Database binding changed' }
}
function Assert-QtClean([string]$Expected) {
    if ((Invoke-QtGit rev-parse HEAD) -ne $Expected -or (Invoke-QtGit status --porcelain=v1 --untracked-files=all)) {
        throw 'Slot changed'
    }
}
function Restore-QtResources {
    # Materialize only pointers with an object already present in local LFS.
    if ((Invoke-QtGit lfs ls-files --long) -match '^[a-f0-9]{64} - ') {
        Invoke-QtGit lfs checkout | Out-Null
        if ((Invoke-QtGit lfs ls-files --long) -match '^[a-f0-9]{64} - ') { throw 'Missing local LFS data' }
    }
}
Set-QtStage 'preparing'
if ((Get-FileHash $recipe).Hash -ne $RecipeHash) { throw 'Recipe changed' }
$inputPlan = Get-Content $recipe -Raw -Encoding UTF8 | ConvertFrom-Json
if ((Get-FileHash $binding).Hash -ne $inputPlan.hostHash) { throw 'Host configuration changed' }
$local = Get-Content $binding -Raw -Encoding UTF8 | ConvertFrom-Json
$slot = [int]$inputPlan.slot
$region = $inputPlan.region
$head = $inputPlan.headOid
$repo = Join-Path $oct.repoPoolRoot "repo$slot"
$approved = @($local.slots | Where-Object { $_.slot -eq $slot -and $_.region -eq $region })
if ($local.enabled -ne $true -or $approved.Count -ne 1 -or $approved[0].files.Count -lt 2 -or
    $slot -notin (1..8) -or $region -cnotin 'CN','USA' -or $head -cnotmatch '^[a-f0-9]{40}$' -or
    $inputPlan.baseOid -cnotmatch '^[a-f0-9]{40}$' -or $local.sourceRoot -notmatch $oct.sourcePattern -or
    (Get-Location).Path -ne $repo -or [IO.Path]::GetFullPath((Invoke-QtGit rev-parse --show-toplevel)) -ne $repo -or
    (Invoke-QtGit remote get-url origin) -notmatch $oct.originPattern) {
    throw 'Wrong Qt target'
}
$approved = $approved[0]
$runtime = if ($region -eq 'CN') { "$repo\Projects\Apps\build\release" } else { "$repo\.fastbuild\VanGogh-release-x64\usa\release" }
$prior = Invoke-QtGit rev-parse HEAD
$branch = [string](Invoke-QtGit branch --show-current)
$previous = @{head=$prior;branch=$branch;slot=$slot;region=$region}
$previous | ConvertTo-Json | Set-Content "$dir\original.json" -Encoding UTF8
Assert-QtClean $prior
Assert-QtIdle
$switched = $false
$built = $false
$exe = "$runtime\VanGogh.exe"
$saved = "$repo\.fastbuild\VanGogh-release-x64\dashboard-original-$Attempt.exe"
try {
    Assert-QtFiles
    if ($null -ne $inputPlan.pullRequest) {
        $number = [int]$inputPlan.pullRequest
        if ($number -lt 1) { throw 'Wrong PR' }
        $remote = "https://github.com/$($oct.repository).git"
        $ref = "refs/pull/$number/head"
        $credential = @('-c','credential.helper=','-c','credential.helper=!gh auth git-credential')
        $current = Invoke-QtGit @credential ls-remote --refs $remote $ref
        if ($current -cne ($head + [char]9 + $ref)) { throw 'PR Head changed' }
        Invoke-QtGit @credential fetch --quiet --no-tags --no-write-fetch-head --no-recurse-submodules --no-auto-maintenance -- $remote $ref
    } else {
        $source = $local.sourceRoot
        & $git -C $source merge-base --is-ancestor $inputPlan.baseOid $head
        if ($LASTEXITCODE) { throw 'Invalid Issue base' }
        if ($prior -ne $head) {
            Invoke-QtGit fetch --quiet --no-tags --no-write-fetch-head --no-recurse-submodules --no-auto-maintenance -- $source $head
        }
    }
    if ((Invoke-QtGit rev-parse --verify "$head^{commit}") -cne $head) { throw 'Unknown candidate' }
    $delta = @(Invoke-QtGit diff --no-renames --name-only $prior $head --)
    if ($delta -match '^(Scripts/FastBuild\.bat|\.fastbuild/|Projects/Apps/build/|\.gitmodules$|\.lfsconfig$)') { throw 'Protected build inputs' }
    $entries = @(Invoke-QtGit ls-tree -r $head)
    if (!$entries.Count -or $entries -match '^(120000|160000) ') { throw 'Unexpected checkout entries' }
    Assert-QtClean $prior
    Assert-QtIdle
    if ($prior -cne $head) {
        Invoke-QtGit -c advice.detachedHead=false switch --quiet --no-overwrite-ignore --detach $head
        $switched = $true
        Restore-QtResources
    }
    Assert-QtClean $head
    Assert-QtFiles
    Set-QtStage 'building'
    if ($switched -and (Test-Path -LiteralPath $exe -PathType Leaf)) {
        $previous.image = (Get-FileHash -LiteralPath $exe).Hash
        [IO.File]::Copy($exe, $saved)
        if ((Get-FileHash -LiteralPath $saved).Hash -ne $previous.image) { throw 'Original image changed' }
        $previous | ConvertTo-Json | Set-Content "$dir\original.json" -Encoding UTF8
    }
    $sha = Invoke-OctUiBuild -Repo $repo -Head $head -Region $region -Evidence $dir -Previous $prior -Phase 'candidate'
    $built = $true
    if ($sha -cnotmatch '^[a-f0-9]{64}$' -or (Get-FileHash "$runtime\VanGogh.exe").Hash -ne $sha) { throw 'Build evidence missing' }
    $plan = @{slot=$slot;headOid=$head;region=$region;buildSha256=$sha;databaseSha256=$approved.databaseSha256;cases=@($inputPlan.cases)}
    if ($inputPlan.cases.scenario -contains 'fixed-mesh') {
        $protocol = & $python -I -B -X utf8 "$PSScriptRoot\build-oct-mesh-reader.py" --repo $repo --head $head --region $region --evidence $dir --build-sha256 $sha
        if ($LASTEXITCODE) { throw 'Protocol reader unavailable' }
        $plan.protocolLocal = $true
        $plan.protocolSha256 = ($protocol | ConvertFrom-Json).protocolSha256
    }
    Assert-QtClean $head
    Assert-QtFiles
    if ((Get-FileHash $binding).Hash -ne $inputPlan.hostHash) { throw 'Approval changed' }
    $plan | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath "$dir\plan.json" -Encoding UTF8
    $hash = (Get-FileHash "$dir\plan.json").Hash.ToLowerInvariant()
    Set-QtStage 'testing'
    & $python -I -B -X utf8 "$PSScriptRoot\run-oct-ui.py" $Key "$RequestId" $hash "$Attempt" prepared
    if ($LASTEXITCODE -or !(Test-Path "$dir\receipt.json")) { throw 'Missing test result' }
} finally {
    Set-QtStage 'restoring'
    Assert-QtIdle
    if ($switched) {
        Assert-QtClean $head
        if ($branch) {
            if ((Invoke-QtGit rev-parse --verify "refs/heads/$branch") -ne $prior) { throw 'Original branch changed' }
            Invoke-QtGit switch --quiet --no-overwrite-ignore -- $branch
        } else {
            Invoke-QtGit switch --quiet --no-overwrite-ignore --detach $prior
        }
        Restore-QtResources
        Assert-QtClean $prior
        if ($built) {
            try {
                Assert-QtFiles
                $previous.build = Invoke-OctUiBuild -Repo $repo -Head $prior -Region $region -Evidence $dir -Previous $head -Phase 'restore'
            } catch {
                # Keep the lease if the build tree needs inspection. Never
                # leave the candidate binary paired with the original source.
                Assert-QtIdle
                if ($previous.image -and (Get-FileHash -LiteralPath $saved).Hash -eq $previous.image -and
                    (Get-FileHash -LiteralPath $exe).Hash -eq $sha) {
                    [IO.File]::Replace($saved, $exe, [NullString]::Value)
                }
                throw
            }
        }
        if ($previous.image -and (Get-FileHash -LiteralPath $saved).Hash -eq $previous.image) {
            [IO.File]::Delete($saved)
        }
    }
    Assert-QtClean $prior
    Assert-QtIdle
    if ([string](Invoke-QtGit branch --show-current) -cne $branch) { throw 'Unexpected branch on restore' }
    $previous | ConvertTo-Json | Set-Content "$dir\restored.json" -Encoding UTF8
}
