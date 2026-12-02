# Makes this Windows computer a Dori runner of the Toodo server it was downloaded from. The command Settings > Machines &
# accounts > Add a computer shows sets DORI_SERVER, DORI_LABEL, DORI_CODE (one-time, 10 minutes) and DORI_FINGERPRINT
# (the supervisor key) and pipes this script into Invoke-Expression (runner/paste-enroll.ts). It runs in a script block
# and returns instead of exiting, so the console it was pasted into stays open; the installer runs as a child process.
# DORI_ADDRESS, when set, is this computer's private IP the supervisor dials; otherwise the script finds it the way
# runner-enroll.sh does. Like it, it says Done only once the supervisor has admitted the runner's hello, and DORI_VIA
# names where DORI_SERVER leads when it is the loopback proxy of toodo.dev's bootstrap (site/public).
& {
  $ProgressPreference = 'SilentlyContinue'
  foreach ($V in 'DORI_SERVER', 'DORI_LABEL', 'DORI_CODE', 'DORI_FINGERPRINT') {
    if (-not [Environment]::GetEnvironmentVariable($V)) { Write-Host "Missing ${V}: copy the whole command from the Toodo web app again." -ForegroundColor Red; return }
  }
  $S = $env:DORI_SERVER.TrimEnd('/')
  $L = $env:DORI_LABEL
  $Fp = $env:DORI_FINGERPRINT
  $Sha = [Security.Cryptography.SHA256]::Create()
  $Token = -join ($Sha.ComputeHash([Text.Encoding]::UTF8.GetBytes("@TOKEN_TAG@`n$L`n$($env:DORI_CODE)")) | ForEach-Object { $_.ToString('x2') })
  Remove-Item Env:DORI_CODE
  $Headers = @{ 'X-Dori-Enroll' = $Token }
  # An IPv4 address on a private network the supervisor dials runners on (runner/ws-transport.ts).
  $Private = { param($Ip) "$Ip" -match '^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.)' }
  $Address = $env:DORI_ADDRESS
  if (-not $Address) {
    # The address this computer reaches the server from when the server is on a private network too, else its
    # Tailscale address, else that same source address or its first private one.
    $Dest = $null
    $Src = $null
    try { $Dest = ([Net.Dns]::GetHostAddresses(([Uri]$S).Host) | Where-Object { $_.AddressFamily -eq 'InterNetwork' } | Select-Object -First 1).IPAddressToString } catch {}
    if ($Dest) { try { $Src = (Find-NetRoute -RemoteIPAddress $Dest -ErrorAction Stop | Where-Object { $_.IPAddress } | Select-Object -First 1).IPAddress } catch {} }
    $All = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | ForEach-Object { $_.IPAddress } | Where-Object { & $Private $_ })
    $Tailnet = $All | Where-Object { $_ -like '100.*' } | Select-Object -First 1
    if ((& $Private $Dest) -and (& $Private $Src)) { $Address = $Src }
    elseif ($Tailnet) { $Address = $Tailnet }
    elseif (& $Private $Src) { $Address = $Src }
    else { $Address = $All | Select-Object -First 1 }
  }
  if (-not $Address) { Write-Host 'This computer has no address on the LAN or Tailscale: join the server''s network or Tailscale, or set $env:DORI_ADDRESS to its private IP, and run the command again.' -ForegroundColor Red; return }
  $Dir = Join-Path ([IO.Path]::GetTempPath()) ('dori-enroll-' + [Guid]::NewGuid().ToString('N'))
  [void][IO.Directory]::CreateDirectory($Dir)
  $File = Join-Path $Dir 'install.ps1'
  $Answer = { param($E) if ($E.ErrorDetails -and $E.ErrorDetails.Message) { $E.ErrorDetails.Message } else { $E.Exception.Message } }
  # An address that is not the Toodo server itself (app.toodo.dev) answers every path with the web app's page.
  $WebPage = "$S answered with a web page, not the Toodo server: make the command in the web app opened at the server's own address (on the LAN or Tailscale), not at app.toodo.dev; stopping."
  $RelayHost = $null
  try {
    $From = if ($env:DORI_VIA) { $env:DORI_VIA } else { $S }
    Write-Host "Installing the Dori runner $L from $From; the supervisor reaches it at $Address (set `$env:DORI_ADDRESS to pick another) ..."
    $Code = $null
    foreach ($Pass in 1, 2) {
      try {
        $Script = (Invoke-WebRequest -UseBasicParsing -Headers $Headers -Uri "$S/runner-enroll/script?label=$L&shell=windows&address=$Address").Content
      } catch { Write-Host ('Could not download the runner: ' + (& $Answer $_)) -ForegroundColor Red; return }
      if ("$Script".TrimStart().StartsWith('<')) { Write-Host $WebPage -ForegroundColor Red; return }
      if (-not $Script.Contains("`$F = '$Fp'")) { Write-Host 'The downloaded installer does not pin the supervisor key from the command; stopping.' -ForegroundColor Red; return }
      [IO.File]::WriteAllText($File, $Script, [Text.Encoding]::ASCII)
      $Request = $null
      & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $File 2>&1 | ForEach-Object {
        $Line = "$_"
        if ($Line -like 'RUNNER_ENROLL_REQUEST *') { $Request = $Line.Substring('RUNNER_ENROLL_REQUEST '.Length) }
        elseif ($Line -like 'RUNNER_RELAY_HOST *') { $RelayHost = $Line.Substring('RUNNER_RELAY_HOST '.Length) }
        else { Write-Host $Line }
      }
      $Code = $LASTEXITCODE
      if ($Code -ne 9 -or $Pass -eq 2) { break }
      try {
        $Relay = if ($RelayHost) { "&relay=$RelayHost" } else { '' }
        $Exchanged = (Invoke-WebRequest -UseBasicParsing -Method Post -Headers $Headers -ContentType 'text/plain' -Body $Request -Uri "$S/runner-enroll/exchange?label=$L$Relay").Content
        if ("$Exchanged".TrimStart().StartsWith('<')) { Write-Host $WebPage -ForegroundColor Red; return }
      } catch { Write-Host ('The enrollment was refused: ' + (& $Answer $_)) -ForegroundColor Red; return }
      Write-Host 'The supervisor accepted this computer. Finishing the install ...'
    }
    if ($Code -eq 0) {
      Write-Host "Installed. Waiting for the server to connect to $L ..."
      $Status = $null
      foreach ($N in 1..90) {
        try { $Status = (Invoke-RestMethod -UseBasicParsing -Headers $Headers -Uri "$S/runner-enroll/status?label=$L").status } catch { $Status = $null }
        if ($Status -and $Status.connected) { break }
        Start-Sleep -Seconds 2
      }
      if (-not ($Status -and $Status.connected)) {
        Write-Host "$L is installed, but the server has not connected to it within 3 minutes: check that the server reaches this computer at $Address on the LAN or Tailscale (port 7411), or that the server is signed in to toodo.dev so it can reach it through the relay, then see Settings > Machines & accounts." -ForegroundColor Red
        return
      }
      if ("$($Status.endpoint)" -like 'relay:*') {
        Write-Host "Done: $L is a Dori runner, connected through the relay (toodo.dev): the server did not reach $Address directly, and switches to it once it does." -ForegroundColor Green
      } else {
        Write-Host "Done: $L is a Dori runner, connected directly at $($Status.endpoint)." -ForegroundColor Green
      }
      return
    }
    switch ($Code) {
      3 { Write-Host 'No usable bun: the pinned Windows build could not be downloaded or run; see the lines above.' -ForegroundColor Red }
      4 { Write-Host 'This Windows cannot take a runner: it needs x64 Windows 10 1809 or later.' -ForegroundColor Red }
      5 { Write-Host 'The enrollment did not go through; the lines above say why. Only when they say the command expired, make a new one in the web app.' -ForegroundColor Red }
      6 { Write-Host 'The Task Scheduler refused the runner task; see the lines above.' -ForegroundColor Red }
      11 { Write-Host 'The runner directory (runner\ in the Toodo root) failed its safety check, so nothing was enrolled: fix it as the lines above say, then run this same command again (within 10 minutes of making it, else make a new one in the web app).' -ForegroundColor Red }
      default { Write-Host "The install failed with exit code ${Code}; see the lines above." -ForegroundColor Red }
    }
  } finally {
    Remove-Item -LiteralPath $Dir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
