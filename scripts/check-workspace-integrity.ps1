$ErrorActionPreference = 'Stop'

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$WorkspaceRoot = Split-Path -Parent $ProjectRoot
$ProjectName = 'campus_remote_desktop'
$showHelp = $false
$dryRun = $false
$jsonMode = $false

for ($i = 0; $i -lt $args.Count; $i++) {
    $a = [string]$args[$i]
    if ($a -eq '--help' -or $a -eq '-Help' -or $a -eq '-h') {
        $showHelp = $true
    } elseif ($a -eq '--dry-run' -or $a -eq '-DryRun') {
        $dryRun = $true
    } elseif ($a -eq '--json' -or $a -eq '-Json') {
        $jsonMode = $true
    } elseif ($a -eq '--workspace-root' -or $a -eq '-WorkspaceRoot') {
        if ($i + 1 -ge $args.Count) {
            [Console]::Error.WriteLine("Missing value for argument: $a")
            exit 1
        }
        $i++
        $WorkspaceRoot = [string]$args[$i]
    } elseif ($a -eq '--project-name' -or $a -eq '-ProjectName') {
        if ($i + 1 -ge $args.Count) {
            [Console]::Error.WriteLine("Missing value for argument: $a")
            exit 1
        }
        $i++
        $ProjectName = [string]$args[$i]
    } else {
        [Console]::Error.WriteLine("Unknown argument: $a")
        exit 1
    }
}

if ($showHelp) {
    Write-Output 'CampusStream Workspace Integrity Check (scripts/check-workspace-integrity.ps1)'
    Write-Output 'Verifies the 18 pre-existing workspace entries outside campus_remote_desktop are untouched'
    Write-Output 'and confirms zero .agents directories exist inside campus_remote_desktop.'
    Write-Output ''
    Write-Output 'Usage: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/check-workspace-integrity.ps1 [--json] [--workspace-root <path>] [--project-name <name>] [--dry-run]'
    exit 0
}

if ($dryRun) {
    Write-Output 'CampusStream Workspace Integrity Check (DRY RUN)'
    Write-Output "WorkspaceRoot:   $WorkspaceRoot"
    Write-Output "ProjectName:     $ProjectName"
    exit 0
}

$baselineJson = @'
{
  "dirs": [
    "chat bot in wechat",
    "manim\u89c6\u9891",
    "projects",
    "\u75c5\u4f8b10_\u5bab\u9888\u9cde\u764c\u653e\u5316\u7597\u540eMHT\u591a\u5b66\u79d1\u534f\u540c",
    "\u75c5\u4f8b11_\u56f4\u7edd\u7ecf\u671f\u5b50\u5bab\u817a\u808c\u75c7\u82ac\u60a6\u5b81\u7ba1\u7406",
    "\u75c5\u4f8b3_\u65e9\u53d1\u5b50\u5bab\u5185\u819c\u764c\u672f\u540e\u4f4e\u5242\u91cfMHT\u7ba1\u7406",
    "\u75c5\u4f8b4_POI\u4f34\u7ecf\u671f\u5934\u75dbMHT\u9636\u68af\u6362\u836f\u7ba1\u7406",
    "\u75c5\u4f8b5_\u5168\u5bab\u5207\u9664\u4f34\u504f\u5934\u75db\u6539\u7528\u7ecf\u76ae\u96cc\u4e8c\u9187",
    "\u75c5\u4f8b6_MHT\u505c\u836f\u81f4\u5f02\u5e38\u51fa\u8840\u4e0e\u5bab\u5185\u5149\u56e2",
    "\u75c5\u4f8b7_\u957f\u671fMHT\u5408\u5e76GSM\u8054\u5408\u666e\u7f57\u96cc\u70ef\u7ba1\u7406",
    "\u75c5\u4f8b8_\u5185\u819c\u764c\u653e\u7597\u540e\u62d2\u7edd\u5168\u8eabHRT\u5c40\u7528\u7ba1\u7406",
    "\u75c5\u4f8b9_\u56f4\u7edd\u7ecf\u671f\u5185\u819c\u589e\u539a\u64a4\u9000\u540e\u5e8f\u8d2fMHT"
  ],
  "files": [
    "c65c12a52a58510d747660317bb957f7.png",
    "\u75c5\u4f8b1_\u4f8b\u7ec3\u7ecf\u5178\u5e73\u53f0\u586b\u62a5\u901f\u8d34\u7248.md",
    "\u75c5\u4f8b1_\u5e74\u8f7b\u672a\u6210\u719f\u7578\u80ce\u7624\u672f\u540eMHT\u89c4\u8303\u7ba1\u7406.docx",
    "\u75c5\u4f8b2_\u4f8b\u7ec3\u7ecf\u5178\u5e73\u53f0\u586b\u62a5\u901f\u8d34\u7248.md",
    "\u75c5\u4f8b2_\u65e9\u53d1\u6027\u5375\u5de2\u529f\u80fd\u4e0d\u516850\u5c81MHT\u51cf\u91cf\u7ba1\u7406.docx",
    "\u75c5\u4f8b\u5927\u8d5b\u6295\u7a3f\u8ba1\u5212\u4e66.md"
  ]
}
'@

