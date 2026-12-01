# Downloads a private copy of Node.js 24 into .runtime\node (used by "Start Shai Studio.bat").
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$root = Split-Path -Parent $PSScriptRoot
$runtime = Join-Path $root '.runtime'
$arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
$base = 'https://nodejs.org/dist/latest-v24.x'
$sums = (Invoke-WebRequest -UseBasicParsing "$base/SHASUMS256.txt").Content -split "`n"
$line = $sums | Where-Object { $_ -match "win-$arch\.zip$" } | Select-Object -First 1
if (-not $line) { throw 'Could not find the Node.js download.' }
$parts = $line.Trim() -split '\s+'
$sum = $parts[0]
$file = $parts[1]
New-Item -ItemType Directory -Force $runtime | Out-Null
$zip = Join-Path $runtime 'node.zip'
Invoke-WebRequest -UseBasicParsing "$base/$file" -OutFile $zip
if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $sum.ToUpper()) { Remove-Item $zip; throw 'The download was damaged. Please try again.' }
$tmp = Join-Path $runtime 'tmp'
if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
Expand-Archive -Force $zip $tmp
$target = Join-Path $runtime 'node'
if (Test-Path $target) { Remove-Item -Recurse -Force $target }
Move-Item (Get-ChildItem $tmp | Select-Object -First 1).FullName $target
Remove-Item -Recurse -Force $tmp, $zip
