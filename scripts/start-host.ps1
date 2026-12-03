$ErrorActionPreference = 'Stop'

$ProjectRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $ProjectRoot

$showHelp = $false
$dryRun = $false
$forwardArgs = New-Object System.Collections.Generic.List[string]
$valueFlags = @(
    '--nic', '--https-port', '--udp-port', '--pin', '--pin-ttl-ms', '--session-ttl-ms',
    '--source', '--encoder-mode', '--audio-source', '--codec', '--preset',
    '--cert-dir', '--rendezvous-url', '--room-code', '--ipc-mode'
)
$boolFlags = @(
    '--allow-loopback', '--allow-cgnat', '--allow-wan', '--no-mdns', '--json-ready'
)

for ($i = 0; $i -lt $args.Count; $i++) {
    $s = [string]$args[$i]
    if ($s -eq '--help' -or $s -eq '-Help' -or $s -eq '-h') {
        $showHelp = $true
    } elseif ($s -eq '--dry-run' -or $s -eq '-DryRun') {
        $dryRun = $true
    } elseif ($s -eq '-AllowLoopback') {
        $forwardArgs.Add('--allow-loopback')
    } elseif ($boolFlags -contains $s) {
        $forwardArgs.Add($s)
    } elseif ($valueFlags -contains $s) {
        if ($i + 1 -ge $args.Count) {
            [Console]::Error.WriteLine("Missing value for argument: $s")
            exit 1
        }
        $forwardArgs.Add($s)
        $i++
        $forwardArgs.Add([string]$args[$i])
    } else {
        [Console]::Error.WriteLine("Unknown argument: $s")
        exit 1
    }
}

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
$venvPython = Join-Path -Path $ProjectRoot -ChildPath '.venv\Scripts\python.exe'
$uvCmd = Get-Command uv -ErrorAction SilentlyContinue
$ffmpegExe = Join-Path -Path $ProjectRoot -ChildPath 'vendor\ffmpeg\bin\ffmpeg.exe'
$daemonScript = Join-Path -Path $ProjectRoot -ChildPath 'transport\host_daemon.js'

if ($showHelp) {
    Write-Output 'CampusStream Host Launcher (scripts/start-host.ps1)'
    Write-Output 'Wrapper options:'
    Write-Output '  --dry-run, -DryRun    Verify prerequisites and print the resolved command without starting the daemon'
    Write-Output '  --help, -Help, -h     Show wrapper options and host_daemon.js CLI flags'
    Write-Output ''
    if ($nodeCmd -and (Test-Path -LiteralPath $daemonScript)) {
        & $nodeCmd.Source 'transport/host_daemon.js' '--help'
        exit $LASTEXITCODE
    }
    exit 0
}

$missing = New-Object System.Collections.Generic.List[string]
if (-not $nodeCmd) { $missing.Add('node (>= 24.0.0) on PATH') }
if (-not (Test-Path -LiteralPath $venvPython) -and -not $uvCmd) {
    $missing.Add('.venv\Scripts\python.exe or uv on PATH')
}
if (-not (Test-Path -LiteralPath $ffmpegExe)) {
    $missing.Add('vendor\ffmpeg\bin\ffmpeg.exe (run uv run python host-agent/ffmpeg_setup.py)')
}
if (-not (Test-Path -LiteralPath $daemonScript)) {
    $missing.Add('transport\host_daemon.js')
}

if ($missing.Count -gt 0) {
    foreach ($item in $missing) {
        Write-Error "Missing prerequisite: $item"
    }
    exit 1
}

$pythonDesc = if (Test-Path -LiteralPath $venvPython) { $venvPython } else { $uvCmd.Source }

if ($dryRun) {
    $cmdLine = 'node transport/host_daemon.js'
    if ($forwardArgs.Count -gt 0) {
        $cmdLine += ' ' + ($forwardArgs -join ' ')
    }
    Write-Output 'CampusStream Host Launcher (DRY RUN)'
    Write-Output "WorkingDirectory: $ProjectRoot"
    Write-Output "Node:             $($nodeCmd.Source)"
    Write-Output "Python:           $pythonDesc"
    Write-Output "FFmpeg:           $ffmpegExe"
    Write-Output "Command:          $cmdLine"
    exit 0
}

& $nodeCmd.Source 'transport/host_daemon.js' @forwardArgs
exit $LASTEXITCODE
