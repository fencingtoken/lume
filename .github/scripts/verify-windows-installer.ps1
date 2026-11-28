# Verifies the NSIS installer on a Windows runner.
#
# Silently installs into a temp folder, then checks the installed files, the
# file associations (HKCU\Software\Classes, per-user install mode), the PATH
# entry the installer hook adds, and finally that a silent uninstall removes
# all of it again. The GUI hand-off check is best effort: a hosted runner may
# not provide an interactive desktop, so it only warns.
#
# Run from the repository root after `pnpm tauri build`.
$ErrorActionPreference = "Stop"

function Get-DefaultValue([string]$path) {
    if (-not (Test-Path $path)) { return $null }
    return (Get-Item -Path $path).GetValue("")
}

$installer = Get-ChildItem -Path "src-tauri/target/release/bundle/nsis" -Filter "*-setup.exe" |
    Select-Object -First 1
if (-not $installer) { throw "no NSIS installer found under src-tauri/target/release/bundle/nsis" }

$installDir = Join-Path $env:RUNNER_TEMP "lume-nsis-check"
if (Test-Path $installDir) { Remove-Item -Recurse -Force $installDir }

Write-Host "installing $($installer.FullName) into $installDir"
# /S silent; /D=<dir> must be the last argument and is not quoted.
$process = Start-Process -FilePath $installer.FullName -ArgumentList "/S /D=$installDir" -Wait -PassThru
if ($process.ExitCode -ne 0) { throw "installer exited with $($process.ExitCode)" }

$appExe = Join-Path $installDir "Lume.exe"
$cliExe = Join-Path $installDir "bin\lume.exe"
foreach ($path in @($appExe, $cliExe)) {
    if (-not (Test-Path $path)) { throw "missing after install: $path" }
}
Write-Host "installed files present: Lume.exe, bin\lume.exe"

# File associations: .<ext> names a ProgID whose open command runs Lume.exe.
foreach ($ext in @("md", "txt", "rs", "json", "pdf", "png", "docx")) {
    $association = "HKCU:\Software\Classes\.$ext"
    $progId = Get-DefaultValue $association
    if (-not $progId) { throw ".$ext has no ProgID after install" }
    $command = Get-DefaultValue "HKCU:\Software\Classes\$progId\shell\open\command"
    if (-not $command) { throw ".$ext ($progId) has no open command" }
    if ($command -notlike "*Lume.exe*") { throw ".$ext opens '$command', not Lume.exe" }
    Write-Host ".$ext -> $progId -> $command"
}

# PATH: the installer hook ran `lume --add-to-path` for <install>\bin.
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if ($userPath -notlike "*$installDir\bin*") { throw "PATH is missing $installDir\bin" }
Write-Host "PATH contains $installDir\bin"

# Best effort: start the app, then let a second launch forward its path. A
# successful hand-off leaves exactly one Lume process.
$probe = Join-Path $env:RUNNER_TEMP "lume-open-probe.md"
Set-Content -Path $probe -Value "# probe"
try {
    $first = Start-Process -FilePath $appExe -ArgumentList "`"$probe`"" -PassThru
    $deadline = (Get-Date).AddSeconds(45)
    $windowed = $false
    while ((Get-Date) -lt $deadline) {
        $first.Refresh()
        if ($first.HasExited) { throw "Lume.exe exited early with $($first.ExitCode)" }
        if ($first.MainWindowHandle -ne 0) { $windowed = $true; break }
        Start-Sleep -Milliseconds 250
    }
    if (-not $windowed) { Write-Host "::warning::Lume.exe reported no main window (no desktop session?)" }
    $second = Start-Process -FilePath $cliExe -ArgumentList "`"$probe`"" -PassThru
    if (-not $second.WaitForExit(30000)) { throw "lume <path> did not exit within 30 s" }
    if ($second.ExitCode -ne 0) { throw "lume <path> exited with $($second.ExitCode)" }
    $deadline = (Get-Date).AddSeconds(20)
    $count = @(Get-Process -Name Lume -ErrorAction SilentlyContinue).Count
    while ((Get-Date) -lt $deadline -and $count -gt 1) {
        Start-Sleep -Milliseconds 250
        $count = @(Get-Process -Name Lume -ErrorAction SilentlyContinue).Count
    }
    if ($count -ne 1) { throw "expected one Lume process after two launches, found $count" }
    Write-Host "single-instance hand-off: second launch exited 0, one Lume process left"
} catch {
    Write-Host "::warning::GUI hand-off check did not pass: $_"
} finally {
    Get-Process -Name Lume -ErrorAction SilentlyContinue | Stop-Process -Force
}

# Uninstall: silent, then everything above must be gone.
$uninstaller = Join-Path $installDir "uninstall.exe"
if (-not (Test-Path $uninstaller)) { throw "missing uninstaller" }
$process = Start-Process -FilePath $uninstaller -ArgumentList "/S" -Wait -PassThru
if ($process.ExitCode -ne 0) { throw "uninstaller exited with $($process.ExitCode)" }
$deadline = (Get-Date).AddSeconds(30)
while ((Test-Path $appExe) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 250 }
if (Test-Path $appExe) { throw "Lume.exe still present after uninstall" }

$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if ($userPath -like "*$installDir\bin*") { throw "PATH still contains $installDir\bin" }
foreach ($ext in @("md", "txt", "rs")) {
    $progId = Get-DefaultValue "HKCU:\Software\Classes\.$ext"
    if ($progId) {
        $command = Get-DefaultValue "HKCU:\Software\Classes\$progId\shell\open\command"
        if ($command -like "*Lume.exe*") { throw ".$ext still opens Lume after uninstall" }
    }
}
Write-Host "NSIS install, associations, PATH and uninstall verified"
