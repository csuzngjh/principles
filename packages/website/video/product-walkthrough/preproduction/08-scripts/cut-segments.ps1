<#
.SYNOPSIS
  Cut one video into ordered segments and concatenate them, frame-accurately.

.DESCRIPTION
  Segments are given as "start-end" seconds, e.g. "10.5-15,23.5-29.5,36.5-45".
  Every segment is re-encoded with the same settings and concatenated in one
  FFmpeg pass; hard cuts are used on purpose for screen recordings.
  Audio is preserved when the source has it, otherwise the output is silent.

  The input is never modified. Existing output is refused unless -Force is set.

.EXAMPLE
  ./cut-segments.ps1 -Path ../raw/turn.mp4 -Output ../edited/turn-edited.mp4 `
    -Segments 10.5-15,23.5-29.5,36.5-45
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true, Position = 0)]
  [Alias('Input', 'Video')]
  [string]$Path,

  [Parameter(Mandatory = $true, Position = 1)]
  [string]$Output,

  [Parameter(Mandatory = $true)]
  [string[]]$Segments,

  [int]$Fps = 30,
  [int]$Crf = 18,
  [string]$Preset = 'medium',
  [switch]$Force
)

$ErrorActionPreference = 'Stop'

function Resolve-Tool([string]$Name, [string]$Override) {
  if ($Override -and (Test-Path -LiteralPath $Override)) { return (Resolve-Path -LiteralPath $Override).Path }
  $cmd = Get-Command $Name -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

$ffmpeg = Resolve-Tool 'ffmpeg' $env:FFMPEG_PATH
$ffprobe = Resolve-Tool 'ffprobe' $env:FFPROBE_PATH
if (-not $ffmpeg) { Write-Error 'ffmpeg not found.'; exit 2 }
if (-not $ffprobe) { Write-Error 'ffprobe not found.'; exit 2 }
if (-not (Test-Path -LiteralPath $Path)) { Write-Error "Input not found: $Path"; exit 2 }

$resolved = (Resolve-Path -LiteralPath $Path).Path
$outputFull = [System.IO.Path]::GetFullPath($Output)
if ($resolved -eq $outputFull) { Write-Error 'Output must not overwrite the input.'; exit 2 }
if ((Test-Path -LiteralPath $outputFull) -and -not $Force) {
  Write-Error "Output exists: $outputFull (use -Force to replace)."
  exit 2
}
$outputDir = Split-Path $outputFull -Parent
if ($outputDir -and -not (Test-Path -LiteralPath $outputDir)) { New-Item -ItemType Directory -Path $outputDir -Force | Out-Null }

$probe = & $ffprobe -v error -show_entries format=duration -show_entries stream=codec_type -of json $resolved | ConvertFrom-Json
$duration = [double]$probe.format.duration
$hasAudio = @($probe.streams | Where-Object { $_.codec_type -eq 'audio' }).Count -gt 0

$parsed = @()
foreach ($segment in $Segments) {
  if ($segment -notmatch '^\s*([0-9]+(?:\.[0-9]+)?)\s*-\s*([0-9]+(?:\.[0-9]+)?)\s*$') {
    Write-Error "Invalid segment '$segment'. Use start-end, e.g. 10.5-15."
    exit 3
  }
  $start = [double]$matches[1]
  $end = [double]$matches[2]
  if ($end -le $start) { Write-Error "Segment '$segment' has end <= start."; exit 3 }
  if ($end -gt ($duration + 0.001)) { Write-Error "Segment '$segment' exceeds source duration ($duration s)."; exit 3 }
  $parsed += [pscustomobject]@{ Start = $start; End = $end }
}

$filters = @()
$concatInputs = @()
for ($index = 0; $index -lt $parsed.Count; $index++) {
  $start = $parsed[$index].Start.ToString([System.Globalization.CultureInfo]::InvariantCulture)
  $end = $parsed[$index].End.ToString([System.Globalization.CultureInfo]::InvariantCulture)
  $filters += "[0:v]trim=start=$start`:end=$end,setpts=PTS-STARTPTS[v$index]"
  $concatInputs += "[v$index]"
  if ($hasAudio) {
    $filters += "[0:a]atrim=start=$start`:end=$end,asetpts=PTS-STARTPTS[a$index]"
    $concatInputs += "[a$index]"
  }
}
$audioFlag = if ($hasAudio) { 1 } else { 0 }
$concatOut = if ($hasAudio) { '[vcat][aout]' } else { '[vcat]' }
$filters += ("{0}concat=n={1}:v=1:a={2}{3}" -f ($concatInputs -join ''), $parsed.Count, $audioFlag, $concatOut)
# Source screencasts are full-range yuvj420p; normalize to limited-range yuv420p
# so every delivery has the same pixel format.
$filters += '[vcat]format=yuv420p[outv]'
$filterComplex = $filters -join ';'

$mapArgs = @('-map', '[outv]')
if ($hasAudio) { $mapArgs += @('-map', '[aout]') } else { $mapArgs += '-an' }

Write-Host ("Source: {0} ({1:n2}s, audio={2})" -f $resolved, $duration, $hasAudio)
foreach ($item in $parsed) { Write-Host ("  keep {0:n2}s - {1:n2}s ({2:n2}s)" -f $item.Start, $item.End, ($item.End - $item.Start)) }
Write-Host ("Output: {0}" -f $outputFull)

$argsList = @(
  '-hide_banner', '-loglevel', 'warning', '-y',
  '-i', $resolved,
  '-filter_complex', $filterComplex
) + $mapArgs + @(
  '-c:v', 'libx264', '-preset', $Preset, '-crf', [string]$Crf,
  '-pix_fmt', 'yuv420p', '-r', [string]$Fps
)
if ($hasAudio) { $argsList += @('-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2') }
$argsList += @('-movflags', '+faststart', $outputFull)

& $ffmpeg @argsList
if ($LASTEXITCODE -ne 0) { Write-Error "ffmpeg failed ($LASTEXITCODE)."; exit 4 }

Write-Host ''
Write-Host 'Result:' -ForegroundColor Green
& (Join-Path $PSScriptRoot 'validate-video.ps1') -Path $outputFull -ExpectWidth 1920 -ExpectHeight 1080 -ExpectFps $Fps
exit $LASTEXITCODE
