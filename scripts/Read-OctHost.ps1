# Only load operator settings from the current user's private profile.
$ErrorActionPreference = 'Stop'
$path = Join-Path $env:LOCALAPPDATA 'MyDashboard\oct-host.json'
$file = Get-Item -LiteralPath $path -Force
if ($file.PSIsContainer -or $file.Length -gt 131072 -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Invalid desktop host configuration file'
}
$settings = Get-Content -LiteralPath $path -Encoding UTF8 -Raw | ConvertFrom-Json
if ($settings -isnot [pscustomobject] -or ($settings.schemaVersion -isnot [int] -and $settings.schemaVersion -isnot [long]) -or
    $settings.schemaVersion -ne 1 -or $settings.repository -isnot [string] -or
    $settings.repository -cnotmatch '\A[a-zA-Z0-9][a-zA-Z0-9-]*/(?!\.{1,2}\z)[a-zA-Z0-9_.-]+\z') {
    throw 'Invalid desktop repository settings'
}
foreach ($name in 'workspaceRoot','repoPoolRoot','git','fastBuildRoot','qtRoot','compiler','buildRuntime','buildManifest','sdkRoot') {
    $value = $settings.$name
    # Roots can enter a batch invocation and the locally generated SDK shim.
    if ($value -isnot [string] -or $value -notmatch '\A[A-Za-z]:[\\/][^:\\/\s]' -or
        $value -match '[\x00-\x1f"''<>|?*\[\]$%&!^\x60;]') { throw "Invalid desktop path for $name" }
    $value = $value.Replace('/', '\').TrimEnd('\')
    if ([IO.Path]::GetFullPath($value) -ne $value) { throw "Noncanonical desktop path for $name" }
    $settings.$name = $value
}
if ([IO.Path]::GetFileName($settings.git) -ne 'git.exe') { throw 'Invalid Git executable' }
$settings | Add-Member -NotePropertyName 'sourcePattern' -NotePropertyValue (
    '\A' + [regex]::Escape($settings.workspaceRoot) + '\\Worktrees\\(?!\.{1,2}\\)[^\\/:]+\\mydashboard-source\z')
$settings | Add-Member -NotePropertyName 'originPattern' -NotePropertyValue (
    '\A(?:https://github\.com/|git@github\.com:)' + [regex]::Escape($settings.repository) + '(?:\.git)?\z')
return $settings
