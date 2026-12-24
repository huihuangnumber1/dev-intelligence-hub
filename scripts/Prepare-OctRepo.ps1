[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateRange(1,8)][int]$Slot,
    [Parameter(Mandatory)][ValidatePattern('^work-item-[a-f0-9]{64}$')][string]$Task,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{40}$')][string]$Head,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{40}$')][string]$Base,
    [Parameter(Mandatory)][ValidateRange(1,999999999)][int]$Issue,
    [Parameter(Mandatory)][ValidateLength(1,80)][string]$Branch,
    [Parameter(Mandatory)][ValidateSet('initialize','reuse')][string]$Action,
    [Parameter(Mandatory)][string]$Source,
    [switch]$Build
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$oct = & "$PSScriptRoot\Read-OctHost.ps1"
$pool = Join-Path $oct.workspaceRoot 'Config\RepoPool'
$runner = Join-Path $pool 'RepoPool.ps1'
$repo = Join-Path $oct.repoPoolRoot "repo$Slot"
$git = $oct.git
$origin = "https://github.com/$($oct.repository).git"
$cache = Join-Path $oct.workspaceRoot 'MiddleFile\OCT-GitLfs'
$wrapper = Join-Path $HOME '.codex\skills\fastbuild\assets\oct-repository-repo-slots\FastBuild.bat'
$wrapperHash = '511185252AA4B991A3F2AA497B94D651194B55A44116DE8FD67CF797F5FCF2CC'
$env:GIT_TERMINAL_PROMPT = '0'
$env:GIT_NO_LAZY_FETCH = '1'
$env:GIT_OPTIONAL_LOCKS = '0'
$env:GIT_LFS_SKIP_SMUDGE = '1'
if ((Get-FileHash $runner).Hash -ne 'A7B7DC9F178E8A5B03F6207564B4B30542C8E214D0BF0403CAE86BC1F4DFF119' -or
    (Get-FileHash $wrapper).Hash -ne $wrapperHash) { throw 'Unexpected RepoPool or FastBuild installation' }
if (($Branch -cne ('mydashboard/issue-' + $Task.Substring(10,24)) -and
     $Branch -cnotmatch "^mydashboard/issue-$Issue(?:-[a-z0-9]+)*\z") -or
    $Source -notmatch $oct.sourcePattern) { throw 'Unexpected task or cache' }

