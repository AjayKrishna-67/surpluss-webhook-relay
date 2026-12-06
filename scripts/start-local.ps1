$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot -Parent
Set-Location -LiteralPath $project
$runtime = Join-Path $env:LOCALAPPDATA 'SurplussWebhook'
$node = Join-Path $runtime 'node\node.exe'
$pgBin = Join-Path $runtime 'postgres\bin'
$cluster = Join-Path $runtime 'data'
$keyFile = Join-Path $runtime 'db-password'
$children = @()
$startedDb = $false
try {
    if (!(Test-Path $node) -or !(Test-Path (Join-Path $pgBin 'pg_ctl.exe'))) {
        throw 'Local Windows runtime missing. Use the Docker Compose setup from README.md.'
    }
    foreach ($port in 3000,4000,55478) {
        $probe = [Net.Sockets.TcpClient]::new()
        try { $probe.Connect('127.0.0.1',$port) } catch {} 
        try { if ($probe.Connected) { throw "Port $port is already in use." } } finally { $probe.Dispose() }
    }
    if (!(Test-Path (Join-Path $cluster 'PG_VERSION'))) {
        if (!(Test-Path $keyFile)) { [IO.File]::WriteAllText($keyFile, [guid]::NewGuid().ToString('N')) }
        & (Join-Path $pgBin 'initdb.exe') -D $cluster -U webhook --auth=scram-sha-256 "--pwfile=$keyFile" --encoding=UTF8 --locale=C
        if ($LASTEXITCODE) { throw 'Database initialization failed.' }
    }
    $secret = [IO.File]::ReadAllText($keyFile).Trim()
    $env:DATABASE_URL = "postgresql://webhook:${secret}@127.0.0.1:55478/postgres"
    $env:API_URL = 'http://127.0.0.1:4000'
    $env:API_HOST = '127.0.0.1'
    $env:Path = (Split-Path $node -Parent) + ';' + $env:Path
    & (Join-Path $pgBin 'pg_ctl.exe') -D $cluster -l (Join-Path $runtime 'postgres.log') -o '-h 127.0.0.1 -p 55478' -w start
    if ($LASTEXITCODE) { throw 'Database startup failed.' }
    $startedDb = $true
    & $node --import tsx server/migrate.ts
    if ($LASTEXITCODE) { throw 'Migration failed.' }
    foreach ($service in 'api','worker-a','worker-b','web') {
        if ($service -eq 'web') { $arguments = @('node_modules/next/dist/bin/next','start','web','-H','127.0.0.1','-p','3000') }
        elseif ($service -eq 'api') { $arguments = @('--import','tsx','server/api.ts') }
        else { $env:WORKER_ID=$service; $arguments = @('--import','tsx','server/worker.ts') }
        $children += Start-Process $node -ArgumentList $arguments -WorkingDirectory $project -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $runtime "$service.log") -RedirectStandardError (Join-Path $runtime "$service.error.log")
    }
    Write-Host 'Open http://localhost:3000. Press Ctrl+C to stop.'
    $stopFile = Join-Path $runtime 'stop.request'
    while (!(Test-Path $stopFile)) {
        foreach ($child in $children) { if ($child.HasExited) { throw "A service stopped. See logs in $runtime." } }
        Start-Sleep -Seconds 1
    }
    Remove-Item -LiteralPath $stopFile
} finally {
    foreach ($child in $children) { if (!$child.HasExited) { $child.Kill(); $child.WaitForExit() } }
    if ($startedDb) { & (Join-Path $pgBin 'pg_ctl.exe') -D $cluster -m fast -w stop }
}
