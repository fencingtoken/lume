# Smoke test for the bundled `lume` command (src-tauri/lume-cli).
#
# Runs on the Windows CI job after `node scripts/build-cli.mjs` and checks the
# command line, then the PATH maintenance commands against the real user
# registry (HKCU\Environment). The installer uses the same commands
# (src-tauri/windows/installer-hooks.nsh), so this covers that code path too.
#
# Run from the repository root.
$ErrorActionPreference = "Stop"

$cli = Join-Path (Get-Location) "src-tauri/target/release/lume-cli.exe"
if (-not (Test-Path $cli)) {
    # The build also stages the command for the installer; it is the same
    # binary, so the test can fall back to it (e.g. if a cache step rebuilt
    # the target directory after the command was built).
    $cli = Join-Path (Get-Location) "src-tauri/bin/lume.exe"
}
if (-not (Test-Path $cli)) { throw "missing built command (target/release/lume-cli.exe and bin/lume.exe)" }

function Assert-Exit([string[]]$arguments, [int]$expected, [string]$label) {
    $process = Start-Process -FilePath $cli -ArgumentList $arguments -NoNewWindow -Wait -PassThru
    if ($process.ExitCode -ne $expected) {
        throw "$label exited $($process.ExitCode), expected $expected"
    }
    Write-Host "$label -> exit $($process.ExitCode)"
}

# --version prints the crate version; --help prints the usage text.
$version = & $cli --version
if ($LASTEXITCODE -ne 0) { throw "--version exited $LASTEXITCODE" }
if ($version -notmatch "^lume \d+\.\d+\.\d+$") { throw "unexpected --version output: $version" }
Write-Host "--version -> $version"

$help = (& $cli --help) -join "`n"
if ($LASTEXITCODE -ne 0) { throw "--help exited $LASTEXITCODE" }
if ($help -notmatch "Usage: lume") { throw "unexpected --help output" }
Write-Host "--help -> usage printed"

# Errors: unknown option and a missing path both exit 1.
Assert-Exit @("--definitely-not-an-option") 1 "unknown option"
$missing = Join-Path $env:RUNNER_TEMP "lume-command-missing-file.md"
if (Test-Path $missing) { Remove-Item -Force $missing }
Assert-Exit @($missing) 1 "missing path"

# PATH maintenance: --add-to-path is idempotent, --path-status reports it and
# --remove-from-path takes it out again.
$binDir = Split-Path -Parent $cli
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if ($userPath -like "*$binDir*") { throw "PATH already contains $binDir before the test" }

Assert-Exit @("--add-to-path") 0 "--add-to-path"
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if ($userPath -notlike "*$binDir*") { throw "--add-to-path did not add $binDir" }
Assert-Exit @("--add-to-path") 0 "--add-to-path (second run)"
$count = ([regex]::Matches($userPath, [regex]::Escape($binDir))).Count
if ($count -ne 1) { throw "PATH has $count entries for $binDir after two installs" }
Assert-Exit @("--path-status") 0 "--path-status"

Assert-Exit @("--remove-from-path") 0 "--remove-from-path"
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if ($userPath -like "*$binDir*") { throw "--remove-from-path left $binDir on PATH" }
Assert-Exit @("--path-status") 2 "--path-status (removed)"
Assert-Exit @("--remove-from-path") 2 "--remove-from-path (already gone)"
Write-Host "lume command verified"
