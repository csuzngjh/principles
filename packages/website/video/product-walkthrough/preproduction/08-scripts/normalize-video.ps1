<#
.SYNOPSIS
  Normalize any recording to the PD video delivery contract.

.DESCRIPTION
  Output: 1920x1080, 30 fps, H.264/yuv420p, AAC 48 kHz (only when the input has
  audio), faststart. Aspect ratio is preserved (decrease + pad); the frame is
  never stretched. The input file is never modified.

.EXAMPLE
  ./normalize-video.ps1 -Input ../03-console/recordings/focus.webm -Output ../09-sample-output/sample-clips/focus-normalized.mp4
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true, Position = 0)]
  [Alias('Input', 'Video')]
  [string]$Path,

  [Parameter(Mandatory = $true)]
  [string]$Output,

  [int]$Width = 1920,
  [int]$Height = 1080,
  [int]$Fps = 30,
  [int]$Crf = 18,
  [string]$PadColor = '#111827',
  [string]$Preset = 'medium',

  # Optional time trim (seconds), applied after decoding.
  [double]$Start = -1,
  [double]$Duration = -1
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
if (-not $ffmpeg) { Write-Error 'ffmpeg not found. Install FFmpeg or set FFMPEG_PATH.'; exit 2 }
if (-not $ffprobe) { Write-Error 'ffprobe not found. Install FFmpeg or set FFPROBE_PATH.'; exit 2 }
if (-not (Test-Path -LiteralPath $Path)) { Write-Error "Input not found: $Path"; exit 2 }

$resolvedInput = (Resolve-Path -LiteralPath $Path).Path
$outputFull = [System.IO.Path]::GetFullPath($Output)
$outputDir = [System.IO.Path]::GetDirectoryName($outputFull)
if ($outputDir -and -not (Test-Path -LiteralPath $outputDir)) {
  New-Item -ItemType Directory -Path $outputDir -Force | Out-Null
}
if ($resolvedInput -eq $outputFull) {
  Write-Error 'Output must not overwrite the input. The original recording is preserved.'
  exit 2
}

$probe = (& $ffprobe -v error -show_entries stream=codec_type -of json $resolvedInput | ConvertFrom-Json)
$hasAudio = @($probe.streams | Where-Object { $_.codec_type -eq 'audio' }).Count -gt 0
$hasVideo = @($probe.streams | Where-Object { $_.codec_type -eq 'video' }).Count -gt 0
if (-not $hasVideo) { Write-Error 'Input has no video stream.'; exit 3 }

$padColorFfmpeg = $PadColor.Replace('#', '0x')
$vf = "scale=${Width}:${Height}:force_original_aspect_ratio=decrease,pad=${Width}:${Height}:(ow-iw)/2:(oh-ih)/2:color=${padColorFfmpeg},setsar=1,fps=${Fps},format=yuv420p"

$argsList = [System.Collections.Generic.List[string]]::new()
$argsList.AddRange([string[]]@('-hide_banner', '-y'))
if ($Start -ge 0) { $argsList.AddRange([string[]]@('-ss', $Start.ToString([System.Globalization.CultureInfo]::InvariantCulture))) }
$argsList.AddRange([string[]]@('-i', $resolvedInput, '-map', '0:v:0'))
if ($hasAudio) { $argsList.AddRange([string[]]@('-map', '0:a:0')) } else { $argsList.Add('-an') }
$argsList.AddRange([string[]]@(
  '-vf', $vf,
  '-c:v', 'libx264', '-preset', $Preset, '-crf', [string]$Crf,
  '-profile:v', 'high', '-level', '4.1', '-pix_fmt', 'yuv420p',
  '-r', [string]$Fps
))
if ($hasAudio) {
  $argsList.AddRange([string[]]@('-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2'))
}
if ($Duration -gt 0) { $argsList.AddRange([string[]]@('-t', $Duration.ToString([System.Globalization.CultureInfo]::InvariantCulture))) }
$argsList.AddRange([string[]]@('-movflags', '+faststart', $outputFull))

Write-Host "Normalizing: $resolvedInput"
Write-Host ("Target     : {0}x{1} @ {2} fps, CRF {3}, audio={4}" -f $Width, $Height, $Fps, $Crf, $hasAudio)
Write-Host ''

& $ffmpeg @argsList
if ($LASTEXITCODE -ne 0) {
  Write-Error "ffmpeg failed with exit code $LASTEXITCODE"
  exit 4
}

Write-Host ''
Write-Host "Output: $outputFull" -ForegroundColor Green
& (Join-Path $PSScriptRoot 'validate-video.ps1') -Path $outputFull -ExpectWidth $Width -ExpectHeight $Height -ExpectFps $Fps
exit $LASTEXITCODE
