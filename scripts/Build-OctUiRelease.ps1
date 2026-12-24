# Called under the parent worker's RepoPool lease after it verifies this
# slot's FastBuild wrapper and driver hashes. Never clean or switch branches.
function Get-OctUiQtDigest([string]$Project) {
    $files = @(Get-Item -LiteralPath "$Project\VanGogh.vcxproj") +
        @(Get-ChildItem -LiteralPath "$Project\release" -File | Sort-Object Name)
    if ($files.Count -lt 600) { return $null }
    $rows = foreach ($file in $files) {
        if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Redirected Qt output' }
        $file.Name + ':' + (Get-FileHash -LiteralPath $file.FullName).Hash
    }
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes(($rows -join '|')))).Replace('-', '')
    } finally { $sha.Dispose() }
}

function Test-OctUiBuildLog([string]$Log, [string]$Region, [bool]$Fresh, [bool]$Unchanged) {
    if ($Log -match '\berror (C|LNK|MSB)\d+|\bfatal error\b|\[ERROR\]|Build FAILED|Project ERROR:' -or
        $Log -notmatch '(?m)^FBuild: OK: all\s*$' -or
        $Log -notmatch "\[Preflight\] qmake verified .* $Region/unversioned graph\." -or
        $Log -notmatch "\[Preflight\] native verified .* $Region/unversioned graph\." -or
        $Log -notmatch 'Generated and verified \d+ Qt outputs|Verified \d+ existing Qt outputs') {
        return $false
    }
    if ($Log -match '(?m)^\s*- Exe\s*:\s*1\s+1\s') { return $Fresh }
    # A genuine no-op must preserve a previously sealed image and report no
    # link, compilation or object cache restoration in this wrapper invocation.
    return $Unchanged -and $Log -match '(?m)^\s*- Exe\s*:\s*1\s+0\s' -and
        $Log -match '(?m)^\s*- Object\s*:\s*[1-9]\d*\s+0\s+0\s'
}

