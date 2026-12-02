<#
.SYNOPSIS
  Generate audio test assets: silence, reference tone and a 30 s timing-marker bed.

.DESCRIPTION
  These files verify the audio encode path and narration timing. They are not
  music and must never appear in a final cut.

.EXAMPLE
  ./build-audio-tests.ps1
#>
[CmdletBinding()]
param()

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

$outDir = Split-Path $PSScriptRoot -Parent | Join-Path -ChildPath '07-audio'
if (-not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Path $outDir -Force | Out-Null }

$silence = Join-Path $outDir 'silence-5s.wav'
$tone = Join-Path $outDir 'tone-1khz-1s.wav'
$markers = Join-Path $outDir 'timing-marker-track-30s.wav'

Write-Host 'Generating silence-5s.wav'
& $ffmpeg -hide_banner -loglevel error -y -f lavfi -i 'anullsrc=r=48000:cl=stereo' -t 5 -c:a pcm_s24le $silence
if ($LASTEXITCODE -ne 0) { Write-Error 'silence generation failed'; exit 3 }

Write-Host 'Generating tone-1khz-1s.wav (-18 dBFS)'
& $ffmpeg -hide_banner -loglevel error -y -f lavfi -i 'sine=f=1000:r=48000:d=1,aformat=channel_layouts=stereo' -af 'volume=0.126' -c:a pcm_s24le $tone
if ($LASTEXITCODE -ne 0) { Write-Error 'tone generation failed'; exit 3 }

Write-Host 'Generating timing-marker-track-30s.wav (markers at 0/4/8/13/17/25 s)'
$filter = @(
  '[1:a]aformat=channel_layouts=stereo,asplit=6[s0][s1][s2][s3][s4][s5]',
  '[s0]volume=0.14,adelay=0|0[a0]',
  '[s1]volume=0.14,adelay=4000|4000[a1]',
  '[s2]volume=0.14,adelay=8000|8000[a2]',
  '[s3]volume=0.14,adelay=13000|13000[a3]',
  '[s4]volume=0.14,adelay=17000|17000[a4]',
  '[s5]volume=0.14,adelay=25000|25000[a5]',
  '[0:a][a0][a1][a2][a3][a4][a5]amix=inputs=7:normalize=0[out]'
) -join ';'
& $ffmpeg -hide_banner -loglevel error -y `
  -f lavfi -i 'anullsrc=r=48000:cl=stereo:d=30' `
  -f lavfi -i 'sine=f=1000:r=48000:d=0.15,aformat=channel_layouts=stereo' `
  -filter_complex $filter -map '[out]' -c:a pcm_s24le $markers
if ($LASTEXITCODE -ne 0) { Write-Error 'timing marker generation failed'; exit 3 }

Write-Host ''
foreach ($file in @($silence, $tone, $markers)) {
  $probe = & $ffprobe -v error -show_entries format=duration,size -show_entries stream=codec_name,sample_rate,channels -of json $file | ConvertFrom-Json
  $stream = @($probe.streams)[0]
  Write-Host ("{0}: {1:n2}s, {2} Hz, {3} ch, {4} bytes" -f (Split-Path $file -Leaf), [double]$probe.format.duration, $stream.sample_rate, $stream.channels, [int64]$probe.format.size)
}
Write-Host 'Audio test assets complete.' -ForegroundColor Green
exit 0
