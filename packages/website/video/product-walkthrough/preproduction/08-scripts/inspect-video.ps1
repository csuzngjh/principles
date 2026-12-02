<#
.SYNOPSIS
  Inspect a video file with ffprobe and (optionally) prove it decodes end-to-end.

.DESCRIPTION
  Read-only. Never modifies the input. Writes an optional JSON metadata file when
  -OutDir is supplied. Exits non-zero when the file, ffprobe or ffmpeg is missing,
  or when -DecodeCheck is requested and the decode fails.

.EXAMPLE
  ./inspect-video.ps1 -Input ../../public/homepage-demo-zh.mp4 -OutDir ../02-existing-video/metadata
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true, Position = 0)]
  [Alias('Input', 'Video')]
  [string]$Path,

  [string]$OutDir,

  [switch]$DecodeCheck
)

$ErrorActionPreference = 'Stop'

function Resolve-Tool([string]$Name, [string]$Override) {
  if ($Override -and (Test-Path -LiteralPath $Override)) { return (Resolve-Path -LiteralPath $Override).Path }
  $cmd = Get-Command $Name -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

function Format-Rate([string]$Rate) {
  if (-not $Rate) { return 'n/a' }
  $parts = $Rate -split '/'
  if ($parts.Count -eq 2 -and [double]$parts[1] -ne 0) {
    return ('{0:0.###}' -f ([double]$parts[0] / [double]$parts[1]))
  }
  return $Rate
}

$ffmpeg = Resolve-Tool 'ffmpeg' $env:FFMPEG_PATH
$ffprobe = Resolve-Tool 'ffprobe' $env:FFPROBE_PATH
if (-not $ffprobe) { Write-Error 'ffprobe not found. Install FFmpeg or set FFPROBE_PATH.'; exit 2 }
if ($DecodeCheck -and -not $ffmpeg) { Write-Error 'ffmpeg not found (required for -DecodeCheck).'; exit 2 }
if (-not (Test-Path -LiteralPath $Path)) { Write-Error "Input not found: $Path"; exit 2 }

$resolved = (Resolve-Path -LiteralPath $Path).Path
$raw = & $ffprobe -v error -show_entries format=duration,size,bit_rate,format_name -show_entries stream=index,codec_type,codec_name,width,height,r_frame_rate,sample_rate,channels,bit_rate,field_order -of json $resolved
if ($LASTEXITCODE -ne 0) { Write-Error "ffprobe failed for $resolved"; exit 3 }

$probe = $raw | ConvertFrom-Json
$videoStreams = @($probe.streams | Where-Object { $_.codec_type -eq 'video' })
$audioStreams = @($probe.streams | Where-Object { $_.codec_type -eq 'audio' })
$hash = (Get-FileHash -LiteralPath $resolved -Algorithm SHA256).Hash.ToLowerInvariant()

$summary = [ordered]@{
  file         = $resolved
  sha256       = $hash
  size_bytes   = [int64]$probe.format.size
  duration_sec = [double]$probe.format.duration
  format       = $probe.format.format_name
  bit_rate     = [int64]$probe.format.bit_rate
  video        = @($videoStreams | ForEach-Object {
      [ordered]@{
        codec       = $_.codec_name
        width       = $_.width
        height      = $_.height
        fps         = Format-Rate $_.r_frame_rate
        bit_rate    = $_.bit_rate
      }
    })
  audio        = @($audioStreams | ForEach-Object {
      [ordered]@{
        codec       = $_.codec_name
        sample_rate = $_.sample_rate
        channels    = $_.channels
        bit_rate    = $_.bit_rate
      }
    })
  decode_check = if ($DecodeCheck) { 'pending' } else { 'skipped' }
}

Write-Host ''
Write-Host "===== $([System.IO.Path]::GetFileName($resolved)) =====" -ForegroundColor Cyan
Write-Host ("Duration : {0:n2}s" -f $summary.duration_sec)
Write-Host ("Size     : {0:n0} bytes" -f $summary.size_bytes)
Write-Host ("SHA256   : {0}" -f $summary.sha256)
foreach ($v in $summary.video) {
  Write-Host ("Video    : {0} {1}x{2} @ {3} fps, bitrate {4}" -f $v.codec, $v.width, $v.height, $v.fps, $v.bit_rate)
}
if ($summary.audio.Count -eq 0) {
  Write-Host 'Audio    : none' -ForegroundColor Yellow
} else {
  foreach ($a in $summary.audio) {
    Write-Host ("Audio    : {0} {1} Hz, {2} ch, bitrate {3}" -f $a.codec, $a.sample_rate, $a.channels, $a.bit_rate)
  }
}

if ($DecodeCheck) {
  $decodeOutput = & $ffmpeg -v error -i $resolved -f null - 2>&1
  $decodeOk = ($LASTEXITCODE -eq 0)
  $summary.decode_check = if ($decodeOk) { 'ok' } else { 'failed' }
  if (-not $decodeOk) {
    $summary['decode_errors'] = @($decodeOutput | Select-Object -First 20)
    Write-Host 'Decode   : FAILED' -ForegroundColor Red
    foreach ($line in $summary['decode_errors']) { Write-Host "  $line" -ForegroundColor Red }
  } else {
    Write-Host 'Decode   : ok (full file decoded)' -ForegroundColor Green
  }
}

if ($OutDir) {
  if (-not (Test-Path -LiteralPath $OutDir)) { New-Item -ItemType Directory -Path $OutDir -Force | Out-Null }
  $base = [System.IO.Path]::GetFileNameWithoutExtension($resolved)
  $jsonPath = Join-Path $OutDir "$base.probe.json"
  $summary | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $jsonPath -Encoding utf8
  Write-Host "Metadata : $jsonPath"
}

if ($DecodeCheck -and $summary.decode_check -ne 'ok') { exit 4 }
exit 0
