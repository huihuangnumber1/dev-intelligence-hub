# Local operator utility. Seal existing, independently verified installations.
# This never downloads programs, changes a checkout, or accepts test commands.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9-]+$')][string]$Account,
    [Parameter(Mandatory)][string]$SourceRoot,
    [Parameter(Mandatory)][ValidatePattern('^[1-8]-(CN|USA)$')][string[]]$Targets,
    [string]$Destination
)
$ErrorActionPreference = 'Stop'
$oct = & "$PSScriptRoot\Read-OctHost.ps1"
if ($SourceRoot -notmatch $oct.sourcePattern) { throw 'Invalid source root' }
if (!$Destination) { $Destination = Join-Path $oct.workspaceRoot 'Config\MyDashboard\QtUi\host.json' }
if (Test-Path -LiteralPath $Destination) { throw 'Back up the previous binding before registering a new host' }
if (!(Test-Path "$SourceRoot\.git" -PathType Container)) { throw 'Missing local Git object store' }
$slots = foreach ($target in $Targets) {
    $n, $region = $target.Split('-')
    $repo = Join-Path $oct.repoPoolRoot "repo$n"
    $state = Get-Content -LiteralPath (Join-Path $oct.workspaceRoot "Config\RepoPool\slot$n.json") -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($state.state -ne 'released' -or $state.snapshot.origin -notmatch $oct.originPattern -or
        (& $oct.git -C $repo rev-parse HEAD) -ne $state.snapshot.head -or $LASTEXITCODE -or
        (& $oct.git -C $repo status --porcelain --untracked-files=all) -or $LASTEXITCODE) {
        throw 'Slot must be released and clean'
    }
    $root = '.fastbuild/VanGogh-release-x64/usa'
    $entry = if ($region -eq 'USA') { "$root/FastBuild.bat" } else { 'Scripts/FastBuild.bat' }
    $driver = if ($region -eq 'USA') { "$root/driver" } else { '.fastbuild/driver' }
    $bin = if ($region -eq 'USA') { "$repo\$root\release" } else { "$repo\Projects\Apps\build\release" }
    $files = @($entry) + @(Get-ChildItem -LiteralPath "$repo\$driver" -File | ForEach-Object { "$driver/$($_.Name)" })
    if ($files.Count -lt 4 -or !(Test-Path "$bin\VanGogh.exe") -or !(Test-Path "$repo\$driver\audit-link-inputs.ps1")) {
        throw 'Unprepared VanGogh installation'
    }
    $pins = foreach ($file in $files) {
        $item = Get-Item -LiteralPath "$repo\$file"
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected redirected helper' }
        @{path=$file; hash=(Get-FileHash -LiteralPath $item.FullName).Hash.ToLowerInvariant()}
    }
    @{slot=[int]$n; region=$region; files=@($pins);
        databaseSha256=(Get-FileHash "$bin\configs\DatabaseParameters.cfg").Hash.ToLowerInvariant()}
}
$json = @{enabled=$true; account=$Account; sourceRoot=$SourceRoot; slots=@($slots)} | ConvertTo-Json -Depth 6
[void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Destination))
$stream = [IO.File]::Open($Destination, 'CreateNew', 'Write', 'None')
try {
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    $stream.Write($bytes, 0, $bytes.Length)
} finally { $stream.Dispose() }
