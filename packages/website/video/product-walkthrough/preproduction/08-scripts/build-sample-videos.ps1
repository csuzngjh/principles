<#
.SYNOPSIS
  Build 5-second test clips from rendered chapter cards.

.DESCRIPTION
  Proves the PNG -> FFmpeg -> MP4 path end to end. Every clip is silent,
  1920x1080, 30 fps, H.264/yuv420p, faststart, with a 0.5 s fade in/out.
  These are test assets, not final edits.

.EXAMPLE
  ./build-sample-videos.ps1
  ./build-sample-videos.ps1 -Duration 4 -Only problem
#>
[CmdletBinding()]
param(
  [int]$Duration = 5,
  [string]$Only,
  [int]$Crf = 18,
  [switch]$Zh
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

$base = Split-Path $PSScriptRoot -Parent
$rendered = if ($Zh) { Join-Path $base '06-graphics\zh\rendered' } else { Join-Path $base '06-graphics\rendered' }
$outDir = if ($Zh) { Join-Path $base '09-sample-output\zh\chapter-cards' } else { Join-Path $base '09-sample-output\chapter-cards' }
if (-not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Path $outDir -Force | Out-Null }

$clips = if ($Zh) {
  @(
    @{ Name = 'zh-intro'; Source = 'zh-intro.png' },
    @{ Name = 'zh-chapter-01-why'; Source = 'zh-chapter-01-why.png' },
    @{ Name = 'zh-chapter-02-what'; Source = 'zh-chapter-02-what.png' },
    @{ Name = 'zh-chapter-03-how'; Source = 'zh-chapter-03-how.png' },
    @{ Name = 'zh-chapter-04-tour'; Source = 'zh-chapter-04-tour.png' },
    @{ Name = 'zh-chapter-05-demo'; Source = 'zh-chapter-05-demo.png' },
    @{ Name = 'zh-chapter-06-governance'; Source = 'zh-chapter-06-governance.png' },
    @{ Name = 'zh-chapter-07-start'; Source = 'zh-chapter-07-start.png' },
    @{ Name = 'zh-outro'; Source = 'zh-outro.png' }
  )
} else {
  @(
  @{ Name = 'intro-preview'; Source = 'intro-zh.png' },
  @{ Name = 'problem-preview'; Source = 'chapter-01-problem-zh.png' },
  @{ Name = 'product-preview'; Source = 'chapter-02-product-zh.png' },
  @{ Name = 'how-preview'; Source = 'chapter-03-how-zh.png' },
  @{ Name = 'tour-preview'; Source = 'chapter-04-tour-zh.png' },
  @{ Name = 'demo-preview'; Source = 'chapter-05-demo-zh.png' },
  @{ Name = 'governance-preview'; Source = 'chapter-06-governance-zh.png' },
  @{ Name = 'getting-started-preview'; Source = 'chapter-07-getting-started-zh.png' }
  )
}

$fadeOutStart = [math]::Max(0, $Duration - 0.5)
$built = 0
$failures = @()

foreach ($clip in $clips) {
  if ($Only -and ($clip.Name -notlike "*$Only*")) { continue }
  $png = Join-Path $rendered $clip.Source
  if (-not (Test-Path -LiteralPath $png)) {
    $failures += "missing source $($clip.Source)"
    Write-Warning "Missing rendered card: $png"
    continue
  }
  $out = Join-Path $outDir "$($clip.Name).mp4"
  Write-Host ("Building {0} ({1:n1}s)..." -f $clip.Name, $Duration)
  $vf = "scale=1920:1080,fade=t=in:st=0:d=0.5,fade=t=out:st=${fadeOutStart}:d=0.5,format=yuv420p"
  & $ffmpeg -hide_banner -loglevel error -y `
    -loop 1 -framerate 30 -i $png `
    -vf $vf -t $Duration -an `
    -c:v libx264 -preset medium -crf $Crf -pix_fmt yuv420p `
    -movflags +faststart $out
  if ($LASTEXITCODE -ne 0) {
    $failures += "ffmpeg failed for $($clip.Name)"
    Write-Warning "ffmpeg failed for $($clip.Name)"
    continue
  }
  & $ffprobe -v error -show_entries format=duration,size -show_entries stream=codec_name,width,height,r_frame_rate -of json $out | Out-Null
  if ($LASTEXITCODE -ne 0) {
    $failures += "probe failed for $($clip.Name)"
    continue
  }
  $built += 1
  Write-Host "  -> $out" -ForegroundColor Green
}

Write-Host ''
Write-Host ("Built {0} clip(s)." -f $built) -ForegroundColor Green
if ($failures.Count -gt 0) {
  Write-Host 'Failures:' -ForegroundColor Red
  foreach ($f in $failures) { Write-Host "  - $f" -ForegroundColor Red }
  exit 1
}
exit 0
