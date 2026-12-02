<#
.SYNOPSIS
  Render all PD video graphics sources to 1920x1080 PNG (and optionally MP4).

.DESCRIPTION
  HTML and SVG sources live in 06-graphics/{html,svg}; PNG output goes to
  06-graphics/rendered. Rendering uses the repository's existing Playwright
  Chromium — no new dependency is installed.

  With -BuildVideos, the rendered chapter cards are turned into 5-second MP4s
  with a simple fade in/out (see build-sample-videos.ps1 for the full set).

.EXAMPLE
  ./render-graphics.ps1
  ./render-graphics.ps1 -Only chapter -BuildVideos
#>
[CmdletBinding()]
param(
  [string]$Only,
  [switch]$HtmlOnly,
  [switch]$SvgOnly,
  [switch]$Zh,
  [switch]$BuildVideos
)

$ErrorActionPreference = 'Stop'

function Resolve-Tool([string]$Name, [string]$Override) {
  if ($Override -and (Test-Path -LiteralPath $Override)) { return (Resolve-Path -LiteralPath $Override).Path }
  $cmd = Get-Command $Name -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

$node = Resolve-Tool 'node' $env:NODE_PATH_EXE
if (-not $node) { Write-Error 'node not found on PATH.'; exit 2 }

$script = Join-Path $PSScriptRoot '..\06-graphics\source\render-graphics.mjs'
if (-not (Test-Path -LiteralPath $script)) { Write-Error "Renderer not found: $script"; exit 2 }

$nodeArgs = @($script)
if ($Only) { $nodeArgs += @('--only', $Only) }
if ($HtmlOnly) { $nodeArgs += '--html-only' }
if ($SvgOnly) { $nodeArgs += '--svg-only' }
if ($Zh) { $nodeArgs += '--zh' }

& $node @nodeArgs
if ($LASTEXITCODE -ne 0) {
  Write-Error "Graphics rendering failed (exit $LASTEXITCODE)."
  exit $LASTEXITCODE
}

if ($BuildVideos) {
  & (Join-Path $PSScriptRoot 'build-sample-videos.ps1') -Only $Only
  exit $LASTEXITCODE
}

Write-Host 'Graphics rendering complete.' -ForegroundColor Green
exit 0
