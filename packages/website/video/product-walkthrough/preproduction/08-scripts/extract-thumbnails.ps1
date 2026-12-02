<#
.SYNOPSIS
  Extract a contact sheet, timestamped keyframes and the audio track from a video.

.DESCRIPTION
  Read-only with respect to the input. All outputs go under -OutRoot:
    <OutRoot>/contact-sheets/<name>.png
    <OutRoot>/extracted-frames/<name>/frame-XX-<sec>s.png   (original resolution)
    <OutRoot>/audio/<name>.wav                             (only if audio exists)

  The contact-sheet sampling interval is derived from the duration so the sheet
  always covers the whole film (6 samples by default), instead of assuming a
  fixed length.

.EXAMPLE
  ./extract-thumbnails.ps1 -Input ../../public/homepage-demo-zh.mp4 -Name homepage-demo-zh -OutRoot ../../
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true, Position = 0)]
  [Alias('Input', 'Video')]
  [string]$Path,

  [string]$Name,

  [Parameter(Mandatory = $true)]
  [string]$OutRoot,

  [int]$Samples = 6,
  [int]$TileColumns = 3,
  [int]$TileRows = 2,
  [string[]]$Times,
  [switch]$SkipAudio
)

$ErrorActionPreference = 'Stop'

function Resolve-Tool([string]$ToolName, [string]$Override) {
  if ($Override -and (Test-Path -LiteralPath $Override)) { return (Resolve-Path -LiteralPath $Override).Path }
  $cmd = Get-Command $ToolName -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

$ffmpeg = Resolve-Tool 'ffmpeg' $env:FFMPEG_PATH
$ffprobe = Resolve-Tool 'ffprobe' $env:FFPROBE_PATH
if (-not $ffmpeg) { Write-Error 'ffmpeg not found. Install FFmpeg or set FFMPEG_PATH.'; exit 2 }
if (-not $ffprobe) { Write-Error 'ffprobe not found. Install FFmpeg or set FFPROBE_PATH.'; exit 2 }
if (-not (Test-Path -LiteralPath $Path)) { Write-Error "Input not found: $Path"; exit 2 }

$resolved = (Resolve-Path -LiteralPath $Path).Path
if (-not $Name) { $Name = [System.IO.Path]::GetFileNameWithoutExtension($resolved) }

$probe = (& $ffprobe -v error -show_entries format=duration -show_entries stream=codec_type -of json $resolved | ConvertFrom-Json)
$duration = [double]$probe.format.duration
$hasAudio = @($probe.streams | Where-Object { $_.codec_type -eq 'audio' }).Count -gt 0
if ($duration -le 0) { Write-Error 'Could not read a positive duration.'; exit 3 }

$contactDir = Join-Path $OutRoot 'thumbnails'
$frameRoot = Join-Path $OutRoot 'extracted-frames'
$frameDir = Join-Path $frameRoot $Name
$audioDir = Join-Path $OutRoot 'audio'
foreach ($d in @($contactDir, $frameDir, $audioDir)) {
  if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
}

# ---- 1. Contact sheet -------------------------------------------------------
$interval = [math]::Round($duration / [double]$Samples, 1)
if ($interval -lt 1) { $interval = 1 }
$sheetPath = Join-Path $contactDir "$Name.png"
$tile = "{0}x{1}" -f $TileColumns, $TileRows
$vf = "fps=1/$interval,scale=640:-1,tile=${tile}"
Write-Host ("Contact sheet: {0} samples every {1}s -> {2}" -f $Samples, $interval, $sheetPath)
& $ffmpeg -hide_banner -loglevel error -y -i $resolved -vf $vf -frames:v 1 $sheetPath
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $sheetPath)) {
  Write-Error 'Contact sheet extraction failed.'
  exit 4
}

# ---- 2. Keyframes -----------------------------------------------------------
if (-not $Times -or $Times.Count -eq 0) {
  # Scene windows come from the film's own storyboard (0/4/8/13/17/25/30):
  # opening brand, the behavior problem, the principle draft, owner review,
  # runtime guidance, closing card. Scaled if a different length is supplied.
  $ratios = @(0.02, 0.10, 0.35, 0.52, 0.75, 0.95)
  $Times = @($ratios | ForEach-Object { ([math]::Round($duration * $_, 2)).ToString([System.Globalization.CultureInfo]::InvariantCulture) })
}

$labels = @('opening', 'behavior-problem', 'principle-flow', 'owner-governance', 'agent-run', 'closing')
$index = 0
foreach ($t in $Times) {
  $label = if ($index -lt $labels.Count) { $labels[$index] } else { "frame-$index" }
  $safe = $t.ToString([System.Globalization.CultureInfo]::InvariantCulture)
  $outPath = Join-Path $frameDir ("frame-{0:00}-{1}s-{2}.png" -f $index, $safe, $label)
  & $ffmpeg -hide_banner -loglevel error -y -i $resolved -ss $t -frames:v 1 $outPath
  if ($LASTEXITCODE -ne 0) {
    Write-Warning "Failed to extract frame at $t s"
  } else {
    Write-Host ("Frame {0,2} @ {1,5}s -> {2}" -f $index, $t, (Split-Path $outPath -Leaf))
  }
  $index += 1
}

# ---- 3. Audio ---------------------------------------------------------------
if (-not $SkipAudio) {
  if ($hasAudio) {
    $wavPath = Join-Path $audioDir "$Name.wav"
    Write-Host "Audio track -> $wavPath (48 kHz, stereo, PCM s16le)"
    & $ffmpeg -hide_banner -loglevel error -y -i $resolved -vn -ac 2 -ar 48000 -c:a pcm_s16le $wavPath
    if ($LASTEXITCODE -ne 0) { Write-Warning 'Audio extraction failed.' }
  } else {
    Write-Host 'No audio stream; nothing to extract.' -ForegroundColor Yellow
  }
}

Write-Host ''
Write-Host 'Done.' -ForegroundColor Green
exit 0
