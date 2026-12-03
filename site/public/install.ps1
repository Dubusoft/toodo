# The Windows install command toodo.dev shows:
#   irm https://toodo.dev/install.ps1 | iex
#   & ([scriptblock]::Create((irm https://toodo.dev/install.ps1))) -Link CODE   (the account page's, which also links the machine)
# Runs the install script of the newest Toodo 2 release (scripts/install.ps1 in the repository) with these parameters.
# Toodo 2 is on the dev channel until its release, so the newest one may be a pre-release. The release's script is
# saved to a file and read as text, so PowerShell 5.1 and 7 run the same bytes whatever content type GitHub sends.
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
$Repo = 'Dubusoft/toodo'
$Tag = (Invoke-RestMethod -UseBasicParsing -Uri ('https://api.github.com/repos/' + $Repo + '/releases?per_page=30') |
  ForEach-Object { $_ } | Where-Object { $_.tag_name -like 'v2*' } | Select-Object -First 1).tag_name
if (-not $Tag) { throw ('could not find a Toodo 2 release of ' + $Repo) }
$File = Join-Path ([IO.Path]::GetTempPath()) ('toodo-install-' + [Guid]::NewGuid().ToString('N') + '.ps1')
try {
  Invoke-WebRequest -UseBasicParsing -Uri ('https://github.com/' + $Repo + '/releases/download/' + $Tag + '/install.ps1') -OutFile $File
  $Script = [IO.File]::ReadAllText($File)
} finally {
  Remove-Item -LiteralPath $File -Force -ErrorAction SilentlyContinue
}
& ([scriptblock]::Create($Script)) -Version $Tag @PSBoundParameters
