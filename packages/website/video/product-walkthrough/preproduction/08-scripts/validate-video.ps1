<#
.SYNOPSIS
  Validate a video file against the product-video delivery contract.

.DESCRIPTION
  Read-only. Checks existence, plausible size, full decode, container/codec, and
  optionally resolution / fps / max duration. Exits 0 only when every requested
  check passes.

.EXAMPLE
  ./validate-video.ps1 -Input ../09-sample-output/chapter-cards/intro-preview.mp4 -ExpectWidth 1920 -ExpectHeight 1080 -ExpectFps 30
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true, Position = 0)]
  [Alias('Input', 'Video')]
  [string]$Path,

  [int]$ExpectWidth = 0,
  [int]$ExpectHeight = 0,
  [double]$ExpectFps = 0,
  [double]$MaxDuration = 0,
  [double]$MinDuration = 0,
  [int64]$MinBytes = 1024
)

$ErrorActionPreference = 'Stop'

function Resolve-Tool([string]$Name, [string]$Override) {
  if ($Override -and (Test-Path -LiteralPath $Override)) { return (Resolve-Path -LiteralPath $Override).Path }
  $cmd = Get-Command $Name -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

function Get-RateValue([string]$Rate) {
  if (-not $Rate) { return 0.0 }
  $parts = $Rate -split '/'
  if ($parts.Count -eq 2 -and [double]$parts[1] -ne 0) {
    return [double]$parts[0] / [double]$parts[1]
  }
  return [double]$Rate
}

$ffmpeg = Resolve-Tool 'ffmpeg' $env:FFMPEG_PATH
$ffprobe = Resolve-Tool 'ffprobe' $env:FFPROBE_PATH
$failures = [System.Collections.Generic.List[string]]::new()
$checks = [System.Collections.Generic.List[object]]::new()

function Add-Check([string]$Name, [bool]$Ok, [string]$Detail) {
  $checks.Add([pscustomobject]@{ Check = $Name; Result = if ($Ok) { 'PASS' } else { 'FAIL' }; Detail = $Detail })
  if (-not $Ok) { $failures.Add("$Name — $Detail") }
}

if (-not $ffprobe) { Add-Check 'ffprobe available' $false 'ffprobe not found; set FFPROBE_PATH' }
if (-not $ffmpeg) { Add-Check 'ffmpeg available' $false 'ffmpeg not found; set FFMPEG_PATH' }
if (-not (Test-Path -LiteralPath $Path)) {
  Add-Check 'file exists' $false $Path
} else {
  $resolved = (Resolve-Path -LiteralPath $Path).Path
  $info = Get-Item -LiteralPath $resolved
  Add-Check 'file exists' $true $resolved
  Add-Check 'file size plausible' ($info.Length -ge $MinBytes) ("{0:n0} bytes (min {1:n0})" -f $info.Length, $MinBytes)

  if ($ffprobe) {
    $raw = & $ffprobe -v error -show_entries format=duration,size -show_entries stream=codec_type,codec_name,width,height,r_frame_rate,sample_rate,channels -of json $resolved
    if ($LASTEXITCODE -ne 0) {
      Add-Check 'probeable' $false 'ffprobe returned a non-zero exit code'
    } else {
      $probe = $raw | ConvertFrom-Json
      $duration = [double]$probe.format.duration
      $video = @($probe.streams | Where-Object { $_.codec_type -eq 'video' })[0]
      $audio = @($probe.streams | Where-Object { $_.codec_type -eq 'audio' })[0]

      Add-Check 'probeable' $true 'ffprobe json parsed'
      Add-Check 'duration > 0' ($duration -gt 0) ("{0:n3}s" -f $duration)
      Add-Check 'video stream present' ($null -ne $video) ($(if ($video) { $video.codec_name } else { 'none' }))
      Add-Check 'h264 video codec' ($video -and $video.codec_name -eq 'h264') ($(if ($video) { [string]$video.codec_name } else { 'none' }))
      if ($audio) {
        Add-Check 'aac audio codec' ($audio.codec_name -eq 'aac') $audio.codec_name
        Add-Check 'audio 48 kHz' ([int]$audio.sample_rate -eq 48000) ("{0} Hz" -f $audio.sample_rate)
      } else {
        Add-Check 'audio stream (optional)' $true 'no audio stream (allowed for silent cards)'
      }
      if ($ExpectWidth -gt 0 -and $video) {
        Add-Check "width = $ExpectWidth" ([int]$video.width -eq $ExpectWidth) ("{0}px" -f $video.width)
      }
      if ($ExpectHeight -gt 0 -and $video) {
        Add-Check "height = $ExpectHeight" ([int]$video.height -eq $ExpectHeight) ("{0}px" -f $video.height)
      }
      if ($ExpectFps -gt 0 -and $video) {
        $fps = Get-RateValue $video.r_frame_rate
        Add-Check ("fps = {0}" -f $ExpectFps) ([math]::Abs($fps - $ExpectFps) -lt 0.01) ("{0:0.###}" -f $fps)
      }
      if ($MinDuration -gt 0) {
        Add-Check ("duration >= {0}s" -f $MinDuration) ($duration -ge $MinDuration) ("{0:n2}s" -f $duration)
      }
      if ($MaxDuration -gt 0) {
        Add-Check ("duration <= {0}s" -f $MaxDuration) ($duration -le $MaxDuration) ("{0:n2}s" -f $duration)
      }
    }
  }

  if ($ffmpeg) {
    $decodeOutput = & $ffmpeg -v error -i $resolved -f null - 2>&1
    $ok = ($LASTEXITCODE -eq 0)
    $detail = if ($ok) { 'full decode ok' } else { (@($decodeOutput) | Select-Object -First 3) -join ' | ' }
    Add-Check 'full decode' $ok $detail
  }
}

Write-Host ''
Write-Host "===== VALIDATE: $Path =====" -ForegroundColor Cyan
$checks | Format-Table -AutoSize | Out-String | Write-Host

if ($failures.Count -gt 0) {
  Write-Host ("RESULT: FAIL ({0} check(s))" -f $failures.Count) -ForegroundColor Red
  foreach ($f in $failures) { Write-Host "  - $f" -ForegroundColor Red }
  exit 1
}

Write-Host 'RESULT: PASS' -ForegroundColor Green
exit 0
