$ErrorActionPreference = 'Stop'

$ProjectRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $ProjectRoot

$showHelp = $false
$dryRun = $false
$forwardArgs = New-Object System.Collections.Generic.List[string]
$valueFlags = @(
    '--uri', '--host', '--bind', '--port', '--udp-port', '--pin',
    '--cert-sha256', '--ca-file', '--rendezvous', '--room',
    '--nic', '--if-index', '--transport', '--mode', '--local-port', '--browser'
)
$boolFlags = @(
    '--mdns', '--allow-loopback', '--headless', '--no-launch', '--json-ready', '--keep-alive'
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

if ($showHelp) {
    Write-Output 'CampusStream Windows Client Launcher (scripts/start-client.ps1)'
    Write-Output ''
    Write-Output 'Wrapper options:'
    Write-Output '  --dry-run, -DryRun      Verify prerequisites and print the resolved command without launching'
    Write-Output '  --help, -Help, -h       Show this help message and exit'
    Write-Output ''
    Write-Output 'Usage: node client-win/win_client.js [options]'
    Write-Output '  --uri <campusrdp://...> Pairing URI from host /api/pairing or terminal'
    Write-Output '  --host <ip>             Host IPv4 address (e.g. 10.21.35.181)'
    Write-Output '  --port <port>           Host HTTPS/WSS port (default 48443)'
    Write-Output '  --udp-port <port>       Host UDP media port (default 48444)'
    Write-Output '  --pin <pin>             6-digit host pairing PIN'
    Write-Output '  --cert-sha256 <hex>     Expected host TLS certificate SHA-256 fingerprint'
    Write-Output '  --ca-file <path>        Path to campusstream-root-ca.crt'
    Write-Output '  --rendezvous <url>      Campus rendezvous server URL (e.g. http://10.21.x.x:48450)'
    Write-Output '  --room <code>           Room code registered on rendezvous server'
    Write-Output '  --mdns                  Enable opportunistic same-subnet mDNS discovery'
    Write-Output '  --nic <ifIndex|ip|auto> Physical egress NIC for IP_UNICAST_IF pinning (default auto)'
    Write-Output '  --transport <mode>      Media transport: auto | udp | wss (default auto)'
    Write-Output '  --mode <mode>           Endpoint selection mode: balanced | throughput (default balanced)'
    Write-Output '  --allow-loopback        Allow 127.0.0.1 loopback connections for local testing'
    Write-Output '  --local-port <port>     Local bridge HTTP port (default 0 = ephemeral)'
    Write-Output '  --headless, --no-launch Do not launch Edge/Chrome --app window'
    Write-Output '  --browser <choice>      auto | edge | chrome | <path-to-exe>'
    Write-Output '  --json-ready            Emit single-line JSON readiness info on stdout'
    Write-Output '  --keep-alive            Keep process alive in headless mode until signal'
    exit 0
}

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
$clientScript = Join-Path -Path $ProjectRoot -ChildPath 'client-win\win_client.js'

$missing = New-Object System.Collections.Generic.List[string]
if (-not $nodeCmd) { $missing.Add('node (>= 24.0.0) on PATH') }
if (-not (Test-Path -LiteralPath $clientScript)) { $missing.Add('client-win\win_client.js') }

if ($missing.Count -gt 0) {
    foreach ($item in $missing) {
        Write-Error "Missing prerequisite: $item"
    }
    exit 1
}

if ($dryRun) {
    $cmdLine = 'node client-win/win_client.js'
    if ($forwardArgs.Count -gt 0) {
        $cmdLine += ' ' + ($forwardArgs -join ' ')
    }
    Write-Output 'CampusStream Windows Client Launcher (DRY RUN)'
    Write-Output "WorkingDirectory: $ProjectRoot"
    Write-Output "Node:             $($nodeCmd.Source)"
    Write-Output "Command:          $cmdLine"
    exit 0
}

& $nodeCmd.Source 'client-win/win_client.js' @forwardArgs
exit $LASTEXITCODE