function Assert-DirectPath([string]$Path) {
    for ($p = [IO.Path]::GetFullPath($Path); $p; $p = [IO.Path]::GetDirectoryName($p)) {
        if ((Test-Path -LiteralPath $p) -and ((Get-Item -Force -LiteralPath $p).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Redirected path: $p"
        }
    }
}
function Invoke-SlotGit {
    & $git -C $repo @args
    if ($LASTEXITCODE) { throw "Git failed: $($args[0])" }
}
function Assert-Idle {
    if (@(Get-SmbOpenFile | Where-Object { $_.Path -like "$repo*" }).Count) { throw 'Remote slot in use' }
    $processes = Get-CimInstance Win32_Process
    if (@($processes | Where-Object { $_.ProcessId -ne $PID -and
        ($_.CommandLine -like "*$repo*" -or $_.ExecutablePath -like "$repo*" -or
        $_.Name -match '^(msfastbuild|FBuild|qmake|nmake|MSBuild|cl|link|GuiTest|VanGogh)\.exe$')
    }).Count) { throw 'Slot or local build tools in use' }
    $directory = [OctSlotDirectory]::CreateFile($repo, 1, 0, [IntPtr]::Zero, 3, 0x02000000, [IntPtr]::Zero)
    try { if ($directory.IsInvalid) { throw 'Cannot open slot directory exclusively' } }
    finally { $directory.Dispose() }
}
function Assert-Checkout {
    if (!(Test-Path -LiteralPath "$repo\.git" -PathType Container) -or
        [IO.Path]::GetFullPath((Invoke-SlotGit rev-parse --show-toplevel)) -ine $repo -or
        (Invoke-SlotGit remote get-url origin) -ne $origin -or (Invoke-SlotGit rev-parse HEAD) -ne $Head -or
        (Invoke-SlotGit branch --show-current) -cne $Branch -or (Invoke-SlotGit config --local lfs.storage) -ne $cache -or
        (Invoke-SlotGit status --porcelain=v1 --untracked-files=all)) { throw 'Checkout mismatch or local changes' }
    $ignored = @(Invoke-SlotGit ls-files --others --ignored --exclude-standard)
    if (($ignored -notcontains 'Scripts/FastBuild.bat') -or
        ($ignored -notmatch '^(Scripts/FastBuild\.bat|\.fastbuild/.*|Projects/Apps/build/.*)$') -or
        (Get-FileHash "$repo\Scripts\FastBuild.bat").Hash -ne $wrapperHash) { throw 'Unexpected ignored files' }
}

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class OctSlotDirectory {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFile(
        string name, uint access, uint share, IntPtr security, uint action, uint flags, IntPtr template);
}
'@
foreach ($path in @($repo, "$repo\.git", $Source, $cache)) { Assert-DirectPath $path }
& $git -C $Source merge-base --is-ancestor $Base $Head
if ($LASTEXITCODE) { throw 'Candidate is outside the Issue base' }
$files = @(& $git -C $Source ls-tree -r $Head)
if ($LASTEXITCODE -or !$files.Count -or ($files -match '^(?!100644 blob )|\s(\.gitmodules|\.lfsconfig|Scripts/FastBuild.bat)$')) {
    throw 'Unexpected tree entries'
}
if ($Build) {
    $runtime = $oct.buildRuntime
    $installation = $oct.buildManifest
    if ((Get-FileHash $installation).Hash -ne '7F2FBB5121D895E16CCCA2CFAE6FC968D2408857539B6B0B45B931D20DCB178A' -or
        ($env:FASTBUILD_BIN -and $env:FASTBUILD_BIN -ne $runtime)) { throw 'FastBuild installation changed' }
    $manifest = Get-Content $installation -Encoding UTF8 -Raw | ConvertFrom-Json
    $tools = @($manifest | Where-Object { $_.Path -like "$runtime\*" })
    if ($tools.Count -ne 25 -or @($tools | Where-Object { (Get-FileHash -LiteralPath $_.Path).Hash -ne $_.SHA256 }).Count) {
        throw 'FastBuild runtime mismatch'
    }
    $env:VanGoghVersion = $null
    $env:FASTBUILD_BIN = $runtime
    $env:FASTBUILD_DISTRIBUTED = '0'
    $env:FASTBUILD_CACHE_TRIM = '0'
    # The VC14 kit on this host has only the References folder in Program
    # Files. Adapt the pinned entry locally and keep all shared tools intact.
    $installed = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\8.1'
    if (!(Test-Path "$installed\Include\um\Windows.h")) {
        $sdk = $oct.sdkRoot
        foreach ($file in 'Include\um\Windows.h','Include\shared\winerror.h','Lib\winv6.3\um\x64\kernel32.lib','bin\x64\rc.exe','bin\x64\mt.exe') {
            Assert-DirectPath "$sdk\$file"
            if (!(Test-Path "$sdk\$file" -PathType Leaf)) { throw "Missing SDK file $file" }
        }
        $shim = Join-Path $oct.workspaceRoot "MiddleFile\MyDashboard-FastBuild\$Task"
        $entry = "$shim\scripts\InvokeOCTBuild.ps1"
        Assert-DirectPath $entry
        $sourceScript = [IO.File]::ReadAllText("$runtime\scripts\InvokeOCTBuild.ps1")
        $sourceScript = $sourceScript.Replace($installed, $sdk).Replace('$PSScriptRoot', "'$runtime\scripts'")
        $sourceScript = $sourceScript.Replace('$ErrorActionPreference=''Stop''', ('$env:FASTBUILD_BIN=' + "'$runtime'" + [Environment]::NewLine + '$ErrorActionPreference=''Stop'''))
        $sourceScript = $sourceScript.Replace('$env:PATH="$runtime;', '$env:PATH="$runtime;' + $sdk + '\bin\x64;')
        [void][IO.Directory]::CreateDirectory("$shim\scripts")
        if (!(Test-Path $entry)) { [IO.File]::WriteAllText($entry, $sourceScript, [Text.UTF8Encoding]::new($true)) }
        if ([IO.File]::ReadAllText($entry) -cne $sourceScript) { throw 'Unexpected local SDK entry' }
        $env:FASTBUILD_BIN = $shim
        $env:FASTBUILD_SDK81_ROOT = $sdk
    }
}
# RepoPool.run needs a clean independent checkout. Bootstrap only an empty
# directory, under the same two locks, then let RepoPool own registration.
$slotLock = [IO.File]::Open("$pool\slot$Slot.lock", 'OpenOrCreate', 'ReadWrite', 'None')
try {
    $registry = [IO.File]::Open("$pool\registry.lock", 'OpenOrCreate', 'ReadWrite', 'None')
    try {
        $record = "$pool\slot$Slot.json"
        Assert-Idle
        if ($Action -eq 'initialize') {
            if ((Test-Path $record) -or @(Get-ChildItem -LiteralPath $repo -Force).Count) { throw 'Slot no longer empty' }
            Invoke-SlotGit init --quiet --template= --initial-branch=main
            Invoke-SlotGit remote add origin $origin
            Invoke-SlotGit config --local lfs.storage $cache
            Invoke-SlotGit fetch --quiet --no-tags --no-recurse-submodules --no-auto-maintenance --depth=1 -- $Source $Head
            Invoke-SlotGit checkout --quiet -b $Branch $Head
            [void][IO.Directory]::CreateDirectory("$repo\.git\info")
            Add-Content -LiteralPath "$repo\.git\info\exclude" -Value '/Scripts/FastBuild.bat' -Encoding Ascii
            [IO.File]::Copy($wrapper, "$repo\Scripts\FastBuild.bat", $false)
        } else {
            $previous = Get-Content -LiteralPath $record -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($previous.parent_task -ne $Task -or $previous.state -ne 'released') { throw 'Different task owns this slot' }
        }
        Assert-Checkout
        if ($Build -and !(Select-String -Path "$repo\.git\info\exclude" -SimpleMatch '/.fastbuild/')) {
            if (Test-Path "$repo\.fastbuild") { throw 'Unexpected existing build files' }
            Add-Content -LiteralPath "$repo\.git\info\exclude" -Value '/.fastbuild/' -Encoding Ascii
        }
    } finally { $registry.Dispose() }
} finally { $slotLock.Dispose() }

$description = "$($oct.repository) $Branch $Head; local LFS checkout; no build"
& $runner -Action run -Slot $Slot -Role main -ParentTask $Task -Session "MyDashboard-$PID" -Purpose 'Prepare OCT source' -Configuration $description -ProcessesReviewed -IgnoredReviewed -Program $git -ProgramArgs @('lfs','checkout')
$checkoutResult = $LASTEXITCODE
$dir = Join-Path $oct.workspaceRoot "Evidence\MyDashboard\$Task"
Assert-DirectPath $dir
[void][IO.Directory]::CreateDirectory($dir)
$evidence = Join-Path $dir ("repo-{0}-{1}.json" -f $Slot,[Guid]::NewGuid().ToString('N'))
$buildResult = $null
$artifact = $null
$buildError = $null
if ($Build -and !$checkoutResult) {
    $description = "$($oct.repository) $Branch $Head; VanGogh auto release x64; local"
    $exe = "$repo\Projects\Apps\build\release\VanGogh.exe"
    $buildLog = [IO.Path]::ChangeExtension($evidence, 'log')
    $slotLock = [IO.File]::Open("$pool\slot$Slot.lock", 'OpenOrCreate', 'ReadWrite', 'None')
    try {
        Assert-Idle
        Assert-Checkout
        $pointers = @(Invoke-SlotGit lfs ls-files --long)
        $ready = $pointers.Count -gt 0 -and !($pointers -notmatch '^[a-f0-9]{64} \* ')
    } finally { $slotLock.Dispose() }
    if ($ready) {
        Write-Output "FastBuild VanGogh auto release: $buildLog"
        $started = [DateTime]::UtcNow
        & $runner -Action run -Slot $Slot -Role main -ParentTask $Task -Session "MyDashboard-$PID" -Purpose 'Build VanGogh' -Configuration $description -ProcessesReviewed -IgnoredReviewed -Program "$env:SystemRoot\System32\cmd.exe" -ProgramArgs @('/d','/c','Scripts\FastBuild.bat','VanGogh','auto','release','2>&1') *> $buildLog
        $buildResult = $LASTEXITCODE
        if (Select-String -LiteralPath $buildLog -Pattern 'Repository-slot layout requires an independent fixed [A-Za-z]: repository') {
            $buildError = 'OCT_SLOT_LAYOUT_UNSUPPORTED'
        }
    }
}
$slotLock = [IO.File]::Open("$pool\slot$Slot.lock", 'OpenOrCreate', 'ReadWrite', 'None')
try {
    Assert-Idle
    Assert-Checkout
    $lfs = @(Invoke-SlotGit lfs ls-files --long)
    $missing = @($lfs | Where-Object { $_ -match '^[a-f0-9]{64} - ' })
    if ($Build -and $buildResult -eq 0 -and !$missing.Count -and (Test-Path -LiteralPath $exe) -and
        (Get-Item -LiteralPath $exe).LastWriteTimeUtc -ge $started -and
        !(Select-String -LiteralPath $buildLog -Pattern '\berror (C|LNK|MSB)\d+|\bfatal error\b|\[ERROR\]|Build FAILED')) {
        $artifact = (Get-FileHash -LiteralPath $exe).Hash.ToLowerInvariant()
    }
    [ordered]@{ task=$Task; slot=$Slot; head=$Head; branch=$Branch; base=$Base; checkedAt=[DateTime]::UtcNow.ToString('o')
        status='clean'; processes='checked'; fastBuildWrapper=$wrapperHash; buildSha256=$artifact; buildExitCode=$buildResult; uiVerified=$false; lfsFiles=$lfs.Count
        buildError=$buildError; missing=$missing; exitCode=$checkoutResult } | ConvertTo-Json | Set-Content -LiteralPath $evidence -Encoding UTF8
    Write-Output "repo$Slot clean; LFS files $($lfs.Count); missing $($missing.Count); built $([bool]$artifact)"
} finally { $slotLock.Dispose() }
& $runner -Action release -Slot $Slot -ParentTask $Task -Configuration $description -SavedEvidence $evidence -ProcessesReviewed -IgnoredReviewed
if ($LASTEXITCODE -or $checkoutResult) { throw 'Checkout or release failed' }
if ($buildError) { throw $buildError }
if ($Build -and !$artifact) { throw 'No verified fresh VanGogh artifact' }
