$ErrorActionPreference = 'Stop'

$ProjectRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $ProjectRoot

$showHelp = $false
$dryRun = $false
$extraArgs = New-Object System.Collections.Generic.List[string]

for ($i = 0; $i -lt $args.Count; $i++) {
    $s = [string]$args[$i]
    if ($s -eq '--help' -or $s -eq '-Help' -or $s -eq '-h') {
        $showHelp = $true
    } elseif ($s -eq '--dry-run' -or $s -eq '-DryRun') {
        $dryRun = $true
    } elseif ($s -eq '--json' -or $s -eq '-Json' -or $s -eq '--include-rejected') {
        # Always passed below
    } elseif ($s -eq '--allow-loopback' -or $s -eq '-AllowLoopback') {
        $extraArgs.Add('--allow-loopback')
    } elseif ($s -eq '--allow-cgnat' -or $s -eq '--allow-wan') {
        $extraArgs.Add($s)
    } elseif ($s -eq '--sort') {
        if ($i + 1 -ge $args.Count) {
            [Console]::Error.WriteLine('Missing value for --sort (expected balanced or throughput)')
            exit 1
        }
        $i++
        $sortVal = [string]$args[$i]
        if ($sortVal -ne 'balanced' -and $sortVal -ne 'throughput') {
            [Console]::Error.WriteLine("Invalid --sort value '$sortVal' (expected balanced or throughput)")
            exit 1
        }
        $extraArgs.Add('--sort')
        $extraArgs.Add($sortVal)
    } else {
        [Console]::Error.WriteLine("Unknown argument: $s")
        exit 1
    }
}

if ($showHelp) {
    Write-Output 'CampusStream Local-Only Campus NIC Diagnostic (scripts/check-network.ps1)'
    Write-Output 'Inspects local Win32 physical/virtual NIC metadata and routes strictly offline'
    Write-Output '(offline Win32 adapter and route check only; no external IP or internet probes).'
    Write-Output ''
    Write-Output 'Usage: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/check-network.ps1 [--allow-loopback] [--sort balanced|throughput] [--dry-run]'
    exit 0
}

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
$classifierScript = Join-Path -Path $ProjectRoot -ChildPath 'network\nic_classifier.js'
if (-not $nodeCmd) {
    Write-Error 'Missing prerequisite: node (>= 24.0.0) on PATH'
    exit 1
}
if (-not (Test-Path -LiteralPath $classifierScript)) {
    Write-Error 'Missing script: network\nic_classifier.js'
    exit 1
}

if ($dryRun) {
    $cmdLine = 'node network/nic_classifier.js --json --include-rejected'
    if ($extraArgs.Count -gt 0) {
        $cmdLine += ' ' + ($extraArgs -join ' ')
    }
    Write-Output 'CampusStream Local-Only Campus NIC Diagnostic (DRY RUN)'
    Write-Output "WorkingDirectory: $ProjectRoot"
    Write-Output "Node:             $($nodeCmd.Source)"
    Write-Output "Command:          $cmdLine"
    exit 0
}

& $nodeCmd.Source 'network/nic_classifier.js' '--json' '--include-rejected' @extraArgs
exit $LASTEXITCODE
