# The Windows install command toodo.dev shows:
#   irm https://toodo.dev/install.ps1 | iex
#   & ([scriptblock]::Create((irm https://toodo.dev/install.ps1))) -Link CODE   (the account page's, which also links the machine)
# Runs the install script of the newest stable Toodo release (scripts/install.ps1 in the repository) with these parameters.
# The release's script is saved to a file and read as text, so PowerShell 5.1 and 7 run the same bytes whatever
# content type GitHub sends.
# It never calls exit, which would close the PowerShell window it runs in. ASCII only.
param(
  [string]$Link,
  [string]$Listen,
  [string]$Port,
  [string]$DataDir,
  [switch]$ServerOnly,
  [switch]$NoService,
  [switch]$NoMcp
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$File = Join-Path ([IO.Path]::GetTempPath()) ('toodo-install-' + [Guid]::NewGuid().ToString('N') + '.ps1')
try {
  Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/Dubusoft/toodo/releases/latest/download/install.ps1' -OutFile $File
  $Script = [IO.File]::ReadAllText($File)
} finally {
  Remove-Item -LiteralPath $File -Force -ErrorAction SilentlyContinue
}
& ([scriptblock]::Create($Script)) @PSBoundParameters