$baseline = $baselineJson | ConvertFrom-Json
$missingDirs = New-Object System.Collections.Generic.List[string]
$missingFiles = New-Object System.Collections.Generic.List[string]
$unexpectedEntries = New-Object System.Collections.Generic.List[string]
$typeMismatches = New-Object System.Collections.Generic.List[string]
$agentsMatches = New-Object System.Collections.Generic.List[string]

$targetProjectPath = Join-Path -Path $WorkspaceRoot -ChildPath $ProjectName
$workspaceExists = Test-Path -LiteralPath $WorkspaceRoot
$actualMap = @{}
$actualCount = 0

if ($workspaceExists) {
    $entries = @(Get-ChildItem -LiteralPath $WorkspaceRoot -Force)
    $actualCount = $entries.Count
    foreach ($e in $entries) {
        $actualMap[$e.Name] = [bool]$e.PSIsContainer
    }
}

foreach ($d in $baseline.dirs) {
    if (-not $actualMap.ContainsKey($d)) {
        $missingDirs.Add($d)
    } elseif (-not $actualMap[$d]) {
        $typeMismatches.Add("Expected directory but found file: $d")
    }
}

foreach ($f in $baseline.files) {
    if (-not $actualMap.ContainsKey($f)) {
        $missingFiles.Add($f)
    } elseif ($actualMap[$f]) {
        $typeMismatches.Add("Expected file but found directory: $f")
    }
}

$projectPresent = $false
if ($actualMap.ContainsKey($ProjectName)) {
    if ($actualMap[$ProjectName]) {
        $projectPresent = $true
    } else {
        $typeMismatches.Add("Expected project directory but found file: $ProjectName")
    }
}

$expectedNames = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)
foreach ($d in $baseline.dirs) { [void]$expectedNames.Add($d) }
foreach ($f in $baseline.files) { [void]$expectedNames.Add($f) }
[void]$expectedNames.Add($ProjectName)

foreach ($name in $actualMap.Keys) {
    if (-not $expectedNames.Contains($name)) {
        $unexpectedEntries.Add($name)
    }
}

if (Test-Path -LiteralPath $targetProjectPath) {
    $foundAgents = @(Get-ChildItem -LiteralPath $targetProjectPath -Recurse -Filter '.agents' -Force -ErrorAction SilentlyContinue)
    foreach ($a in $foundAgents) {
        $agentsMatches.Add($a.FullName)
    }
}

$passed = (
    $workspaceExists -and
    $projectPresent -and
    ($missingDirs.Count -eq 0) -and
    ($missingFiles.Count -eq 0) -and
    ($unexpectedEntries.Count -eq 0) -and
    ($typeMismatches.Count -eq 0) -and
    ($actualCount -eq 19) -and
    ($agentsMatches.Count -eq 0)
)

$result = [ordered]@{
    ok = $passed
    workspaceRoot = $WorkspaceRoot
    projectPath = $targetProjectPath
    expectedTopLevelCount = 19
    actualTopLevelCount = $actualCount
    baselineDirsCount = @($baseline.dirs).Count
    baselineFilesCount = @($baseline.files).Count
    projectPresent = $projectPresent
    missingDirs = @($missingDirs)
    missingFiles = @($missingFiles)
    unexpectedEntries = @($unexpectedEntries)
    typeMismatches = @($typeMismatches)
    agentsMatchesInProject = @($agentsMatches)
}

if ($jsonMode) {
    $result | ConvertTo-Json -Depth 4
} else {
    Write-Output "WorkspaceRoot:   $WorkspaceRoot"
    Write-Output "ProjectPath:     $targetProjectPath"
    Write-Output "TopLevelCount:   $actualCount / 19"
    Write-Output "MissingDirs:     $($missingDirs.Count)"
    Write-Output "MissingFiles:    $($missingFiles.Count)"
    Write-Output "Unexpected:      $($unexpectedEntries.Count)"
    Write-Output "TypeMismatches:  $($typeMismatches.Count)"
    Write-Output "AgentsInProject: $($agentsMatches.Count)"
    Write-Output "Result:          $(if ($passed) { 'PASS' } else { 'FAIL' })"
}

if ($passed) { exit 0 } else { exit 1 }
