<#
.SYNOPSIS
  Capture the Windows desktop with FFmpeg gdigrab and stop it gracefully.

.DESCRIPTION
  Starts ffmpeg with redirected stdin, records the desktop to an MKV (no
  microphone, mouse pointer visible), then sends `q` to ffmpeg so the container
  is finalized. Never uses Stop-Process / taskkill on ffmpeg.

  The MKV is the raw master: keep it. Normalize with normalize-video.ps1.

.EXAMPLE
  ./capture-desktop.ps1 -Output ../03-console/recordings/focus-raw.mkv
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$Output,

  [int]$Framerate = 30,
  [int]$Crf = 18,
  [int]$OffsetX = 0,
  [int]$OffsetY = 0,
  [int]$VideoSizeWidth = 0,
  [int]$VideoSizeHeight = 0,
  [string]$FfmpegPath = $env:FFMPEG_PATH,
  [string]$FfprobePath = $env:FFPROBE_PATH,

  # For automated smoke tests: stop after N seconds without waiting for ENTER.
  [int]$AutoStopSeconds = 0
)

$ErrorActionPreference = 'Stop'

function Resolve-Tool([string]$Name, [string]$Override) {
  if ($Override -and (Test-Path -LiteralPath $Override)) { return (Resolve-Path -LiteralPath $Override).Path }
  $cmd = Get-Command $Name -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

$ffmpeg = Resolve-Tool 'ffmpeg' $FfmpegPath
$ffprobe = Resolve-Tool 'ffprobe' $FfprobePath
if (-not $ffmpeg) { Write-Error 'ffmpeg not found. Install FFmpeg or set FFMPEG_PATH.'; exit 2 }
if (-not $ffprobe) { Write-Warning 'ffprobe not found; the post-recording integrity check will be skipped.' }

$outputFull = [System.IO.Path]::GetFullPath($Output)
$outputDir = [System.IO.Path]::GetDirectoryName($outputFull)
if ($outputDir -and -not (Test-Path -LiteralPath $outputDir)) {
  New-Item -ItemType Directory -Path $outputDir -Force | Out-Null
}
if (Test-Path -LiteralPath $outputFull) {
  Write-Error "Refusing to overwrite an existing recording: $outputFull"
  exit 2
}

Add-Type -AssemblyName System.Windows.Forms
$screen = [System.Windows.Forms.Screen]::PrimaryScreen
$screenWidth = $screen.Bounds.Width
$screenHeight = $screen.Bounds.Height
$captureWidth = if ($VideoSizeWidth -gt 0) { $VideoSizeWidth } else { $screenWidth }
$captureHeight = if ($VideoSizeHeight -gt 0) { $VideoSizeHeight } else { $screenHeight }

Write-Host '===== DESKTOP CAPTURE =====' -ForegroundColor Cyan
Write-Host ("ffmpeg     : {0}" -f $ffmpeg)
Write-Host ("Primary    : {0}x{1} ({2})" -f $screenWidth, $screenHeight, $screen.DeviceName)
Write-Host ("Capture    : {0}x{1} at offset {2},{3}" -f $captureWidth, $captureHeight, $OffsetX, $OffsetY)
Write-Host ("Output     : {0}" -f $outputFull)
Write-Host ''

$ffmpegArgs = @(
  '-hide_banner',
  '-loglevel', 'warning',
  '-f', 'gdigrab',
  '-framerate', [string]$Framerate,
  '-draw_mouse', '1',
  '-offset_x', [string]$OffsetX,
  '-offset_y', [string]$OffsetY,
  '-video_size', ("{0}x{1}" -f $captureWidth, $captureHeight),
  '-i', 'desktop',
  '-c:v', 'libx264',
  '-preset', 'ultrafast',
  '-crf', [string]$Crf,
  '-pix_fmt', 'yuv420p',
  '-f', 'matroska',
  $outputFull
)

$psi = [System.Diagnostics.ProcessStartInfo]::new()
$psi.FileName = $ffmpeg
foreach ($a in $ffmpegArgs) { $psi.ArgumentList.Add($a) }
$psi.UseShellExecute = $false
$psi.RedirectStandardInput = $true
$psi.RedirectStandardError = $true
$psi.RedirectStandardOutput = $true
$psi.CreateNoWindow = $true

$process = [System.Diagnostics.Process]::new()
$process.StartInfo = $psi
$startedAt = Get-Date

if (-not $process.Start()) { Write-Error 'Failed to start ffmpeg.'; exit 3 }

Write-Host 'Recording started.' -ForegroundColor Green
Write-Host 'Perform the browser operation.'
if ($AutoStopSeconds -gt 0) {
  Write-Host ("Auto-stop in {0} second(s) (smoke test mode)." -f $AutoStopSeconds)
} else {
  Write-Host 'Press ENTER to stop recording.'
}

$stderrTask = $process.StandardError.ReadToEndAsync()

if ($AutoStopSeconds -gt 0) {
  Start-Sleep -Seconds $AutoStopSeconds
} else {
  [void][Console]::ReadLine()
}

# Graceful shutdown: `q` makes ffmpeg finalize the MKV index. Never kill it.
try {
  $process.StandardInput.WriteLine('q')
  $process.StandardInput.Flush()
} catch {
  Write-Warning "Could not write 'q' to ffmpeg stdin: $($_.Exception.Message)"
}

if (-not $process.WaitForExit(30000)) {
  Write-Warning 'ffmpeg did not exit within 30s after q. Waiting without killing it...'
  $process.WaitForExit()
}
$stderrText = $stderrTask.GetAwaiter().GetResult()
$elapsed = (Get-Date) - $startedAt

Write-Host ''
Write-Host ("ffmpeg exit code: {0}" -f $process.ExitCode)
Write-Host ("Wall clock      : {0:n1}s" -f $elapsed.TotalSeconds)
if ($stderrText -and $stderrText.Trim()) {
  Write-Host '--- ffmpeg stderr ---' -ForegroundColor DarkGray
  Write-Host $stderrText.Trim()
  Write-Host '---------------------' -ForegroundColor DarkGray
}

if ($process.ExitCode -ne 0) {
  Write-Error "Recording failed (ffmpeg exit $($process.ExitCode))."
  exit 4
}
if (-not (Test-Path -LiteralPath $outputFull)) {
  Write-Error "Recording file was not created: $outputFull"
  exit 5
}

if ($ffprobe) {
  Write-Host ''
  Write-Host '--- Integrity check ---' -ForegroundColor Cyan
  $probe = & $ffprobe -v error -show_entries format=duration,size -show_entries stream=codec_name,width,height,r_frame_rate -of json $outputFull
  if ($LASTEXITCODE -ne 0) {
    Write-Error 'ffprobe could not read the produced MKV.'
    exit 6
  }
  $parsed = $probe | ConvertFrom-Json
  $video = @($parsed.streams | Where-Object { $_.codec_type -eq 'video' -or $_.width })[0]
  Write-Host ("Duration : {0:n2}s" -f [double]$parsed.format.duration)
  Write-Host ("Size     : {0:n0} bytes" -f [int64]$parsed.format.size)
  if ($video) { Write-Host ("Video    : {0} {1}x{2}" -f $video.codec_name, $video.width, $video.height) }
  $decodeOutput = & $ffmpeg -v error -i $outputFull -f null - 2>&1
  if ($LASTEXITCODE -ne 0) {
    Write-Error 'The produced MKV does not decode cleanly.'
    exit 7
  }
  Write-Host 'Decode   : ok (MKV is complete)' -ForegroundColor Green
}

Write-Host ''
Write-Host "Raw master: $outputFull" -ForegroundColor Green
Write-Host 'Keep the MKV. Normalize it with normalize-video.ps1.'
exit 0
