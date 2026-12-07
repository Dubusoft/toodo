# Installs Toodo for the current Windows user from a GitHub release and runs it as the logon task \toodo\toodo-server-<user>:
#   irm https://github.com/Dubusoft/toodo/releases/latest/download/install.ps1 | iex
# With parameters (irm | iex passes none), run it as a script block:
#   & ([scriptblock]::Create((irm https://github.com/Dubusoft/toodo/releases/latest/download/install.ps1))) -ServerOnly
# It downloads toodo-v<version>-windows-x86_64.zip of the release with its .sha256, checks the checksum, and runs
# `toodo init` from it, which copies the release to %LOCALAPPDATA%\Programs\toodo and registers the logon task (it runs
# while you are signed in to Windows, with no console window); the release's bin\ goes on your PATH. Running it again
# updates Toodo and keeps the data. Supported: Windows 10 1809 or later and Windows 11, x64; PowerShell 5.1 or 7.
#
# With -Link CODE, the code of the install command on a toodo.dev account page, it also links this machine to that
# account (`toodo remote connect --link`). Where Toodo is already installed it only links it, so the command is safe to
# run again; https://toodo.dev/install.ps1 runs this script of the newest Toodo 2 release with it.
#
# It never calls exit, which would close the PowerShell window it runs in: a failure is a terminating error, and
# $LASTEXITCODE is toodo init's. ASCII only: Windows PowerShell 5.1 reads a file without a BOM in the ANSI code page.
param(
  # The release to install: latest (the newest stable release), vX.Y.Z, or vX.Y.Z-dev.N.
  [string]$Version = 'latest',
  # Link this machine to the toodo.dev account whose install command carries CODE.
  [string]$Link,
  # A packaged release asset (with its .sha256 beside it) to install instead of downloading one.
  [string]$FromFile,
  # toodo init options.
  [string]$Listen,
  [string]$Port,
  [string]$DataDir,
  # Install the server alone, without Dori (toodo init --no-dori).
  [switch]$ServerOnly,
  [switch]$NoService,
  [switch]$NoMcp
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Write-ToodoStep([string]$Message) { Write-Host ('==> ' + $Message) }

# Links the installed Toodo to the account of the link code; the server must be running.
function Connect-ToodoLink([string]$Toodo, [string]$Code) {
  & $Toodo status | Out-Null
  if ($LASTEXITCODE -ne 0) {
    & $Toodo start
    if ($LASTEXITCODE -ne 0) { throw 'toodo start failed, so this machine could not be linked' }
  }
  Write-ToodoStep 'Linking this machine to your toodo.dev account'
  & $Toodo remote connect --link $Code
  if ($LASTEXITCODE -ne 0) { throw ('toodo remote connect --link exited with ' + $LASTEXITCODE) }
}

if ($Version -ne 'latest' -and $Version -notmatch '^v\d+\.\d+\.\d+(-dev\.\d+)?$') {
  throw ("-Version takes latest, vX.Y.Z, or vX.Y.Z-dev.N, got '" + $Version + "'")
}
if ($Link -and $Link -notmatch '^[0-9a-f]{64}$') { throw '-Link takes the code of the install command on your toodo.dev account page' }

$Arch = $env:PROCESSOR_ARCHITEW6432
if (-not $Arch) { $Arch = $env:PROCESSOR_ARCHITECTURE }
$Build = [Environment]::OSVersion.Version.Build
if ($Arch -ne 'AMD64' -or $Build -lt 17763) {
  throw ('Toodo runs on x64 Windows 10 1809 or later, not ' + $Arch + ' build ' + $Build)
}
$Platform = 'windows-x86_64'
$Lib = Join-Path $env:LOCALAPPDATA 'Programs\toodo'
$Bin = Join-Path $Lib 'bin'
$Installed = Join-Path $Bin 'toodo.exe'
$Record = Join-Path $env:APPDATA 'toodo\install.json'

# A Toodo already installed whose remote command takes a link code only needs linking.
if ($Link -and (Test-Path -LiteralPath $Installed) -and (Test-Path -LiteralPath $Record) -and ((& $Installed remote --help 2>&1 | Out-String) -match '--link')) {
  Write-ToodoStep ((& $Installed --version) + ' is already installed; it is not reinstalled')
  Connect-ToodoLink $Installed $Link
  return
}

[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$ReleaseUrl = $env:TOODO_RELEASE_URL
if (-not $ReleaseUrl) { $ReleaseUrl = 'https://github.com/Dubusoft/toodo/releases' }
$Work = Join-Path ([IO.Path]::GetTempPath()) ('toodo-install-' + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($Work)
try {
  if ($FromFile) {
    $Asset = Split-Path -Leaf $FromFile
    if ($Asset -notmatch ('^toodo-(v\d+\.\d+\.\d+(-dev\.\d+)?)-' + $Platform + '\.zip$')) {
      throw ('-FromFile expects toodo-vX.Y.Z[-dev.N]-' + $Platform + '.zip, got ' + $Asset)
    }
    $Tag = $Matches[1]
    Write-ToodoStep ('Using ' + $FromFile)
    Copy-Item -LiteralPath $FromFile, ($FromFile + '.sha256') -Destination $Work
  } else {
    $Tag = $Version
    if ($Tag -eq 'latest') {
      $Tag = (Invoke-RestMethod -UseBasicParsing -Uri 'https://api.github.com/repos/Dubusoft/toodo/releases/latest').tag_name
      if ($Tag -notmatch '^v\d+\.\d+\.\d+$') { throw ('could not find the latest release (got ' + $Tag + ')') }
    }
    $Asset = 'toodo-' + $Tag + '-' + $Platform + '.zip'
    Write-ToodoStep ('Downloading ' + $Asset)
    foreach ($File in $Asset, ($Asset + '.sha256')) {
      try { Invoke-WebRequest -UseBasicParsing -Uri ($ReleaseUrl + '/download/' + $Tag + '/' + $File) -OutFile (Join-Path $Work $File) }
      catch { throw ('could not download ' + $File + ' of release ' + $Tag + ' (releases before 2.0.1 carry no ' + $Platform + ' asset): ' + $_.Exception.Message) }
    }
  }

  Write-ToodoStep ('Checking the SHA-256 of ' + $Asset)
  $Want = (([IO.File]::ReadAllText((Join-Path $Work ($Asset + '.sha256')))).Trim() -split '\s+')[0].ToLowerInvariant()
  $Got = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $Work $Asset)).Hash.ToLowerInvariant()
  if ($Got -ne $Want) { throw ('SHA-256 mismatch for ' + $Asset + '; nothing was installed') }
  $Unpacked = Join-Path $Work 'unpacked'
  Expand-Archive -LiteralPath (Join-Path $Work $Asset) -DestinationPath $Unpacked
  $Toodo = Join-Path $Unpacked 'bin\toodo.exe'
  $Reported = & $Toodo --version
  if ($LASTEXITCODE -ne 0) { throw 'the downloaded toodo does not run on this machine' }
  if ($Reported -ne ('toodo ' + $Tag.Substring(1))) { throw ($Asset + " contains '" + $Reported + "', expected toodo " + $Tag.Substring(1)) }

  $InitArgs = @()
  if ($Listen) { $InitArgs += '--listen', $Listen }
  if ($Port) { $InitArgs += '--port', $Port }
  if ($DataDir) { $InitArgs += '--data-dir', $DataDir }
  if ($NoService) { $InitArgs += '--no-service' }
  if ($NoMcp) { $InitArgs += '--no-mcp' }
  if ($ServerOnly) { $InitArgs += '--no-dori' }
  & $Toodo init @InitArgs
  $InitCode = $LASTEXITCODE
} finally {
  Remove-Item -LiteralPath $Work -Recurse -Force -ErrorAction SilentlyContinue
}

# The release's bin\ on the user's PATH (HKCU\Environment), for new terminals and this one; toodo uninstall takes it off.
# It goes there whenever the release was installed, so toodo status and toodo uninstall are at hand even when the
# server did not come up.
if (Test-Path -LiteralPath $Installed) {
  $UserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not (($UserPath -split ';') | Where-Object { $_.TrimEnd('\') -eq $Bin })) {
    $Joined = (@(($UserPath -split ';') | Where-Object { $_ }) + $Bin) -join ';'
    [Environment]::SetEnvironmentVariable('Path', $Joined, 'User')
    Write-ToodoStep ('Added ' + $Bin + ' to your PATH; new terminals run toodo (toodo status, toodo stop, toodo update)')
  }
  if (-not (($env:Path -split ';') | Where-Object { $_.TrimEnd('\') -eq $Bin })) { $env:Path = $env:Path.TrimEnd(';') + ';' + $Bin }
}
if ($InitCode -ne 0) { throw ('toodo init exited with ' + $InitCode) }
if ($Link) { Connect-ToodoLink $Installed $Link }
