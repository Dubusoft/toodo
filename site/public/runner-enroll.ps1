# Makes this Windows computer a Dori runner of a Toodo server it may not be able to reach, like runner-enroll.sh: the
# command Settings > Machines & accounts > Add a computer shows sets DORI_HOST (the server's relay host id),
# DORI_LABEL, DORI_CODE and DORI_FINGERPRINT and pipes this script into Invoke-Expression. It downloads the pinned bun
# (checked against its sha256, the build the runner installer pins), runs the relay client (runner-relay.js) that
# serves the server's /runner-enroll/ routes on loopback through an end-to-end encrypted session to DORI_HOST, and
# runs the server's own bootstrap against it. DORI_RELAY and DORI_SITE override wss://relay.toodo.dev and
# https://toodo.dev. It returns instead of exiting, so the console stays open.
& {
  $ProgressPreference = 'SilentlyContinue'
  if (-not $env:DORI_HOST) { Write-Host 'Missing DORI_HOST: copy the whole command from the Toodo web app again.' -ForegroundColor Red; return }
  $Relay = if ($env:DORI_RELAY) { $env:DORI_RELAY } else { 'wss://relay.toodo.dev' }
  $Site = if ($env:DORI_SITE) { $env:DORI_SITE.TrimEnd('/') } else { 'https://toodo.dev' }
  $Pin = @{ Url = 'https://github.com/oven-sh/bun/releases/download/bun-v1.4.4/bun-windows-x64-baseline.zip'; Folder = 'bun-windows-x64-baseline'; Sha256 = '0f20ce6674d4f2dbcc8c5d59fdf99f7ba45f8c3b367e0f5781cbfa30a1c78d99' }
  $Dir = Join-Path ([IO.Path]::GetTempPath()) ('dori-relay-' + [Guid]::NewGuid().ToString('N'))
  [void][IO.Directory]::CreateDirectory($Dir)
  $Proxy = $null
  try {
    Write-Host 'Downloading bun ...'
    $Zip = Join-Path $Dir 'bun.zip'
    try { Invoke-WebRequest -UseBasicParsing -Uri $Pin.Url -OutFile $Zip } catch { Write-Host "Could not download bun: $($_.Exception.Message)" -ForegroundColor Red; return }
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $Zip).Hash -ne $Pin.Sha256) { Write-Host 'The bun download does not match its pinned checksum; stopping.' -ForegroundColor Red; return }
    Expand-Archive -LiteralPath $Zip -DestinationPath $Dir -Force
    $Bun = Join-Path (Join-Path $Dir $Pin.Folder) 'bun.exe'
    $Client = Join-Path $Dir 'runner-relay.js'
    try { Invoke-WebRequest -UseBasicParsing -Uri "$Site/runner-relay.js" -OutFile $Client } catch { Write-Host "Could not download the relay client from ${Site}: $($_.Exception.Message)" -ForegroundColor Red; return }
    $Out = Join-Path $Dir 'proxy.out'
    $Err = Join-Path $Dir 'proxy.err'
    $Proxy = Start-Process -FilePath $Bun -ArgumentList @("`"$Client`"", $env:DORI_HOST, '--relay', $Relay) -RedirectStandardOutput $Out -RedirectStandardError $Err -WindowStyle Hidden -PassThru
    $S = $null
    foreach ($N in 1..150) {
      $Line = Get-Content -LiteralPath $Out -ErrorAction SilentlyContinue | Where-Object { $_ -like 'ENROLL_PROXY *' } | Select-Object -First 1
      if ($Line) { $S = $Line.Substring('ENROLL_PROXY '.Length); break }
      if ($Proxy.HasExited) { break }
      Start-Sleep -Milliseconds 200
    }
    if (-not $S) {
      Get-Content -LiteralPath $Err -ErrorAction SilentlyContinue | Write-Host
      Write-Host 'Could not reach the Toodo server through the relay: check that it is running with remote access on, then make a new command in the web app.' -ForegroundColor Red
      return
    }
    try { $Bootstrap = (Invoke-WebRequest -UseBasicParsing -Uri "$S/runner-enroll/install.ps1").Content } catch { Write-Host 'The Toodo server did not send its bootstrap through the relay.' -ForegroundColor Red; return }
    # The server's bootstrap reads DORI_SERVER, DORI_LABEL, DORI_CODE and DORI_FINGERPRINT from the environment.
    $env:DORI_SERVER = $S
    $env:DORI_VIA = 'the relay (toodo.dev)'
    Invoke-Expression $Bootstrap
  } finally {
    if ($Proxy -and -not $Proxy.HasExited) { Stop-Process -Id $Proxy.Id -Force -ErrorAction SilentlyContinue }
    Remove-Item Env:DORI_SERVER, Env:DORI_VIA -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $Dir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