function Invoke-OctUiBuild {
    param(
        [Parameter(Mandatory)][string]$Repo,
        [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{40}$')][string]$Head,
        [Parameter(Mandatory)][ValidateSet('USA', 'CN')][string]$Region,
        [Parameter(Mandatory)][string]$Evidence,
        [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{40}$')][string]$Previous,
        [Parameter(Mandatory)][ValidateSet('candidate', 'restore')][string]$Phase
    )
    $ErrorActionPreference = 'Stop'
    $Repo = [IO.Path]::GetFullPath($Repo).TrimEnd('\')
    $Evidence = [IO.Path]::GetFullPath($Evidence).TrimEnd('\')
    # Reuse the caller's approved host throughout the candidate and restore phases.
    $repoPattern = '\A' + [regex]::Escape($oct.repoPoolRoot) + '\\repo[1-8]\z'
    $evidencePattern = '\A' + [regex]::Escape($oct.workspaceRoot) + '\\Evidence\\MyDashboard\\[a-z0-9_\\.-]+\z'
    if ($Repo -notmatch $repoPattern -or (Get-Location).Path -ne $Repo -or
        $Evidence -notmatch $evidencePattern -or
        !(Test-Path -LiteralPath $Evidence -PathType Container)) { throw 'Invalid build or evidence root' }
    $Region = $Region.ToUpperInvariant()
    $root = "$Repo\.fastbuild\VanGogh-release-x64"
    $entry = "$Repo\Scripts\FastBuild.bat"
    $driver = "$Repo\.fastbuild\driver"
    $bin = "$Repo\Projects\Apps\build\release"
    $objects = "$Repo\Projects\Apps\VanGogh\release"
    if ($Region -eq 'USA') {
        $root = "$root\usa"
        $entry = "$root\FastBuild.bat"
        $driver = "$root\driver"
        $bin = "$root\release"
        $objects = "$root\obj"
    }
    $project = "$root\generated\VanGogh"
    $exe = "$bin\VanGogh.exe"
    $audit = "$driver\audit-link-inputs.ps1"
    $stamp = "$root\dashboard-qt-build.json"
    $out = "$Evidence\$Phase-$Region"
    $tools = $oct.fastBuildRoot
    $toolchain = @{
        "$tools\FBuild.exe" = 'E823CE49B5C47A84E526943DBD66076B783135B1656D9320DBD31C39EFA73D98'
        "$tools\msfastbuild.exe" = '1800FBA3084CFE3FC15A6576103E8F35261CD73C78C81E66AD9A3984995554F7'
        "$tools\lld-link.exe" = '89F2D0A22EE690DED87A59C396AB38139DDE7EFE56A749E6B3EA21490AF692CE'
        "$($oct.qtRoot)\bin\qmake.exe" = 'BB47AC8C71D265E5397B952CF84FD4F5E0BFE759A1EA10AC5AE2EA38CDC05718'
        $oct.compiler = '16F970EE1D628E55A647DEA39869E573945B5DC342BC8326ABA098E799A539F2'
    }
    foreach ($file in $toolchain.Keys) {
        if ((Get-FileHash -LiteralPath $file).Hash -ne $toolchain[$file]) { throw 'Unexpected FastBuild toolchain' }
    }
    $wrapper = [IO.File]::ReadAllText($entry)
    if (!$wrapper.Contains("FASTBUILD_TASK_ROOT=$root""") -or !$wrapper.Contains("FASTBUILD_ARTIFACT_DIR=$bin""") -or
        !$wrapper.Contains("FASTBUILD_BIN=$tools""") -or !$wrapper.Contains('FASTBUILD_CACHE_TRIM=0')) {
        throw 'Wrong FastBuild wrapper binding'
    }
    $guard = [IO.File]::Open("$Repo\.git\oct-fastbuild-group\.oct-target-group.lock", 'OpenOrCreate', 'ReadWrite', 'None')
    try {
        foreach ($path in @($root, $project, "$project\release", $entry, $audit, $bin, $objects, $exe, $stamp, $Evidence)) {
            if ((Test-Path -LiteralPath $path) -and
                ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                throw 'Redirected build path'
            }
        }
        if ((& $oct.git rev-parse HEAD) -ne $Head -or $LASTEXITCODE -or (& $oct.git status --porcelain --untracked-files=all) -or $LASTEXITCODE) {
            throw 'Checkout changed before build'
        }
        [void](New-Item -ItemType Directory -Path $out)
        $pre = if (Test-Path -LiteralPath $exe -PathType Leaf) { (Get-FileHash -LiteralPath $exe).Hash }
        $seal = $null
        if (Test-Path -LiteralPath $stamp) {
            $seal = [IO.File]::ReadAllText($stamp) | ConvertFrom-Json
            if ($seal.owner -ne 'MyDashboard' -or $seal.region -ne $Region -or $seal.repo -ne $Repo) {
                throw 'Unrecognized build receipt'
            }
        }
        $changes = @(& $oct.git diff --no-ext-diff --no-renames --name-status $Previous $Head --)
        if ($LASTEXITCODE) { throw 'Cannot verify Qt inputs' }
        # The USA driver isolates qmake destinations once per freshly generated
        # project. Both actions retain this region's object and FDB directories.
        $action = 'increment'
        $bound = $pre -and $seal -and $seal.buildSha256 -eq $pre -and $seal.head -eq $Previous
        if ($Region -eq 'CN' -and $bound -and !($changes -notmatch '^M\t(?:Source|Test)/.+\.cpp$') -and
            (Test-Path -LiteralPath "$project\VanGogh.vcxproj") -and (Test-Path -LiteralPath "$project\release") -and
            $seal.qtDigest -and $seal.qtDigest -eq (Get-OctUiQtDigest $project)) {
            $moc = $false
            foreach ($change in $changes) {
                $relative = $change.Substring(2)
                $old = & $oct.git show "$Previous`:$relative"
                if ($LASTEXITCODE -or $old -match 'Q_OBJECT|Q_GADGET|\.moc\b' -or
                    [IO.File]::ReadAllText("$Repo\$relative") -match 'Q_OBJECT|Q_GADGET|\.moc\b') { $moc = $true; break }
            }
            if (!$moc) { $action = 'build' }
        }
        $info = [Diagnostics.ProcessStartInfo]::new()
        $info.FileName = "$env:SystemRoot\System32\cmd.exe"
        $info.WorkingDirectory = $Repo
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $info.Arguments = '/d /s /c ""{0}" VanGogh {1} release > "{2}\build.log" 2>&1"' -f $entry, $action, $out
        $vars = $info.EnvironmentVariables
        foreach ($key in @('VanGoghVersion', 'VAN_GOGH_VERSION', 'FB_PREPARE_ONLY', 'FB_REUSE_GENERATED',
                'FASTBUILD_REUSE_RECEIPT', 'FASTBUILD_PROJECT_ROOT', 'FASTBUILD_PREVIOUS_ARTIFACT_DIR',
                'FASTBUILD_LINKER_PATH', 'CL', '_CL_', 'LINK', '_LINK_', 'PACKAGE_NAME')) {
            $vars.Remove($key)
        }
        $vars['SV_OVERSEAVANGOGH'] = $Region
        $dist = if ($vars['FASTBUILD_DISTRIBUTED'] -eq '0') { '' } else { '-dist -distverbose' }
        $vars['FASTBUILD_FBUILD_ARGS'] = "-cache $dist -summary -j3 -nostoponerror"
        if ($action -eq 'build') {
            $vars['FB_REUSE_GENERATED'] = '1'
            $vars['FASTBUILD_REUSE_RECEIPT'] = "$out\qt-inputs.json"
            @{ previous = $seal; head = $Head; changes = $changes } |
                ConvertTo-Json -Depth 4 | Set-Content -LiteralPath "$out\qt-inputs.json" -Encoding UTF8
        }
        # The legacy audit driver embeds its old evidence directory as a
        # literal. Redirect only that literal and restore its original bytes.
        $original = [IO.File]::ReadAllBytes($audit)
        $text = [IO.File]::ReadAllText($audit)
        $auditPattern = '(?<=Set-Content -Encoding UTF8 ")' + [regex]::Escape($oct.workspaceRoot) + '\\Evidence\\[^"$\r\n]+(?=\\\$kind-link-inputs\.json")'
        $auditPaths = [regex]::Matches($text, $auditPattern)
        if ($auditPaths.Count -ne 1) { throw 'Unsupported link audit driver' }
        [IO.File]::WriteAllBytes("$out\audit-before.ps1", $original)
        # Require a fresh link when no receipt binds the existing image.
        # Only move the image, keeping objects, FDB and remote cache intact.
        $backup = "$root\dashboard-before-$([Guid]::NewGuid()).exe"
        if ($pre) {
            if ($bound) { [IO.File]::Copy($exe, $backup) } else { [IO.File]::Move($exe, $backup) }
        }
        $start = [DateTime]::UtcNow
        try {
            if ($pre -and (Get-FileHash -LiteralPath $backup).Hash -ne $pre) { throw 'Backup verification failed' }
            try {
                [IO.File]::WriteAllText($audit, $text.Replace($auditPaths[0].Value, $out), [Text.UTF8Encoding]::new($false))
                $process = [Diagnostics.Process]::Start($info)
                try { $process.WaitForExit(); $code = $process.ExitCode } finally { $process.Dispose() }
            } finally {
                [IO.File]::WriteAllBytes($audit, $original)
                if ((Get-FileHash -LiteralPath $audit).Hash -ne (Get-FileHash -LiteralPath "$out\audit-before.ps1").Hash) {
                    throw 'Failed to restore audit driver'
                }
            }
            if ($code -ne 0) { throw "FastBuild failed ($code)" }
            $artifact = Get-Item -LiteralPath $exe
            if ($artifact.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Redirected build result' }
            $hash = (Get-FileHash -LiteralPath $exe).Hash.ToLowerInvariant()
            $fresh = $artifact.LastWriteTimeUtc -ge $start
            $log = [IO.File]::ReadAllText("$out\build.log")
            if (!(Test-OctUiBuildLog $log $Region $fresh ($bound -and $hash -eq $pre))) { throw 'Unverified FastBuild result' }
            foreach ($kind in @('qmake', 'native')) {
                $auditRows = [IO.File]::ReadAllText("$out\$kind-link-inputs.json") | ConvertFrom-Json
                if (!$auditRows -or ($auditRows | Where-Object { !$_.exists -or $_.lfsPointer })) { throw 'Unverified library' }
            }
            $bff = "$project\VanGogh_safe.vcxproj_Release_x64.bff"
            $graph = [IO.File]::ReadAllText($bff)
            $targets = [regex]::Matches($graph, "\.LinkerOutput\s*=\s*'([^']+)'")
            if ($targets.Count -ne 1 -or [IO.Path]::GetFullPath($targets[0].Groups[1].Value) -ne $exe -or
                !$graph.Contains(".CompilerOutputPath = ""$objects\""") -or $graph -match 'VAN_GOGH_VERSION|SV_BUILD_AREA_(PEL|APAC)' -or
                ($graph -match '\bSV_BUILD_AREA_USA\b') -ne ($Region -eq 'USA')) { throw 'Unexpected target or region' }
            if ((& $oct.git rev-parse HEAD) -ne $Head -or $LASTEXITCODE -or (& $oct.git status --porcelain --untracked-files=all) -or $LASTEXITCODE) {
                throw 'Checkout changed during build'
            }
            $receipt = [ordered]@{owner='MyDashboard'; repo=$Repo; head=$Head; region=$Region; action=$action;
                start=$start.ToString('o'); finish=[DateTime]::UtcNow.ToString('o'); buildSha256=$hash;
                bffSha256=(Get-FileHash -LiteralPath $bff).Hash; qtDigest=(Get-OctUiQtDigest $project);
                remoteResults=([regex]::Matches($log, 'Got Result')).Count} | ConvertTo-Json
            if (!($receipt | ConvertFrom-Json).qtDigest) { throw 'Incomplete Qt output inventory' }
            [IO.File]::WriteAllText("$out\build.json", $receipt)
            [IO.File]::WriteAllText($stamp, $receipt)
        } catch {
            if ($pre) {
                if ((Get-FileHash -LiteralPath $backup).Hash -ne $pre) { throw 'Backup changed during build' }
                if (!(Test-Path -LiteralPath $exe)) { [IO.File]::Move($backup, $exe) }
                elseif ((Get-Item -LiteralPath $exe -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
                    throw 'Unsafe recovery path'
                } elseif ((Get-FileHash -LiteralPath $exe).Hash -ne $pre) {
                    [IO.File]::Replace($backup, $exe, [NullString]::Value)
                } else { [IO.File]::Delete($backup) }
                if ((Get-FileHash -LiteralPath $exe).Hash -ne $pre) { throw 'Failed to recover previous executable' }
            }
            throw
        }
        if ($pre) { [IO.File]::Delete($backup) }
        return $hash
    } finally {
        $guard.Dispose()
    }
}
