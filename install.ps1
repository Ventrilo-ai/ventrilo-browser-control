# Safe thin bootstrapper for Ventrilo Browser Control (Windows PowerShell).
# Verifies Node.js >= 22 is installed (never downloads unverified installers or
# elevates permissions), validates package/version inputs, isolates npx from any
# untrusted .npmrc in the caller's working directory (while preserving user
# %USERPROFILE%\.npmrc and NPM_CONFIG_REGISTRY mirrors), and invokes npx.cmd
# directly to avoid PowerShell ExecutionPolicy blocks on npx.ps1.

$script:VentriloInteractive = $MyInvocation.InvocationName -eq ''

& {
  $ErrorActionPreference = 'Stop'

  $Version = if ($env:VENTRILO_VERSION) { $env:VENTRILO_VERSION } else { '1.0.5' }
  $Package = if ($env:VENTRILO_PACKAGE) { $env:VENTRILO_PACKAGE } else { '@ventrilo-ai/browser-control' }

  $semverPattern = '\A(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-(0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)(\.(0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*))*)?\z'
  if ($Version -notcmatch $semverPattern) {
    Write-Host 'Invalid VENTRILO_VERSION: expected strict SemVer (e.g. 1.0.5).' -ForegroundColor Red
    if (-not $script:VentriloInteractive) { exit 1 }
    return
  }

  $packagePattern = '\A(@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*\z'
  if ($Package.Length -gt 214 -or $Package.Contains('..') -or ($Package -notcmatch $packagePattern)) {
    Write-Host 'Invalid VENTRILO_PACKAGE: expected a valid npm package name (e.g. @ventrilo-ai/browser-control).' -ForegroundColor Red
    if (-not $script:VentriloInteractive) { exit 1 }
    return
  }

  $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
  $npxCmd = Get-Command npx.cmd -ErrorAction SilentlyContinue

  if (-not $nodeCmd -or -not $npxCmd) {
    Write-Host @"
Node.js >= 22.12.0 (with npx) is required to run Ventrilo Browser Control.
Install Node.js LTS via WinGet or https://nodejs.org/:
  winget install OpenJS.NodeJS.LTS
Then re-run this script or run:
  npx.cmd -y -- ${Package}@${Version} setup
"@ -ForegroundColor Red
    if (-not $script:VentriloInteractive) { exit 1 }
    return
  }

  $major = [int](& node.exe -p 'Number(process.versions.node.split(".")[0])')
  $minor = [int](& node.exe -p 'Number(process.versions.node.split(".")[1])')
  if ($major -lt 22 -or ($major -eq 22 -and $minor -lt 12)) {
    $current = & node.exe -v
    Write-Host @"
Node.js >= 22.12.0 is required (found $current).
Upgrade Node.js via WinGet or https://nodejs.org/:
  winget upgrade OpenJS.NodeJS.LTS
Then re-run:
  npx.cmd -y -- ${Package}@${Version} setup
"@ -ForegroundColor Red
    if (-not $script:VentriloInteractive) { exit 1 }
    return
  }

  $origPwd = (Get-Location).ProviderPath
  $resolveRelativePath = {
    param([string]$PathValue)
    if ($PathValue -eq '') { return $PathValue }
    if ($PathValue -match '\A([A-Za-z]:[\\/]|\\\\|//)') { return $PathValue }
    if ($PathValue -match '\A([A-Za-z]):(.*)\z') {
      $driveBase = (Get-Location -PSDrive $Matches[1]).ProviderPath
      return [System.IO.Path]::GetFullPath((Join-Path $driveBase $Matches[2]))
    }
    if ($PathValue.StartsWith('\') -or $PathValue.StartsWith('/')) {
      return [System.IO.Path]::GetFullPath((Join-Path ([System.IO.Path]::GetPathRoot($origPwd)) $PathValue))
    }
    return [System.IO.Path]::GetFullPath((Join-Path $origPwd $PathValue))
  }

  $resolvedArgs = @()
  $stopRewrite = $false
  $expectPath = $false
  foreach ($rawArg in $args) {
    $arg = [string]$rawArg
    if ($expectPath) {
      if ($arg -eq '--') {
        $stopRewrite = $true
        $resolvedArgs += $arg
      } elseif ($arg.StartsWith('-')) {
        $resolvedArgs += $arg
      } else {
        $resolvedArgs += (& $resolveRelativePath $arg)
      }
      $expectPath = $false
      continue
    }
    if ($stopRewrite) {
      $resolvedArgs += $arg
      continue
    }
    if ($arg -eq '--') {
      $stopRewrite = $true
      $resolvedArgs += $arg
      continue
    }
    if ($arg -eq '--home' -or $arg -eq '--extension-dir') {
      $resolvedArgs += $arg
      $expectPath = $true
      continue
    }
    if ($arg -match '\A(--(?:home|extension-dir)=)(.*)\z') {
      $resolvedArgs += ($Matches[1] + (& $resolveRelativePath $Matches[2]))
      continue
    }
    $resolvedArgs += $arg
  }

  $workDir = Join-Path ([System.IO.Path]::GetTempPath()) ('ventrilo-install-' + [System.Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $workDir | Out-Null
  $exitCode = 1
  try {
    Set-Content -LiteralPath (Join-Path $workDir 'package.json') -Value '{}' -Encoding Ascii
    Set-Content -LiteralPath (Join-Path $workDir '.npmrc') -Value '' -Encoding Ascii
    Push-Location -LiteralPath $workDir
    try {
      & npx.cmd -y '--' "${Package}@${Version}" setup @resolvedArgs
      $exitCode = $LASTEXITCODE
    } finally {
      Pop-Location
    }
  } finally {
    Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue
  }
  if (-not $script:VentriloInteractive) { exit $exitCode }
} @args
